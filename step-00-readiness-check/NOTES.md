# Step 00: Readiness check, my notes

Date: 28 November 2026
Computer: Windows, repo cloned with GitHub Desktop to `D:\projects\learn-mcp`

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.11.1 |
| npm | 11.6.2 |
| Git | 2.52.0.windows.1 |
| Wrangler | 4.169.0 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes: forked and cloned in GitHub Desktop; committed, tagged `step-00-done` and pushed this file myself | Nothing extra needed |
| 2. The terminal | Yes: ran all four version checks in PowerShell, and saw that `$env:STOCKROOM_ENV` disappears in a new window because it only lives in the window where it was set | Nothing extra needed |
| 3. Reading TypeScript | Yes, with help on question 2 (`await` waits for the promise from `fetch` to give the real response) | To review: 14.8 Async and await |
| 4. HTTP, JSON and APIs | Yes: found `200 OK`, `application/json; charset=utf-8`, `"default_branch": "main"`, and 404 for a repo that doesn't exist | Nothing extra needed |
| 5. SQL basics | Yes, with a hint on the GROUP BY step (answer: one row, Karachi Foods, 500). Primary and foreign keys understood | To review: 19.3 Reading SQL (blocks 2 and 3) |
| 6. Keeping secrets safe | Yes, with a hint on rotating: `.dev.vars` is in `.gitignore` because the fork is public; production secrets use `wrangler secret put`; a leaked key must be rotated first | To review: Field guide F0 and F6 |
| 7. Working with Claude in a Claude project | Yes: project has my local folder, my GitHub fork and a "never commit or push" rule; installed the `mcp-server-dev` plugin; used `build-mcp-server` (answer: a remote server over HTTP); checked what Claude can reach in the thread | Nothing extra needed |
