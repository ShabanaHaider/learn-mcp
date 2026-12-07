// Step 08: search by meaning, as the Worker runs it (book lessons 19.13 to 19.15).
//
//   embed()               turns texts into embeddings: bge-m3 through the Worker's AI binding, or
//                         the test embedder when EMBEDDINGS is "test" (unit tests, CI)
//   searchPolicies()      the 3 nearest policy passages for the signed-in company, cited or abstained
//   findProducts()        products whose descriptions are nearest in meaning to a request
//   addPolicyDocument()   cuts a document into one passage per rule, embeds and stores it (admins)
//
// Every database step runs through forTenant(): the company comes from the tenant context (the
// verified token), never from a tool argument, and row-level security limits every query to it.
// The pure parts (cutting text, the test embedder, the SQL, the threshold) are in retrieval-core.js,
// shared with the scripts so npm run eval:retrieval measures exactly this search.
import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import type { TenantContext } from "./tenant";
import {
  checkEmbeddings,
  citeOrAbstain,
  COUNT_PASSAGES_SQL,
  EMBEDDERS,
  embedderName,
  FIND_PRODUCTS_SQL,
  MAX_RULE_LENGTH,
  MAX_RULES,
  passageText,
  replacePolicyDocument,
  SEARCH_POLICY_SQL,
  splitPolicy,
  testEmbed,
  vectorLiteral,
} from "./retrieval-core.js";

// Which embedder this Worker uses (wrangler.jsonc vars.EMBEDDINGS; the tests set "test").
function embedder() {
  return EMBEDDERS[embedderName(env.EMBEDDINGS)];
}

// Workers AI takes several texts per call. 50 keeps each call small.
const BATCH = 50;

// Turns texts into embeddings with THIS Worker's embedder. The question and the passages must use
// the same model: two models' numbers are different "languages" and comparing them means nothing.
export async function embed(texts: string[]): Promise<number[][]> {
  if (embedderName(env.EMBEDDINGS) === "test") return checkEmbeddings(testEmbed(texts), texts.length);
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const result = await env.AI.run("@cf/baai/bge-m3", { text: batch });
    // bge-m3 can answer in several shapes; for { text: [...] } it returns { data: number[][] }.
    const data = typeof result === "object" && result !== null && "data" in result ? result.data : undefined;
    vectors.push(...checkEmbeddings(data, batch.length)); // fails loudly unless 1,024 numbers each
  }
  return vectors;
}

export interface PolicyPassage {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearch {
  abstained: boolean;
  passages: PolicyPassage[];
  best_similarity: number | null; // the closest passage's similarity, even when it was too far
  threshold: number;
  loaded_passages: number; // 0 means the company has no policies loaded (for this embedder) yet
}

// The nearest passages of the signed-in company to the question: up to `limit`, each with its
// document, line and similarity, or abstained when none reaches the threshold.
export async function searchPolicies(tenant: TenantContext, question: string, limit = 3): Promise<PolicySearch> {
  const { model, threshold } = embedder();
  const [vector] = await embed([question]); // before the transaction: no connection held while the model works
  return forTenant(tenant, async (db) => {
    const loaded = (await db.query<{ n: number }>(COUNT_PASSAGES_SQL, [tenant.orgId, model])).rows[0].n;
    const { rows } = await db.query<PolicyPassage>(SEARCH_POLICY_SQL, [tenant.orgId, vectorLiteral(vector), model, limit]);
    const { abstained, results, best } = citeOrAbstain(rows, threshold);
    return { abstained, passages: results, best_similarity: best, threshold, loaded_passages: loaded };
  });
}

export interface ProductMatch {
  name: string;
  category: string;
  list_price_pkr: number;
  description: string;
  similarity: number;
}

// The products whose descriptions are nearest in meaning to the request, for the signed-in company.
export async function findProducts(
  tenant: TenantContext,
  request: string,
  limit = 5,
): Promise<{ abstained: boolean; products: ProductMatch[]; best_similarity: number | null; threshold: number; embedded_products: number }> {
  const { model, threshold } = embedder();
  const [vector] = await embed([request]);
  return forTenant(tenant, async (db) => {
    const embedded = (
      await db.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_model = $2", [tenant.orgId, model])
    ).rows[0].n;
    const { rows } = await db.query<ProductMatch>(FIND_PRODUCTS_SQL, [tenant.orgId, vectorLiteral(vector), model, limit]);
    const { abstained, results, best } = citeOrAbstain(rows, threshold);
    return { abstained, products: results, best_similarity: best, threshold, embedded_products: embedded };
  });
}

// A problem with a document the admin sent: recoverable, the model can fix the input and retry.
export class PolicyInputError extends Error {}

// Cuts the document into one passage per rule, embeds them through the AI binding and replaces the
// previous version of that document for the company, all in ONE transaction: the search sees the
// old version or the new one, never half of each.
export async function addPolicyDocument(
  tenant: TenantContext,
  input: { document_id: string; title: string; text: string },
): Promise<{ document_id: string; title: string; passages: number; replaced: boolean; lines: number[] }> {
  const { passages } = splitPolicy(input.text);
  if (passages.length === 0) {
    throw new PolicyInputError(
      'No rules found. Write one rule per line, each starting with a number ("1. ...") or a dash ("- ..."), then call again.',
    );
  }
  if (passages.length > MAX_RULES) {
    throw new PolicyInputError(`That document has ${passages.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  }
  const tooLong = passages.find((p) => p.content.length > MAX_RULE_LENGTH);
  if (tooLong) {
    throw new PolicyInputError(`The rule on line ${tooLong.line} is longer than ${MAX_RULE_LENGTH} characters. Split it into shorter rules.`);
  }
  const { model } = embedder();
  const vectors = await embed(passages.map((p) => passageText(input.title, p.content)));
  return forTenant(
    tenant,
    async (db) => {
      const existing = await db.query("SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = $2", [tenant.orgId, input.document_id]);
      await replacePolicyDocument(db, {
        orgId: tenant.orgId,
        documentId: input.document_id,
        title: input.title,
        updatedBy: tenant.userId,
        model,
        passages,
        vectors,
      });
      return {
        document_id: input.document_id,
        title: input.title,
        passages: passages.length,
        replaced: (existing.rowCount ?? 0) > 0,
        lines: passages.map((p) => p.line),
      };
    },
    { write: true },
  );
}
