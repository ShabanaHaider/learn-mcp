// The parts of search by meaning that are the same everywhere: in the Worker (src/retrieval.ts),
// in the Node.js scripts (npm run embed, npm run eval:retrieval) and in the tests. It is plain
// JavaScript (with JSDoc type notes) so Node.js can run it directly and TypeScript can still check
// the Worker's use of it. Keeping it in ONE file means the scripts measure exactly the search the
// Worker runs: the same passages, the same SQL, the same threshold.
//
// Nothing here talks to Workers AI or reads a file: it only cuts text, makes test embeddings,
// checks vectors and holds the SQL.

/** Every embedding has this many numbers. bge-m3 makes 1,024, and the column is vector(1024). */
export const EMBEDDING_DIMENSIONS = 1024;

/**
 * The two embedders. The real one is bge-m3 on Workers AI (book field guide F4). The test one is
 * NOT a model: it turns words into numbers with a short fixed word list, so tests and CI need no
 * network and give the same numbers every time.
 *
 * Each has its own THRESHOLD: the lowest similarity (0 to 1) a passage needs to be returned. Below
 * it, the search abstains. Similarities from two embedders aren't comparable, so each is tuned
 * with the question set (npm run eval:retrieval). The book starts bge-m3 at 0.5.
 * @type {Record<"bge-m3" | "test", { model: string, threshold: number }>}
 */
export const EMBEDDERS = {
  "bge-m3": { model: "@cf/baai/bge-m3", threshold: 0.5 },
  test: { model: "test-lexicon-v1", threshold: 0.25 },
};

/**
 * Which embedder a setting names. Anything other than "test" means the real model, so a typo
 * can never quietly put the live server on the test embedder.
 * @param {string | undefined} value
 * @returns {"bge-m3" | "test"}
 */
export function embedderName(value) {
  return value === "test" ? "test" : "bge-m3";
}

// ---------------------------------------------------------------------------
// Cutting a document into passages: one passage per rule
// ---------------------------------------------------------------------------

/** The most rules one document may have, and the longest a rule may be (the column allows 1,000). */
export const MAX_RULES = 60;
export const MAX_RULE_LENGTH = 1000;

// A rule is a line that starts with a number ("1." or "1)") or a bullet ("-", "*" or "•").
const RULE = /^\s*(?:\d{1,3}[.)]|[-*•])\s+(\S.*)$/;
const HEADING = /^\s*#{1,6}\s+(\S.*)$/;

/**
 * Splits a policy document into one passage per rule, each with the LINE it is on (1 = the first
 * line of the document). The line is the citation a person uses to check the answer. Lines that
 * are not rules (the title, blank lines, notes) are skipped. The first "# Heading" is the title.
 * @param {string} text
 * @returns {{ title: string | null, passages: { line: number, content: string }[] }}
 */
export function splitPolicy(text) {
  /** @type {string | null} */
  let title = null;
  /** @type {{ line: number, content: string }[]} */
  const passages = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const heading = raw.match(HEADING);
    if (heading && title === null) {
      title = heading[1].trim();
      return;
    }
    if (RULE.test(raw)) passages.push({ line: index + 1, content: raw.trim() });
  });
  return { title, passages };
}

/**
 * The text that is actually embedded for a passage: the document's title, then the rule. The title
 * adds meaning a short rule may lack ("Credit terms: ... within 30 days").
 * @param {string} title
 * @param {string} content
 */
export function passageText(title, content) {
  return `${title}: ${content}`;
}

/** The text embedded for a product. @param {string} name @param {string} description */
export function productText(name, description) {
  return `${name}: ${description}`;
}

// ---------------------------------------------------------------------------
// Checking vectors: fail loudly, never store a wrong one
// ---------------------------------------------------------------------------

/**
 * Throws unless there is one vector per text and every vector has exactly 1,024 real numbers.
 * A model change or a broken response would otherwise store numbers that silently match nothing.
 * @param {unknown} vectors
 * @param {number} expectedCount
 * @returns {number[][]}
 */
export function checkEmbeddings(vectors, expectedCount) {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} embeddings, got ${Array.isArray(vectors) ? vectors.length : "none"}.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(
        `Embedding ${i + 1} has ${Array.isArray(v) ? v.length : 0} numbers; every embedding must have exactly ${EMBEDDING_DIMENSIONS}.`,
      );
    }
  });
  return /** @type {number[][]} */ (vectors);
}

/**
 * How a vector travels to Postgres: as text such as "[0.1,0.2,...]", which pgvector reads.
 * It is always sent as a query parameter ($2), never pasted into the SQL.
 * @param {number[]} vector
 */
export function vectorLiteral(vector) {
  return JSON.stringify(vector);
}

// ---------------------------------------------------------------------------
// The test embedder ("test-lexicon-v1"): deterministic, offline, NOT a model
// ---------------------------------------------------------------------------

// Words that carry no meaning for our policies.
const STOP_WORDS = new Set(
  ("a an the to of for and or but can could i we our us my me you your may might is are was were be been it its in on at by " +
    "with what who whom how do does did any their they them this that these those as if from than there get give gets given " +
    "only no not never all each every one per has have had will would should must shall so such about into up out also just " +
    "let lets want need some something anything thing things please tell rule rules policy here")
    .split(" "),
);

// A short fixed word list: different words with the same meaning become one "concept", so the
// test embedder can match "refund" questions to "returns" rules a little like a real model does.
/** @type {Record<string, string>} */
const CONCEPTS = {
  discount: "discount", off: "discount", reduction: "discount", rebate: "discount", cheaper: "discount", markdown: "discount", percent: "discount", "%": "discount",
  return: "return", returned: "return", returning: "return", exchange: "return", taken: "return", back: "return", accept: "return",
  refund: "refund", money: "refund", reimburse: "refund", paid: "pay", pay: "pay", payment: "pay", paying: "pay", settle: "pay", advance: "pay",
  open: "open", opened: "open", unsealed: "open", used: "open",
  unopened: "sealed", sealed: "sealed", unused: "sealed",
  good: "goods", item: "goods", product: "goods", stock: "goods", merchandise: "goods",
  customer: "customer", client: "customer", buyer: "customer", shop: "customer", account: "customer",
  new: "new", first: "new", firsttime: "new", "first-time": "new",
  invoice: "invoice", bill: "invoice",
  credit: "credit", limit: "limit", maximum: "limit", max: "limit", most: "limit", biggest: "limit", largest: "limit", highest: "limit", cap: "limit",
  long: "time", day: "time", week: "time", month: "time", when: "time", within: "time", deadline: "time",
  approve: "approve", approval: "approve", authorise: "approve", authorize: "approve", permission: "approve", allowed: "approve", allow: "approve", sign: "approve",
  manager: "manager", director: "manager", boss: "manager", owner: "manager", supervisor: "manager",
  big: "above", bigger: "above", larger: "above", higher: "above", more: "above", above: "above", exceed: "above", over: "above",
  late: "late", overdue: "late", delay: "late", delayed: "late",
  damaged: "damaged", broken: "damaged", faulty: "damaged", defective: "damaged",
  expired: "expiry", expiry: "expiry", "best-before": "expiry", stale: "expiry",
  deliver: "delivery", delivery: "delivery", shipping: "delivery", transit: "delivery", transport: "delivery",
  promotion: "promotion", sale: "promotion", offer: "promotion", deal: "promotion", seasonal: "promotion",
  reason: "record", why: "record", note: "record", record: "record",
  wash: "clean", washing: "clean", dishwashing: "clean", clean: "clean", cleaning: "clean", soap: "clean", detergent: "clean", laundry: "clean", stain: "clean",
  cook: "cook", cooking: "cook", fry: "cook", frying: "cook",
  drink: "drink", beverage: "drink", juice: "drink", tea: "drink", water: "drink",
};

/** @param {string} word */
function stem(word) {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 4 && /(sh|ch|x)es$/.test(word)) return word.slice(0, -2); // dishes -> dish
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** The words of a text that carry meaning, each turned into its concept where the list has one. @param {string} text */
export function lexiconTokens(text) {
  return text
    .toLowerCase()
    .replace(/%/g, " % ")
    .replace(/[^a-z0-9%\-]+/g, " ")
    .split(" ")
    .filter((w) => w && !STOP_WORDS.has(w) && !/^\d+$/.test(w) && w !== "-")
    .map((w) => CONCEPTS[w] ?? CONCEPTS[stem(w)] ?? stem(w));
}

// FNV-1a: a tiny, well-known hash, so a word always lands on the same one of the 1,024 positions.
/** @param {string} word */
function hash(word) {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * The test embedder: each DIFFERENT meaningful word adds 1 at its own position (a word said twice
 * counts once, so a long description can't win by repetition), then the list is scaled to
 * length 1 (like a real model's output). Texts sharing words point the same way. Position 0 always
 * holds a tiny constant, so a text with no meaningful words still gets a usable vector (pgvector
 * can't measure the direction of all zeros) that matches nothing.
 * @param {string[]} texts
 * @returns {number[][]}
 */
export function testEmbed(texts) {
  return texts.map((text) => {
    const v = new Array(EMBEDDING_DIMENSIONS).fill(0);
    v[0] = 0.001;
    for (const token of new Set(lexiconTokens(text))) v[1 + (hash(token) % (EMBEDDING_DIMENSIONS - 1))] += 1;
    const length = Math.sqrt(v.reduce((sum, n) => sum + n * n, 0));
    return v.map((n) => n / length);
  });
}

// ---------------------------------------------------------------------------
// The SQL. Always run inside forTenant() (the company set for the transaction), and the company
// is ALSO in the WHERE clause: two locks, so a bug in either one alone can't leak.
// ---------------------------------------------------------------------------

/**
 * The nearest passages to a question, for one company and one embedder.
 *   $1 company, $2 the question's vector, $3 the embedder's model name, $4 how many
 * similarity = 1 - cosine distance: 1 means "same direction" (same meaning), 0 "unrelated".
 * The inner query is the search itself, written in the shape an HNSW index can use (migration
 * 0008): ORDER BY embedding <=> question LIMIT n, on policy_passages alone. The join to the
 * document titles runs afterwards, on only the few rows found.
 */
export const SEARCH_POLICY_SQL = `
  SELECT n.document_id, d.title, n.line, n.content, n.similarity
  FROM (
    SELECT org_id, document_id, line, content, (1 - (embedding <=> $2::vector))::float8 AS similarity
    FROM policy_passages
    WHERE org_id = $1 AND embedding_model = $3
    ORDER BY embedding <=> $2::vector
    LIMIT $4
  ) AS n
  JOIN policy_documents AS d ON d.org_id = n.org_id AND d.document_id = n.document_id
  ORDER BY n.similarity DESC`;

/** How many passages this company has for this embedder ($1 company, $2 model). */
export const COUNT_PASSAGES_SQL = `SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND embedding_model = $2`;

/** The products nearest in meaning to a request. $1 company, $2 vector, $3 model, $4 how many. */
export const FIND_PRODUCTS_SQL = `
  SELECT p.name, c.name AS category, p.list_price::float8 AS list_price_pkr, p.description,
         (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
  FROM products AS p
  JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
  WHERE p.org_id = $1 AND p.description_model = $3
  ORDER BY p.description_embedding <=> $2::vector
  LIMIT $4`;

/**
 * Cite or abstain (book lesson 19.15): keep only the results at or above the threshold. If none
 * is left, the answer is "abstained", never "here is the closest wrong rule".
 * @template {{ similarity: number }} T
 * @param {T[]} rows nearest first
 * @param {number} threshold
 * @returns {{ abstained: boolean, results: T[], best: number | null }}
 */
export function citeOrAbstain(rows, threshold) {
  const results = rows.filter((r) => r.similarity >= threshold);
  return { abstained: results.length === 0, results, best: rows.length ? rows[0].similarity : null };
}

/**
 * Replaces one policy document of one company: deletes the old version (its passages go with it)
 * and inserts the new one. The CALLER runs it inside one transaction, so a failure keeps the old
 * version whole: never half a document. Works with any pg Client: the Worker (as the connector,
 * under row-level security) and the scripts (as the owner).
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<unknown> }} db
 * @param {{ orgId: string, documentId: string, title: string, updatedBy: string, model: string,
 *           passages: { line: number, content: string }[], vectors: number[][] }} doc
 */
export async function replacePolicyDocument(db, doc) {
  checkEmbeddings(doc.vectors, doc.passages.length);
  await db.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [doc.orgId, doc.documentId]);
  await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)", [
    doc.orgId,
    doc.documentId,
    doc.title,
    doc.updatedBy,
  ]);
  for (let i = 0; i < doc.passages.length; i++) {
    await db.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [doc.orgId, doc.documentId, doc.passages[i].line, doc.passages[i].content, vectorLiteral(doc.vectors[i]), doc.model],
    );
  }
}
