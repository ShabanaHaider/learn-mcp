// Reads a company's policy documents from policies/<folder>/*.md and cuts each into one passage
// per rule (the same splitPolicy() the Worker's add_policy_document uses).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { passageText, replacePolicyDocument, splitPolicy } from "../src/retrieval-core.js";

export const POLICIES_DIR = fileURLToPath(new URL("../policies/", import.meta.url));

// The policy folders that exist, such as ["hassan-wholesale", "indus-retail"].
export function policyFolders() {
  return readdirSync(POLICIES_DIR).filter((f) => statSync(POLICIES_DIR + f).isDirectory());
}

// [{ documentId, title, passages: [{ line, content }] }] for one folder.
export function readPolicies(folder) {
  const dir = POLICIES_DIR + folder + "/";
  if (!existsSync(dir)) throw new Error(`There is no folder policies/${folder}. Choose one of: ${policyFolders().join(", ")}`);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const documentId = file.replace(/\.md$/, "");
      const { title, passages } = splitPolicy(readFileSync(dir + file, "utf8"));
      if (passages.length === 0) throw new Error(`policies/${folder}/${file} has no numbered rules.`);
      return { documentId, title: title ?? documentId, passages };
    });
}

// Embeds a folder's documents and stores them for one company, replacing earlier versions.
// The caller holds the transaction. Returns how many passages were stored.
export async function loadPolicies(db, orgId, documents, embedder, updatedBy) {
  let count = 0;
  for (const doc of documents) {
    const vectors = await embedder.embed(doc.passages.map((p) => passageText(doc.title, p.content)));
    await replacePolicyDocument(db, {
      orgId,
      documentId: doc.documentId,
      title: doc.title,
      updatedBy,
      model: embedder.model,
      passages: doc.passages,
      vectors,
    });
    count += doc.passages.length;
  }
  return count;
}
