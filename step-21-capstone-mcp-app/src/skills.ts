// Step 10: Skills over MCP (the io.modelcontextprotocol/skills extension, book lessons 20.11-20.12).
//
// What the SDK does for us (@modelcontextprotocol/server/ext/skills, SkillsExtension):
//   * answers skills/list and skills/get, and declares the extension in the server's capabilities;
//   * serves every skill file through resources/read, under skill://stockroom/...;
//   * checks each skill entry (name matches its folder, description length, every file listed
//     with its SHA-256 digest and size), so a client can verify what it loads.
//
// What WE decide, in the SkillSource below:
//   * WHICH skills each caller sees: the shared weekly-reorder-review skill (the same for every
//     company, from skills/ in this folder) plus a company-playbook skill built for the caller's
//     company from its data in Neon. The company comes only from the tenant context (the verified
//     token), never from the request, and no skill address names a company: the same address,
//     skill://stockroom/company-playbook/SKILL.md, means "MY company's playbook" for every caller.
//   * the CACHE SCOPE: the list and the playbook depend on who asks, so every answer is marked
//     cacheScope "private" with ttlMs 0. No shared cache may hand one company's playbook to another.
//
// Nothing is kept in the Worker's memory between requests: the entries are built for each request.
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { SHARED_SKILL_FILES } from "./generated/skills";
import { getPlaybook, renderPlaybookSkill } from "./playbook";
import { getSettings } from "./settings";
import type { TenantContext } from "./tenant";

export const SKILLS_BASE_URI = "skill://stockroom/";
export const PLAYBOOK_SKILL = "company-playbook";
export const PLAYBOOK_SKILL_URI = `${SKILLS_BASE_URI}${PLAYBOOK_SKILL}/SKILL.md`;

// One skill: its entry (what skills/list shows) and the text of each of its files, by URI.
interface BuiltSkill {
  entry: Skill;
  files: Map<string, string>;
}

async function build(name: string, files: Record<string, string>): Promise<BuiltSkill> {
  const entry = await skillEntry(name, files, { baseUri: SKILLS_BASE_URI });
  const byUri = new Map<string, string>();
  for (const [path, text] of Object.entries(files)) byUri.set(`${SKILLS_BASE_URI}${name}/${path}`, text);
  return { entry, files: byUri };
}

// The caller's company's playbook skill, built from its data in Neon and its settings.
async function playbookSkill(tenant: TenantContext): Promise<BuiltSkill> {
  const [playbook, { settings }] = await Promise.all([getPlaybook(tenant), getSettings(tenant)]);
  return build(PLAYBOOK_SKILL, { "SKILL.md": renderPlaybookSkill(playbook, settings) });
}

// The shared skills (skills/ in this folder): the same for every company, no company data.
function sharedSkills(): Promise<BuiltSkill[]> {
  return Promise.all(Object.entries(SHARED_SKILL_FILES).map(([name, files]) => build(name, files)));
}

// Every skill this caller may see: the shared ones first, then their company's playbook.
async function skillsFor(tenant: TenantContext): Promise<BuiltSkill[]> {
  return [...(await sharedSkills()), await playbookSkill(tenant)];
}

// Built for one request, for one company. Only the shared skills are needed to answer a read of
// a shared file, so the database is asked for the playbook only when the playbook is wanted.
function sourceFor(tenant: TenantContext): SkillSource {
  const isPlaybook = (uri: string) => uri.startsWith(`${SKILLS_BASE_URI}${PLAYBOOK_SKILL}/`);
  return {
    async list() {
      return { skills: (await skillsFor(tenant)).map((s) => s.entry) };
    },
    async get(uri) {
      const skills = isPlaybook(uri) ? [await playbookSkill(tenant)] : await sharedSkills();
      return skills.find((s) => s.entry.uri === uri)?.entry;
    },
    async read(uri) {
      const skills = isPlaybook(uri) ? [await playbookSkill(tenant)] : await sharedSkills();
      for (const skill of skills) {
        const text = skill.files.get(uri);
        if (text !== undefined) return { text, mimeType: "text/markdown" };
      }
      return undefined; // the SDK answers "resource not found"
    },
  };
}

// The skills extension for this request's company. index.ts attaches it to the server it builds
// for the request, before the server answers anything.
export function skillsExtensionFor(tenant: TenantContext): SkillsExtension {
  return new SkillsExtension({
    source: sourceFor(tenant),
    baseUri: SKILLS_BASE_URI,
    // Per-company answers: never cached for anyone else, and not kept at all.
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  });
}
