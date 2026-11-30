# Step 04 notes: sign-in with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.shabana-haider.workers.dev/mcp

**Defence video:** _(add the link here once recorded)_

## What this step does

- The `/mcp` door is locked. Claude or ChatGPT must sign the person in (OAuth) and send an access token with every request. With no token, or a bad one, the server answers 401 and tells the client where to sign in.
- Sign-in is email and password, run by Better Auth. Users, sessions, companies, members and OAuth apps live in a D1 database (`learn-mcp-step-04-auth`), used only for sign-in data.
- A first sign-up also creates a company for that person, with them as its **admin**.
- The access token carries the user's ID and the company they connected with (`https://stockroom.example/org_id`). The company is never taken from a tool argument.
- On **every** request the server looks up the person's current role in the `member` table. A demotion or removal therefore applies on the very next request, even with the same token.
- Notes are stored in KV under `org:<orgId>:user:<userId>:note:<noteId>`, so each person only ever sees their own notes.
- New admin-only tool `list_company_members`. A member gets a clear "Forbidden (403)" message.

## Tests

16 tests pass (`npm test`). They cover:

- 401 without a token, 401 with a made-up token, and the discovery documents.
- Sara can't read, list or delete Bilal's note.
- Note keys start with the company and the user.
- The first sign-up is admin; a demotion applies on the next request; a removed member gets 403.
- All the Step 03 notes tests, now run as a signed-in user.

## Which client registration do Claude and ChatGPT use?

- **Claude** uses **Client ID Metadata Documents (CIMD)**. Its client ID is a web address (`https://claude.ai/oauth/mcp-oauth-client-metadata`) that points at a small JSON file describing Claude. I saw this in the sign-in address when connecting.
- **Dynamic Client Registration (DCR)** stays on as the fallback the 2026-07-28 spec still allows, for clients that don't support CIMD yet. ChatGPT connected successfully with sign-in (its plugin page shows "Authorization supported: OAuth").

## Two problems I hit, and the fixes

1. **"ZodLazy is not a constructor" when deployed.** The bundler started some code before the zod library was ready. Fix: `src/zod-first.ts` loads zod first, and `index.ts` imports it as its very first line.
2. **Sign-up failing on the live server ("Failed to fetch").** Better Auth's default password hashing is slow plain JavaScript. The free Workers plan allows only about 10 ms of CPU per request. Fix: `src/password.ts` hashes passwords with PBKDF2 (100,000 rounds) through the runtime's built-in Web Crypto, and sign-up then worked. It is still not certain that CPU time was the only cause.

## Security review (prompt 8)

| Area | What I checked | Result |
| --- | --- | --- |
| Token validation | `requireMcpAuth` checks the token's signature, issuer, audience (must be this server's `/mcp`) and expiry. The role is looked up fresh each request. | OK |
| Where the company comes from | Only from the signed token. No tool takes a company or user ID. | OK |
| Redirect URIs | Better Auth only sends the browser to a redirect address the app registered. With DCR, though, **anyone** can register an app and give it any name, even "Claude". | **Fixed:** the consent page now also shows the website you will be sent back to (for example `claude.ai`), which an app can't fake. A test checks that this address reaches the consent page. |
| Secrets | `BETTER_AUTH_SECRET` is set with `wrangler secret put` and kept in `.dev.vars` locally. `.dev.vars` is ignored by Git; only `.dev.vars.example` is committed. | OK |
| CORS | `/mcp` allows any origin, but it uses bearer tokens rather than cookies, so another website can't borrow a signed-in person's access. Better Auth checks the `Origin` of cookie requests against our own address (protects against cross-site forgery). | OK |
| Sign-in pages | A strict Content-Security-Policy with a per-page nonce, and no framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), so nobody can trick a person into clicking "Allow" inside a hidden frame. | OK |
| Fetching CIMD files | Only `https`, only GET/HEAD, and no redirects. A deployed Worker can only reach the public internet. | OK |

**Left for later (step 16, hardening):**

- Anyone can sign up, and email addresses aren't verified. This is fine for a test server; a real client deployment would verify emails and invite staff into a company.
- Better Auth's built-in rate limit keeps its counts in memory, so it isn't shared between copies of the Worker. Durable Objects (step 11) or a database-backed limit would fix that.
- PBKDF2 runs 100,000 rounds, which is the most Cloudflare allows. That is below today's recommended 600,000, so stronger sign-in (SSO, or a paid plan's CPU budget) is the longer-term answer.

## Idea for later: zones in the organogram

Stockroom's customers could be grouped into Southern, Central and Northern zones, with each customer (for example Hassan Wholesale or Karachi Foods) as its own company inside a zone. This would be decided in a later step; for now each customer is one company (tenant).
