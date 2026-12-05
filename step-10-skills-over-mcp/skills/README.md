# Stockroom's shared skills

Every folder here is one skill, served to EVERY company by the Skills over MCP extension
(`src/skills.ts`). A skill is a `SKILL.md` (a short name and description up front, then the
instructions) plus any files it points to.

- `monthly-sales-review/`: how to prepare a monthly sales review with Stockroom's tools.

Rules for anything in this folder:

- **No company's data.** These files go to every company, so they hold no names, figures,
  targets or terms of any real company. A company's own rules come from its `company-playbook`
  skill, which the server builds per company from Neon (`src/playbook.ts`).
- **Only company-scoped tools.** A skill may only tell the model to use tools that work on the
  signed-in company (all of this server's tools do).
- **Versioned with the code.** `npm run build:skills` bundles these files into the Worker, so a
  skill changes only when you deploy. Raise `metadata.version` in the frontmatter when you change
  one, so it is easy to see which version a client loaded. The client notices the change anyway:
  every file's SHA-256 digest is in `skills/list`, and a new digest means new content.
