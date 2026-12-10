# Staging: how it was set up (Step 18)

Production is the Worker `learn-mcp-step-18`. Staging is a separate Worker, `learn-mcp-step-18-staging`, with its own
D1 database, KV store, four queues, Workflow, Durable Object, two Hyperdrive connections and Neon branch
(`step-18-staging`, made from `step-18`). Nothing is shared with production. Run the commands from this folder.

1. Cloudflare resources (answer `N` if Wrangler offers to edit your config; paste each printed id into
   `wrangler.jsonc`, in the `env.staging` block, in place of the matching `PASTE-YOUR-STAGING-...` text):
   - `npx wrangler d1 create learn-mcp-step-18-staging-auth`
   - `npx wrangler kv namespace create learn-mcp-step-18-staging-cache`
   - `npx wrangler queues create learn-mcp-step-18-staging-order-imports`
   - `npx wrangler queues create learn-mcp-step-18-staging-order-imports-dlq`
   - `npx wrangler queues create learn-mcp-step-18-staging-events`
   - `npx wrangler queues create learn-mcp-step-18-staging-events-dlq`
2. Neon: a new branch `step-18-staging` with parent `step-18`. Copy its OWNER connection string.
3. In PowerShell (the string stays in that window; close it afterwards):
   - `$env:DATABASE_URL = "<the step-18-staging owner string>"`
   - `npm run db:migrate`
   - `npm run db:app-role staging`
   - `npm run hyperdrive:create:staging`
4. Sign-in database: `npx wrangler d1 migrations apply learn-mcp-step-18-staging-auth --remote --env staging`
5. Secrets, three DIFFERENT new random values (never reuse production's):
   `npx wrangler secret put BETTER_AUTH_SECRET --env staging`, then `CONFIRM_SECRET`, then `EVENTS_SECRET`.
6. Deploy: `npm run deploy:staging`. Production: `npm run deploy:production`.

Staging's address: https://learn-mcp-step-18-staging.shaidera-us.workers.dev/mcp
