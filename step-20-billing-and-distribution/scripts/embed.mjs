// Loads one company's sales policies, and embeds its product descriptions, so the search tools
// have something to search (book lessons 19.13 and F4).
//
//   npm run embed you@example.com hassan-wholesale          policies/hassan-wholesale, real model
//   npm run embed you@example.com hassan-wholesale local    a company in the local D1 (npm run dev)
//   npm run embed you@example.com indus-retail test         the offline test embedder (for trying things)
//   npm run embed -- --org <companyId> indus-retail         if you already know the company ID
//
// What it does, in order:
//   1. finds the company (as npm run db:seed does) and the database it lives in (shared or dedicated)
//   2. cuts each policies/<folder>/*.md into one passage per numbered rule, with its line number
//   3. embeds every passage (bge-m3 through the Workers AI REST API), checking 1,024 numbers each
//   4. replaces those documents for the company, and embeds every product description that has
//      no embedding from this model yet, all in ONE transaction (all or nothing)
// Safe to run again: documents are replaced, not duplicated. Which database: DATABASE_URL, as for
// npm run db:seed (your dev branch by default; set $env:DATABASE_URL for the step-20 branch).
import pg from "pg";
import { databaseUrl, describeUrl } from "./database-url.mjs";
import { companyDatabase, findCompany } from "./company.mjs";
import { embedderFromArgs, makeEmbedder } from "./embedder.mjs";
import { loadPolicies, policyFolders, readPolicies } from "./policies.mjs";
import { productText, vectorLiteral } from "../src/retrieval-core.js";

const args = process.argv.slice(2);
const folders = policyFolders();
const folder = args.find((a) => folders.includes(a));
if (!folder) {
  console.error(`Say which policies to load: npm run embed you@example.com <folder>, where <folder> is one of: ${folders.join(", ")}`);
  process.exit(1);
}
const { orgId } = findCompany(args, "Tell me whose company to load: npm run embed you@example.com " + folder);
const documents = readPolicies(folder);
const embedder = makeEmbedder(embedderFromArgs(args));

const target = await companyDatabase(databaseUrl(), orgId);
console.log(`Database: ${target.label}, ${describeUrl(target.url)}`);
console.log(`Embedder: ${embedder.model}`);
const client = new pg.Client({ connectionString: target.url });
await client.connect();
try {
  await client.query("BEGIN");
  const passages = await loadPolicies(client, orgId, documents, embedder, "npm run embed");

  // Product descriptions without an embedding from this model (new products, or another model).
  const { rows: products } = await client.query(
    `SELECT product_id, name, description FROM products
     WHERE org_id = $1 AND description IS NOT NULL AND description_model IS DISTINCT FROM $2
     ORDER BY product_id`,
    [orgId, embedder.model],
  );
  const vectors = products.length ? await embedder.embed(products.map((p) => productText(p.name, p.description))) : [];
  for (let i = 0; i < products.length; i++) {
    await client.query(
      "UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2",
      [orgId, products[i].product_id, vectorLiteral(vectors[i]), embedder.model],
    );
  }
  await client.query("COMMIT");
  console.log(
    `Done. Loaded ${documents.length} documents (${documents.map((d) => d.documentId).join(", ")}) as ${passages} passages, ` +
      `and embedded ${products.length} product description(s).`,
  );
  if (products.length === 0) {
    console.log("(No product needed embedding. If the company has no products yet, run npm run db:seed first, then this again.)");
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  console.error(`Embedding failed, nothing was changed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await client.end();
}
