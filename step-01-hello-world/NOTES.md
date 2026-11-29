# Step 01 notes: Hello World MCP server

**Live MCP URL:** https://learn-mcp-step-01.shabana-haider.workers.dev/mcp

A minimal remote MCP server for Stockroom on Cloudflare Workers, with two read-only tools:

- `greet`: takes a required `name` (1 to 100 characters) and returns a friendly greeting.
- `get_time`: takes an optional IANA `timezone` (for example `Asia/Karachi`) and returns the current time; without one it answers in UTC. An unknown timezone gets a clear, recoverable error.

## How it works

- `src/index.ts` creates the MCP handler **once**, with Cloudflare's stateless `createMcpHandler` (from `agents/mcp/server`) and MCP SDK v2.
- For **every request** the handler calls a factory that builds a brand-new `McpServer` and registers the tools. Nothing about a request is kept in memory, so no caller can ever see another caller's data, and any copy of the Worker can answer any request.

## Run, test and deploy

Run these from inside `step-01-hello-world/`:

```
npm install          # install the pinned dependencies
npm run typecheck    # wrangler types && tsc (type-check only, no build)
npm run dev          # local server at http://localhost:8787/mcp
npm test             # Vitest inside the Workers runtime
npm run deploy       # publish to Cloudflare as learn-mcp-step-01
```

The first deploy needs `npx wrangler login` and asks you to register a workers.dev subdomain.

## Tests

`test/stateless.test.ts` sends 20 concurrent `greet` calls with different names and checks that each reply contains its own name and no one else's. A second test checks that `get_time` returns an error for an unknown timezone. Result on my PC: 2 of 2 passed.

**What if the McpServer were created once at module level?** Today nothing visible would break, because these two tools keep no data (I tried it and the test still passed). The danger comes from Step 4, when each request carries who is signed in: a shared server could carry one user's details into another user's request. A fresh server per request makes that impossible by design.

## Testing in clients

- **Claude (claude.ai):** added as a custom connector named "Stockroom Step 01" with **No sign-in**. Claude called `greet` and `get_time` successfully. Screenshot: `claude.png`.
- **ChatGPT (developer mode):** added as a custom MCP server with **No authentication** (it worked on a free plan). ChatGPT called `greet`, which returned the exact server text "Hello, Fatima! Welcome to Stockroom's MCP server." For the time it showed its own clock card. ChatGPT labels the call "Greeting sent", but nothing is sent to anyone: `greet` only returns text to the chat. Screenshot: `chatgpt.png`.

## Problems I hit and how I solved them

- **MCP Inspector would not start on Windows.** Windows Security blocked an unsigned native file (`rolldown-binding.win32-x64-msvc.node`), so the Inspector failed with "Cannot find native binding". I did not turn Windows Security off. Instead I tested the server directly from PowerShell with `Invoke-RestMethod`, sending the MCP-Protocol-Version, Mcp-Method and Mcp-Name headers and a `_meta` envelope that the 2026-07-28 spec requires.
- **"Method not found" locally.** The server had no tools registered yet (an old copy of `src/index.ts`). After the file with both tools was in place, the calls worked.
- **`npm run deploy` failed with ENOENT.** I was in the repo root instead of the step folder. `cd step-01-hello-world` fixed it.
- **Claude said "Couldn't register with ... sign-in service".** The connector had been saved with a sign-in option. Removing it and adding it again with **No sign-in** fixed it.

## Secrets

This step has no secrets. `.dev.vars.example` is an empty template; a real `.dev.vars` would stay on my computer because `.gitignore` blocks it.
