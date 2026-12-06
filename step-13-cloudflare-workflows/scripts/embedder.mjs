// The embedder for the Node.js scripts (npm run embed, npm run eval:retrieval).
//
//   bge-m3  the real model, called through Cloudflare's Workers AI REST API (book field guide F4).
//           The Worker itself uses its AI binding instead; both run the same model, so their
//           numbers match. The REST API needs your account ID and an API token with the
//           "Workers AI" permission, kept in .dev.vars (never committed):
//             WORKERS_AI_ACCOUNT_ID=...   WORKERS_AI_TOKEN=...
//   test    the offline test embedder from src/retrieval-core.js: no network, no account.
import { checkEmbeddings, EMBEDDERS, testEmbed } from "../src/retrieval-core.js";
import { devVar } from "./database-url.mjs";

// Which embedder the command asks for: the word "test" (or --test, or EMBEDDINGS=test) means the
// test embedder; otherwise the real model.
export function embedderFromArgs(args) {
  return args.includes("test") || args.includes("--test") || process.env.EMBEDDINGS === "test" ? "test" : "bge-m3";
}

const BATCH = 50;

async function workersAi(texts) {
  const account = devVar("WORKERS_AI_ACCOUNT_ID");
  const token = devVar("WORKERS_AI_TOKEN");
  if (!account || !token) {
    console.error(
      "The real model needs WORKERS_AI_ACCOUNT_ID and WORKERS_AI_TOKEN in .dev.vars (see .dev.vars.example and the setup guide).\n" +
        "To try things offline instead, add the word test to the command, for example: npm run eval:retrieval test",
    );
    process.exit(1);
  }
  const vectors = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/@cf/baai/bge-m3`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.success) {
      // Cloudflare's error messages name the problem (bad token, wrong account), never the token.
      const why = (body.errors ?? []).map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new Error(`Workers AI refused the request: ${why}. Check WORKERS_AI_ACCOUNT_ID and WORKERS_AI_TOKEN in .dev.vars.`);
    }
    vectors.push(...checkEmbeddings(body.result?.data, batch.length)); // 1,024 numbers each, or stop
  }
  return vectors;
}

// { name, model, threshold, embed(texts) } for "bge-m3" or "test".
export function makeEmbedder(name) {
  const { model, threshold } = EMBEDDERS[name];
  const embed = name === "test" ? async (texts) => checkEmbeddings(testEmbed(texts), texts.length) : workersAi;
  return { name, model, threshold, embed };
}
