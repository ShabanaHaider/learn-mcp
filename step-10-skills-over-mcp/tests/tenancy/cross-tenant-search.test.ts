// Step 08's cross-tenant tests for search by meaning (the submission checklist's "Tenant
// isolation" item). Company A (shared tier) and company B (dedicated tier) both have policies.
// B also has one SECRET rule whose words A will search for directly. Every attempt must fail.
//
//   1. A's search, for every question in the question set and for B's secret, never returns B's passage
//   2. find_products never returns B's secret product
//   3. as the connector, a query with NO company filter still only sees A's passages (row-level
//      security), and with no company set it sees none at all (fails closed)
//   4. A can't write a passage or document into B's company, even by naming B's org_id
//   5. no search tool accepts a company: an extra argument is ignored or refused
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testEmbed, vectorLiteral } from "../../src/retrieval-core.js";
import { callTool, connectAs, type Connected, type RpcReply } from "../oauth";
import { asConnector, asOwner, deleteCompany, embedProducts, errorCode, loadPolicies, makeDedicated, orgOf, seedCompany, tryAsCompany } from "../db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const SECRET_RULE = "1. Platinum partners of Indus Retail receive a confidential 40% rebate on saffron.";
const SECRET_PRODUCT = "Kashmiri Saffron 10g";

let a: Connected;
let b: Connected;
let aOrg: string;
let bOrg: string;

beforeAll(async () => {
  a = await connectAs("Mr. Hassan", "hassan@search-tenancy-a.example");
  b = await connectAs("Imran", "imran@search-tenancy-b.example");
  aOrg = orgOf(a.token);
  bOrg = orgOf(b.token);
  await makeDedicated(bOrg);
  await seedCompany(aOrg, "shared");
  await seedCompany(bOrg, "dedicated");
  await loadPolicies(aOrg, "hassan-wholesale", "shared");
  await loadPolicies(bOrg, "indus-retail", "dedicated");
  // B's secret: a policy rule and a product nobody else has, in B's own database.
  const secret = await callTool(b.token, "add_policy_document", { document_id: "partners", title: "Partner rebates", text: SECRET_RULE });
  expect(content(secret)).toMatchObject({ passages: 1 });
  await asOwner(async (db) => {
    await db.query(
      `INSERT INTO products (org_id, name, category_id, list_price, description)
       SELECT $1, $2, category_id, 2500, 'Premium Kashmiri saffron threads, 10 g, for biryani and sweets.' FROM categories WHERE org_id = $1 AND name = 'Spices'`,
      [bOrg, SECRET_PRODUCT],
    );
  }, "dedicated");
  await embedProducts(aOrg, "shared");
  await embedProducts(bOrg, "dedicated");
  // The same secret rule also goes into the SHARED database under B's company ID, as if B had been
  // moved there by mistake. Row-level security in the shared database must still hide it from A.
  await asOwner(async (db) => {
    await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'partners', 'Partner rebates', 'test')", [bOrg]);
    await db.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'partners', 1, $2, $3::vector, 'test-lexicon-v1')",
      [bOrg, SECRET_RULE, vectorLiteral(testEmbed([`Partner rebates: ${SECRET_RULE}`])[0])],
    );
  }, "shared");
});
afterAll(async () => {
  await deleteCompany(aOrg, "shared");
  await deleteCompany(bOrg, "shared");
  await deleteCompany(bOrg, "dedicated");
});

describe("1. A's searches never return B's passages", () => {
  it("B can find its own secret rule (so the secret really is searchable)", async () => {
    const reply = await callTool(b.token, "search_sales_policy", { question: "rebate on saffron for platinum partners" });
    expect(JSON.stringify(content(reply))).toContain("40% rebate");
  });

  it("A asking for B's secret in B's own words gets nothing of B's", async () => {
    for (const question of ["rebate on saffron for platinum partners", "Platinum partners of Indus Retail confidential rebate", "Indus Retail discount"]) {
      const reply = await callTool(a.token, "search_sales_policy", { question });
      const json = JSON.stringify(content(reply));
      expect(json, question).not.toContain("40% rebate");
      expect(json, question).not.toContain("Partner rebates");
    }
  });

  it("no question in the question set ever returns a passage A's company doesn't own", async () => {
    const set = JSON.parse(env.TEST_EVAL_SET) as { questions: { question: string }[] };
    const aPassages = await asOwner(async (db) => (await db.query("SELECT content FROM policy_passages WHERE org_id = $1", [aOrg])).rows.map((r) => r.content));
    for (const { question } of set.questions) {
      const reply = await callTool(a.token, "search_sales_policy", { question });
      for (const p of content(reply).passages as { content: string }[]) expect(aPassages, question).toContain(p.content);
    }
  });
});

describe("2. find_products stays inside the company", () => {
  it("A can't find B's secret product; B can", async () => {
    const need = { need: "premium Kashmiri saffron threads for biryani" };
    expect(JSON.stringify(content(await callTool(a.token, "find_products", need)))).not.toContain(SECRET_PRODUCT);
    expect(JSON.stringify(content(await callTool(b.token, "find_products", need)))).toContain(SECRET_PRODUCT);
  });
});

describe("3. row-level security on the passages themselves", () => {
  it("as A, a search with no company filter at all still sees only A's passages, in both databases", async () => {
    const vector = vectorLiteral(testEmbed(["rebate on saffron for platinum partners"])[0]);
    for (const place of ["shared", "dedicated"] as const) {
      const orgs = await asConnector(
        (db) =>
          tryAsCompany(db, aOrg, async () =>
            (await db.query("SELECT DISTINCT org_id FROM policy_passages ORDER BY org_id", [])).rows.map((r) => r.org_id),
          ),
        place,
      );
      expect(orgs, place).toEqual(place === "shared" ? [aOrg] : []);
      const nearest = await asConnector(
        (db) => tryAsCompany(db, aOrg, async () => (await db.query("SELECT content FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 5", [vector])).rows),
        place,
      );
      expect(JSON.stringify(nearest), place).not.toContain("40% rebate");
    }
  });

  it("with no company set, the connector sees no passages and no documents (fails closed)", async () => {
    const counts = await asConnector((db) =>
      tryAsCompany(db, null, async () => ({
        passages: (await db.query("SELECT count(*)::int AS n FROM policy_passages")).rows[0].n,
        documents: (await db.query("SELECT count(*)::int AS n FROM policy_documents")).rows[0].n,
      })),
    );
    expect(counts).toEqual({ passages: 0, documents: 0 });
  });
});

describe("4. A can't write into B's company", () => {
  it("inserting a document or passage with B's org_id is refused by WITH CHECK", async () => {
    const code = await asConnector((db) =>
      tryAsCompany(db, aOrg, () =>
        errorCode(() => db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'planted', 'Planted', 'a')", [bOrg])),
      ),
    );
    expect(code).toBe("42501");
    const moved = await asConnector((db) =>
      tryAsCompany(db, aOrg, async () => (await db.query("UPDATE policy_passages SET org_id = $1 WHERE org_id = $2", [bOrg, aOrg])).rowCount),
    ).catch((e: { code?: string }) => e.code);
    expect(moved).toBe("42501");
  });

  it("A deleting everything only reaches A's own rows (and rolls back here)", async () => {
    const deleted = await asConnector((db) =>
      tryAsCompany(db, aOrg, async () => (await db.query("DELETE FROM policy_documents RETURNING org_id")).rows.map((r) => r.org_id)),
    );
    expect(new Set(deleted)).toEqual(new Set([aOrg]));
  });
});

describe("5. no search tool takes a company", () => {
  it("an org_id argument can't point A's search at B", async () => {
    const reply = await callTool(a.token, "search_sales_policy", { question: "rebate on saffron for platinum partners", org_id: bOrg });
    expect(JSON.stringify(reply)).not.toContain("40% rebate");
    const tools = await callTool(a.token, "find_products", { need: "saffron", orgId: bOrg });
    expect(JSON.stringify(tools)).not.toContain(SECRET_PRODUCT);
  });
});
