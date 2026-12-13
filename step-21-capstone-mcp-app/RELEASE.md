# Release checklist (Stockroom Inventory)

## The path a change takes
1. Work on a branch. Push. CI (`.github/workflows/step-21-ci.yml`) runs the type check, the eval-set check, the
   architecture check and the whole test suite, including the cross-tenant suite, on a throwaway Postgres.
2. Merge to `main`. If the repository variable `STEP21_DEPLOY` is `on`, CI deploys **staging**, then runs the choice
   evals against Claude. Any failed prompt stops here.
3. You run the starred items of `TEST-PLAN.md` on staging.
4. A reviewer approves the **production** job in GitHub (Actions, the run, Review deployments). CI deploys production.
   (Until CI deploys are switched on, `npm run deploy` from your machine does this step, after steps 1 and 3.)
5. You run the starred items of `TEST-PLAN.md` on production and watch the logs for 30 minutes.

## Before you merge
- [ ] `npm run typecheck` and `npm test` pass on your machine.
- [ ] If a migration was added: `npm run db:migrate` on staging first, then on production. **Check the host it prints
      before you press Enter** (live branch and dev branch have different hosts). Never edit a migration that was applied.
- [ ] If a tool's name, description or fields changed: `npm run evals:snapshot`, and note it in the changelog below.
- [ ] No secret in the diff (`npm run security:check` runs inside `npm test`).

## Versioning and changelog
Version in `package.json` and the server version in `src/index.ts`: patch for a fix, minor for a new tool, major for a
tool or field removed or renamed. One line per release in the changelog at the end of `NOTES.md`.

## What to watch after a release (30 minutes)
Cloudflare dashboard, Workers & Pages, `learn-mcp-step-21`, Observability: search `tool_call` and `mcp_response`.
- Error rate: more than a few percent of `outcome` = `error`, or any new `database_error`.
- Slow tools: `durationMs` far above the usual; open a trace for one slow call.
- Any `tenant_unresolved` or a burst of `forbidden_role`: stop and investigate at once.

## Rollback (undo a bad release)
1. Decide fast: if a tool is broken for real users, roll back first and fix afterwards.
2. List versions: `npx wrangler deployments list` (add `--env staging` for staging).
3. Roll back: `npx wrangler rollback` (it asks which version and for a reason; the previous one is the usual choice).
4. Check `/` and `/mcp` answer, and run the starred items of `TEST-PLAN.md`.
5. A rollback does not undo database changes: that is why migrations only add (new tables, new columns) before anything
   is removed in a later release.
6. Write what happened in `NOTES.md`, then fix through the normal path above.
