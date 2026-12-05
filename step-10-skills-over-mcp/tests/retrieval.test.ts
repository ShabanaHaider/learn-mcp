// Step 08: search by meaning, through the real Worker and the real SQL, with the offline TEST
// embedder (EMBEDDINGS=test in vitest.config.ts), so no test calls Workers AI.
//
//   - passages: one per rule, each with its document and line
//   - vectors: exactly 1,024 numbers, or a loud failure
//   - search_sales_policy: cites document and line, and abstains below the threshold
//   - each company gets its OWN rule for the same question (10% for Hassan, 5% for Indus)
//   - find_products: by meaning, scoped to the company
//   - add_policy_document: admins only, replaces the previous version, refuses bad documents
//   - the question set (evals/retrieval.json) passes through the Worker, as CI requires
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkEmbeddings, EMBEDDING_DIMENSIONS, splitPolicy, testEmbed } from "../src/retrieval-core.js";
import { callTool, connectAs, type Connected, type RpcReply } from "./oauth";
import { asOwner, deleteCompany, embedProducts, loadPolicies, makeDedicated, orgOf, POLICIES, seedCompany } from "./db";

const content = (reply: RpcReply) => reply.result!.structuredContent as Record<string, unknown>;
const text = (reply: RpcReply) => reply.result!.content![0].text;
type Passage = { document_id: string; title: string; line: number; content: string; similarity: number };
const passagesOf = (reply: RpcReply) => content(reply).passages as Passage[];

let hassan: Connected; // admin of Hassan Wholesale (shared tier)
let indus: Connected; // admin of Indus Retail (dedicated tier)
let hassanOrg: string;
let indusOrg: string;

beforeAll(async () => {
  hassan = await connectAs("Aamir Hassan", "aamir@search-hassan.example");
  indus = await connectAs("Imran", "imran@search-indus.example");
  hassanOrg = orgOf(hassan.token);
  indusOrg = orgOf(indus.token);
  await makeDedicated(indusOrg);
  await seedCompany(hassanOrg, "shared");
  await seedCompany(indusOrg, "dedicated");
  await loadPolicies(hassanOrg, "hassan-wholesale", "shared");
  await loadPolicies(indusOrg, "indus-retail", "dedicated");
  await embedProducts(hassanOrg, "shared");
  await embedProducts(indusOrg, "dedicated");
});
afterAll(async () => {
  await deleteCompany(hassanOrg, "shared");
  await deleteCompany(indusOrg, "shared");
  await deleteCompany(indusOrg, "dedicated");
});

describe("passages and vectors", () => {
  it("cuts a document into one passage per rule, each with the line it is on", () => {
    const { title, passages } = splitPolicy(POLICIES["hassan-wholesale"].discounts);
    expect(title).toBe("Discount policy");
    expect(passages).toHaveLength(5);
    expect(passages[0]).toMatchObject({ line: 3 });
    expect(passages[0].content).toMatch(/^1\. .*10% off/);
    // Headings, blank lines and notes are not rules; dashes are.
    expect(splitPolicy("# T\n\nA note.\n- first\n* second\n2) third").passages.map((p) => p.line)).toEqual([4, 5, 6]);
  });

  it("every vector has exactly 1,024 numbers, and anything else fails loudly", () => {
    expect(testEmbed(["hello"])[0]).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(() => checkEmbeddings([new Array(768).fill(0.1)], 1)).toThrow(/exactly 1024/);
    expect(() => checkEmbeddings([], 1)).toThrow(/Expected 1 embeddings/);
    expect(() => checkEmbeddings([[...new Array(1023).fill(0), Number.NaN]], 1)).toThrow();
  });

  it("the database refuses a vector of the wrong size", async () => {
    const error = await asOwner(async (db) => {
      try {
        await db.query("SELECT '[1,2,3]'::vector(1024)");
        return "ok";
      } catch (e) {
        return String((e as { message: string }).message);
      }
    });
    expect(error).toMatch(/expected 1024 dimensions/);
  });

  it("the test embedder is deterministic: the same text always gives the same numbers", () => {
    expect(testEmbed(["Can I give a new customer 15% off?"])).toEqual(testEmbed(["Can I give a new customer 15% off?"]));
  });
});

describe("search_sales_policy: cite or abstain", () => {
  it("answers in the user's own words and cites document, title and line", async () => {
    const reply = await callTool(hassan.token, "search_sales_policy", { question: "Can I give a 15% discount to a new customer?" });
    expect(content(reply)).toMatchObject({ abstained: false });
    const [first] = passagesOf(reply);
    expect(first).toMatchObject({ document_id: "discounts", title: "Discount policy", line: 3 });
    expect(first.content).toContain("10%");
    expect(passagesOf(reply).length).toBeLessThanOrEqual(3);
    expect(text(reply)).toContain("(Discount policy, line 3)");
  });

  it("the same question gets each company's OWN rule: 10% for Hassan Wholesale, 5% for Indus Retail", async () => {
    const question = { question: "What's the biggest discount for a first-time customer?" };
    const h = passagesOf(await callTool(hassan.token, "search_sales_policy", question));
    const i = passagesOf(await callTool(indus.token, "search_sales_policy", question));
    expect(h[0].content).toContain("10%");
    expect(i[0].content).toContain("5%");
    expect(JSON.stringify(h)).not.toContain("5% off");
    expect(JSON.stringify(i)).not.toContain("10% off");
  });

  it("abstains on a question the policies don't answer, with no passage and a clear message", async () => {
    const reply = await callTool(indus.token, "search_sales_policy", { question: "What will the weather be like in Lahore tomorrow?" });
    expect(content(reply)).toMatchObject({ abstained: true, passages: [] });
    expect(text(reply)).toContain("policies do not answer it");
  });

  it("says so plainly when a company has no policies loaded yet", async () => {
    const newcomer = await connectAs("Sara", "sara@no-policies.example");
    try {
      const reply = await callTool(newcomer.token, "search_sales_policy", { question: "Can I give a new customer a discount?" });
      expect(content(reply)).toMatchObject({ abstained: true });
      expect(text(reply)).toContain("no policy documents loaded");
    } finally {
      await deleteCompany(orgOf(newcomer.token));
    }
  });

  it("rejects an empty or huge question before searching", async () => {
    expect((await callTool(hassan.token, "search_sales_policy", { question: "" })).result!.isError).toBe(true);
    expect((await callTool(hassan.token, "search_sales_policy", { question: "x".repeat(501) })).result!.isError).toBe(true);
  });
});

describe("find_products: by meaning, inside the company", () => {
  it("finds dish soap from 'something to wash dishes'", async () => {
    const reply = await callTool(hassan.token, "find_products", { need: "something to wash dirty dishes" });
    expect(content(reply)).toMatchObject({ abstained: false });
    expect((content(reply).products as { name: string }[])[0].name).toBe("Dish Soap 500ml");
  });

  it("abstains when the catalogue has nothing like it", async () => {
    const reply = await callTool(indus.token, "find_products", { need: "a vaccine fridge for a clinic" });
    expect(content(reply)).toMatchObject({ abstained: true, products: [] });
  });
});

describe("add_policy_document: admins only, replace, refuse bad documents", () => {
  const delivery = "# Delivery charges\n\n1. Deliveries inside the city are free above 20,000 PKR.\n2. Other deliveries cost 500 PKR per carton.";

  it("an admin adds a document, and it is searchable at once, cited by line", async () => {
    const reply = await callTool(hassan.token, "add_policy_document", { document_id: "delivery", title: "Delivery charges", text: delivery });
    expect(content(reply)).toMatchObject({ document_id: "delivery", passages: 2, replaced: false, lines: [3, 4] });
    const search = await callTool(hassan.token, "search_sales_policy", { question: "How much do deliveries cost per carton?" });
    expect(passagesOf(search)[0]).toMatchObject({ document_id: "delivery", line: 4 });
  });

  it("adding it again replaces the old version: old rules are gone, nothing is doubled", async () => {
    const reply = await callTool(hassan.token, "add_policy_document", {
      document_id: "delivery",
      title: "Delivery charges",
      text: "# Delivery charges\n\n1. Every delivery costs 300 PKR per carton.",
    });
    expect(content(reply)).toMatchObject({ passages: 1, replaced: true });
    const rows = await asOwner(
      async (db) => (await db.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery'", [hassanOrg])).rows,
    );
    expect(rows).toEqual([{ line: 3, content: "1. Every delivery costs 300 PKR per carton." }]);
  });

  it("refuses a document with no rules, or too many, and saves nothing", async () => {
    const none = await callTool(hassan.token, "add_policy_document", { document_id: "empty", title: "Empty one", text: "Just a paragraph." });
    expect(none.result!.isError).toBe(true);
    expect(text(none)).toContain("No rules found");
    const many = Array.from({ length: 61 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n");
    const tooMany = await callTool(hassan.token, "add_policy_document", { document_id: "huge", title: "Huge one", text: many });
    expect(tooMany.result!.isError).toBe(true);
    expect(text(tooMany)).toContain("the limit is 60");
    const tooBig = await callTool(hassan.token, "add_policy_document", { document_id: "huge", title: "Huge one", text: "1. x".repeat(10_000) });
    expect(tooBig.result!.isError).toBe(true);
    const saved = await asOwner(
      async (db) => (await db.query("SELECT document_id FROM policy_documents WHERE org_id = $1 AND document_id IN ('empty', 'huge')", [hassanOrg])).rows,
    );
    expect(saved).toEqual([]);
  });

  it("a member gets a 403 and nothing changes", async () => {
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(indus.userId, indusOrg).run();
    try {
      const reply = await callTool(indus.token, "add_policy_document", { document_id: "discounts", title: "Discount policy", text: "1. 50% off for everyone." });
      expect(reply.result!.isError).toBe(true);
      expect(text(reply)).toContain("Forbidden (403)");
      const search = await callTool(indus.token, "search_sales_policy", { question: "What's the most I can knock off for a first-time customer?" });
      expect(passagesOf(search)[0].content).toContain("5%"); // still the real rule
    } finally {
      await env.AUTH_DB.prepare("UPDATE member SET role = 'owner' WHERE userId = ? AND organizationId = ?").bind(indus.userId, indusOrg).run();
    }
  });
});

describe("the question set (evals/retrieval.json), through the Worker", () => {
  type Question = { company: string; question: string; expect: "abstain" | { document: string; line: number } };
  const set = JSON.parse(env.TEST_EVAL_SET) as { questions: Question[] };

  it("finds every answer in the top three and abstains on every off-topic question", async () => {
    const tokens: Record<string, string> = { "hassan-wholesale": hassan.token, "indus-retail": indus.token };
    const misses: string[] = [];
    for (const q of set.questions) {
      const reply = await callTool(tokens[q.company], "search_sales_policy", { question: q.question });
      const got = content(reply);
      if (q.expect === "abstain") {
        if (!got.abstained) misses.push(`${q.question} (should abstain)`);
      } else {
        const want = q.expect;
        if (!passagesOf(reply).some((p) => p.document_id === want.document && p.line === want.line)) {
          misses.push(`${q.question} (expected ${want.document}:${want.line})`);
        }
      }
    }
    expect(misses).toEqual([]);
  });
});
