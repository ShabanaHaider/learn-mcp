// Shows HOW Postgres runs the policy search, with EXPLAIN ANALYZE (book lesson 19.14), and what the
// vectors cost in storage. It changes nothing, except on a branch with no passages at all, where it
// first loads the sample policies into the demo company so there is something to explain.
//
//   npm run db:explain            on your dev branch (DATABASE_URL in .dev.vars)
//
// It takes the company with the most passages and searches with one of its own stored vectors (so
// no model call is needed):
//   1. the Worker's own search, as Postgres chooses to run it. At a dozen rules per company it
//      reads the company's rows and sorts them ("Seq Scan" or the primary key, then "Sort"):
//      exact, and faster than opening an index at this size.
//   2. the bare nearest-neighbour search (no company filter, the shape the index is built for),
//      with sequential scans switched off for this one query, to show the HNSW index CAN be used
//      ("Index Scan using policy_passages_embedding_hnsw"). This one is only for looking: as the
//      owner it skips row-level security, so the Worker never runs it.
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";
import { SEARCH_POLICY_SQL } from "../src/retrieval-core.js";
import { makeEmbedder } from "./embedder.mjs";
import { loadPolicies, readPolicies } from "./policies.mjs";

const url = databaseUrl();
console.log(`Database: ${describeUrl(url)}\n`);
const db = new pg.Client({ connectionString: url });
await db.connect();
try {
  const { rows: top } = await db.query(
    "SELECT org_id, embedding_model, count(*)::int AS n FROM policy_passages GROUP BY 1, 2 ORDER BY n DESC LIMIT 1",
  );
  if (top.length === 0) {
    // Nothing to explain yet (a fresh dev branch): load the sample policies into the demo company,
    // with the offline test embedder (free, no network). The plan is the same for any embedder.
    console.log("No passages yet, so I'm loading policies/hassan-wholesale into the demo company (org_demo) with the test embedder.\n");
    await db.query("BEGIN");
    await loadPolicies(db, "org_demo", readPolicies("hassan-wholesale"), makeEmbedder("test"), "npm run db:explain");
    await db.query("COMMIT");
    top.push(...(await db.query("SELECT org_id, embedding_model, count(*)::int AS n FROM policy_passages GROUP BY 1, 2 ORDER BY n DESC LIMIT 1")).rows);
  }
  const { org_id, embedding_model, n } = top[0];
  const { rows: probe } = await db.query("SELECT embedding::text AS v FROM policy_passages WHERE org_id = $1 LIMIT 1", [org_id]);
  const params = [org_id, probe[0].v, embedding_model, 3];
  console.log(`Company with the most passages has ${n}. Searching it with one of its own vectors.\n`);

  const plan = async (label, sql = SEARCH_POLICY_SQL, values = params) => {
    const { rows } = await db.query(`EXPLAIN (ANALYZE, COSTS OFF) ${sql}`, values);
    // The question's 1,024 numbers are shortened to [...] so the plan fits on the screen.
    const lines = rows.map((r) => r["QUERY PLAN"].replace(/'\[[^\]]*\]'::vector/g, "'[...]'::vector"));
    console.log(`--- ${label} ---\n${lines.join("\n")}\n`);
  };
  await db.query("BEGIN READ ONLY");
  await plan("1. As Postgres chooses");
  await db.query("SET LOCAL enable_seqscan = off");
  await plan(
    "2. The bare nearest-neighbour search, sequential scans off (to show the index can be used)",
    "SELECT document_id, line FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3",
    [probe[0].v],
  );
  await db.query("ROLLBACK");

  const { rows: size } = await db.query(
    `SELECT count(*)::int AS passages,
            round(avg(pg_column_size(embedding)))::int AS bytes_per_vector,
            round(avg(length(content)))::int AS bytes_per_rule_text,
            pg_size_pretty(pg_total_relation_size('policy_passages')) AS table_with_indexes
     FROM policy_passages`,
  );
  const s = size[0];
  console.log(
    `Storage: ${s.passages} passages in this database. Each vector takes ${s.bytes_per_vector} bytes, against about ` +
      `${s.bytes_per_rule_text} bytes of rule text. The table with its indexes: ${s.table_with_indexes}.\n` +
      `So 1,000 passages need about ${((s.bytes_per_vector * 1000) / 1024 / 1024).toFixed(1)} MB for the vectors alone (more with the HNSW index).`,
  );
} finally {
  await db.end();
}
