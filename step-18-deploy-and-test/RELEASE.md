# Release checklist (Step 18)

## The path a change takes
1. Work on a branch. Push. CI runs the type check, evals consistency, architecture check and the whole test suite
   (including the cross-tenant suite).
2. Merge to `main`. CI deploys **staging**, then runs the choice evals against Claude. Any failed prompt stops here.
3. You run `TEST-PLAN.md` on staging (the starred items at least).
4. A reviewer approves the **production** job in GitHub (Actions, the run, Review deployments). CI deploys production.
5. You run the starred items of `TEST-PLAN.md` on production and watch the logs for 30 minutes.

## Before you merge
- [ ] `npm run typecheck` and `npm test` pass on your machine.
- [ ] If a migration was added: run `npm run db:migrate` on the staging branch first, then on production (the owner string stays
      on your machine, in a PowerShell window you close afterwards). Never edit a migration that was already applied.
- [ ] If a tool's name, description or fields changed: `npm run evals:snapshot`, and say so in the changelog (clients' saved
      prompts may depend on old field names; keep the old field for a while when you rename one).
- [ ] No secret in the diff (`npm run security:check` runs inside `npm test`).

## Versioning and changelog
- Version in `package.json` (and the server version in `src/index.ts`): patch for a fix, minor for a new tool, major for a
  tool or field that is removed or renamed.
- One line per release in `NOTES.md` or a `CHANGELOG.md`: date, version, what changed, who approved.

## Gradual rollout
Staging is the first rollout. For a risky change to production only, use Cloudflare's gradual deployments: upload a new version
without activating it, send a small share of requests to it, watch, then raise the share (`npx wrangler versions upload`,
then `npx wrangler versions deploy`). Docs: developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/

## What to watch after a release (30 minutes)
Cloudflare dashboard, Workers & Pages, the Worker, Observability: search `tool_call` and `mcp_response` (step 17's structured logs).
- Error rate: more than a few percent of requests with status 500, or any new `*_unreadable` or `unknown_queue` event.
- Slow tools: `ms` far above the usual in `mcp_response`; open a trace for one slow call.
- Queue backlog and the dead-letter queues; a failed Workflow run.
- Any `tenant` or `forbidden` event that was not there before: stop and investigate at once.

## Rollback (undo a bad release)
1. Decide fast: if a tool is broken for real users, roll back first and fix afterwards.
2. List versions: `npx wrangler deployments list` (add `--env staging` for staging).
3. Roll back: `npx wrangler rollback` (it asks which version and for a reason; the previous one is the usual choice).
4. Check `/` and `/mcp` answer, and run the starred items of `TEST-PLAN.md`.
5. A rollback does not undo database changes: that is why migrations add before they remove.
6. Write what happened in NOTES.md, then fix through the normal path above.

Practice (do once on **staging**): deploy a harmless change, run `npx wrangler rollback --env staging`, and record the two
version ids and the time it took in NOTES.md.
