// Step 10: bundles the shared skills in skills/ into the Worker.   npm run build:skills
//
// A Worker can't read files from disk while it runs, so the skill files are turned into one
// TypeScript file the Worker imports, like the widget pages (scripts/build-widgets.mjs).
//
// Input:  skills/<name>/SKILL.md and any other files under skills/<name>/ (one folder per skill)
// Output: src/generated/skills.ts   { "<name>": { "SKILL.md": "...", "references/x.md": "..." } }
// The output is build output: it is git-ignored and rebuilt before dev, test, typecheck and deploy.
// The skill's digests (SHA-256 of each file) are worked out by the SDK when the Worker serves it.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";

// Line endings are made "\n" so the digests are the same on Windows and on Linux.
function readText(path) {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function filesUnder(dir, prefix = "") {
  const out = {};
  for (const name of readdirSync(dir).sort()) {
    const full = `${dir}/${name}`;
    const relative = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) Object.assign(out, filesUnder(full, relative));
    else out[relative] = readText(full);
  }
  return out;
}

const skills = {};
for (const entry of readdirSync("skills", { withFileTypes: true })) {
  if (!entry.isDirectory()) continue; // skills/README.md is for people, not a skill
  if (!existsSync(`skills/${entry.name}/SKILL.md`)) {
    console.error(`skills/${entry.name} has no SKILL.md, so it isn't a skill. Add one or remove the folder.`);
    process.exit(1);
  }
  skills[entry.name] = filesUnder(`skills/${entry.name}`);
  const count = Object.keys(skills[entry.name]).length;
  console.log(`  skill ${entry.name}: ${count} file(s)`);
}

mkdirSync("src/generated", { recursive: true });
writeFileSync(
  "src/generated/skills.ts",
  "// Built by npm run build:skills from skills/. Do not edit: change the files in skills/ instead.\n" +
    `export const SHARED_SKILL_FILES: Record<string, Record<string, string>> = ${JSON.stringify(skills, null, 2)};\n`,
);
console.log(`Done: ${Object.keys(skills).length} shared skill(s).`);
