// Measures the search with the fixed question set in evals/retrieval.json (book lesson 19.16).
//
//   npm run eval:retrieval          the real model (bge-m3 through the Workers AI REST API)
//   npm run eval:retrieval test     the offline test embedder: what CI runs on every push
//   npm run eval:retrieval words    also tries search by WORDS (Postgres full-text) beside it
//
// It loads each company's policies into the database under a throwaway eval company
// (eval_hassan-wholesale, eval_indus-retail), asks every question with the SAME SQL and threshold
// the Worker uses (src/retrieval-core.js), and reports two numbers:
//   found in the top three      answerable questions whose expected document and line came back
//   abstained when it should    off-topic questions that returned nothing
// If either is below its mark in evals/pass-marks.json, it exits with an error, so CI fails.
// It also suggests a threshold: halfway between the weakest correct passage and the strongest
// off-topic one. Afterwards it deletes the eval companies again.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";
import { embedderFromArgs, makeEmbedder } from "./embedder.mjs";
import { loadPolicies, readPolicies } from "./policies.mjs";
import { citeOrAbstain, SEARCH_POLICY_SQL, vectorLiteral } from "../src/retrieval-core.js";

const args = process.argv.slice(2);
const read = (path) => JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"));
const set = read("../evals/retrieval.json");
const marks = read("../evals/pass-marks.json");
const embedder = makeEmbedder(embedderFromArgs(args));
const withWords = args.includes("words") || args.includes("--words");
const orgOf = (company) => `eval_${company}`;

const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}\nEmbedder: ${embedder.model}, threshold ${embedder.threshold}\n`);
const db = new pg.Client({ connectionString: url });
await db.connect();

// Search by words, for the comparison: the same passages, ranked by Postgres full-text search.
const WORDS_SQL = `
  SELECT document_id, line
  FROM policy_passages, websearch_to_tsquery('english', $2) AS q
  WHERE org_id = $1 AND embedding_model = $3 AND to_tsvector('english', content) @@ q
  ORDER BY ts_rank(to_tsvector('english', content), q) DESC
  LIMIT 3`;
// websearch_to_tsquery joins words with AND; for questions, any shared word should count.
const anyWord = (q) => q.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2).join(" or ");

try {
  // 1. Load each company's policies under its eval company, in one transaction.
  await db.query("BEGIN");
  for (const [company, folder] of Object.entries(set.companies)) {
    const n = await loadPolicies(db, orgOf(company), readPolicies(folder.replace(/^policies\//, "")), embedder, "npm run eval:retrieval");
    console.log(`Loaded ${n} passages for ${company}`);
  }
  await db.query("COMMIT");

  // 2. Ask every question.
  const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
  let found = 0, answerable = 0, abstained = 0, offTopic = 0, wordsFound = 0;
  let weakestCorrect = Infinity, strongestOffTopic = -Infinity;
  const table = [];
  for (const [i, q] of set.questions.entries()) {
    const { rows } = await db.query(SEARCH_POLICY_SQL, [orgOf(q.company), vectorLiteral(questionVectors[i]), embedder.model, 3]);
    const all = citeOrAbstain(rows, -Infinity).results; // the top 3, before the threshold
    const { abstained: didAbstain, results, best } = citeOrAbstain(rows, embedder.threshold);
    const cited = results.map((r) => `${r.document_id}:${r.line}`);
    let ok, words = "";
    if (q.expect === "abstain") {
      offTopic++;
      ok = didAbstain;
      if (ok) abstained++;
      strongestOffTopic = Math.max(strongestOffTopic, best ?? -Infinity);
    } else {
      answerable++;
      const want = `${q.expect.document}:${q.expect.line}`;
      ok = cited.includes(want);
      if (ok) found++;
      const hit = all.find((r) => `${r.document_id}:${r.line}` === want);
      if (hit) weakestCorrect = Math.min(weakestCorrect, hit.similarity);
      if (withWords) {
        const w = await db.query(WORDS_SQL, [orgOf(q.company), anyWord(q.question), embedder.model]);
        const wordHit = w.rows.some((r) => `${r.document_id}:${r.line}` === want);
        if (wordHit) wordsFound++;
        words = wordHit ? "found" : "missed";
      }
    }
    table.push({
      ok: ok ? "PASS" : "FAIL",
      company: q.company,
      question: q.question.length > 52 ? q.question.slice(0, 50) + "…" : q.question,
      expected: q.expect === "abstain" ? "abstain" : `${q.expect.document}:${q.expect.line}`,
      got: didAbstain ? "abstained" : cited.join(", "),
      best: best === null ? "-" : best.toFixed(3),
      ...(withWords ? { by_words: words } : {}),
    });
  }
  console.table(table);

  // 3. The two numbers, against the marks.
  const mark = marks[embedder.name];
  console.log(`Found in the top three:   ${found} of ${answerable}   (mark: ${mark.found_in_top_3})`);
  console.log(`Abstained when it should: ${abstained} of ${offTopic}   (mark: ${mark.abstained_when_it_should})`);
  if (withWords) console.log(`Search by words alone found ${wordsFound} of ${answerable} in its top three.`);
  if (Number.isFinite(weakestCorrect) && Number.isFinite(strongestOffTopic)) {
    const suggestion = (weakestCorrect + strongestOffTopic) / 2;
    console.log(
      `\nThreshold check: the weakest correct passage scored ${weakestCorrect.toFixed(3)}, the strongest off-topic one ` +
        `${strongestOffTopic.toFixed(3)}. ` +
        (weakestCorrect > strongestOffTopic
          ? `Any threshold between them works; halfway is ${suggestion.toFixed(2)} (now ${embedder.threshold}).`
          : "They overlap: no threshold separates them. Improve the passages or the questions before tuning."),
    );
  }
  if (found < mark.found_in_top_3 || abstained < mark.abstained_when_it_should) {
    console.error("\nFAILED: retrieval dropped below its pass marks (evals/pass-marks.json).");
    process.exitCode = 1;
  } else {
    console.log("\nPASSED: retrieval meets its pass marks.");
  }
} catch (error) {
  await db.query("ROLLBACK").catch(() => undefined);
  console.error(`The evaluation could not run: ${error.message}`);
  process.exitCode = 1;
} finally {
  // 4. Remove the eval companies (their passages go with their documents).
  await db.query("DELETE FROM policy_documents WHERE org_id = ANY($1)", [Object.keys(set.companies).map(orgOf)]).catch(() => undefined);
  await db.end();
}
