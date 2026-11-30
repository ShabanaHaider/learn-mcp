# Step 03 notes: Resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.shabana-haider.workers.dev/mcp

Stockroom's ask: reps want to attach an account's notes to a chat, and managers want one
ready-made way to ask for a summary of the notes. Step 03 keeps the four notes tools from
step 02 and adds the other two MCP primitives, so the same notes in Workers KV can be
reached three ways.

## The three MCP primitives, and who controls each

| Primitive | Who decides to use it | Example in this server |
| --- | --- | --- |
| **Tool** | The **model** decides when to call it, based on its name and description | `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Resource** | The **app or the user** decides what to attach to the chat | Every note, at `note://{id}` |
| **Prompt** | The **user** picks it, usually from a menu | `summarize_notes` |

## What was added

- **Resource template `note://{id}`.** `resources/list` returns the 100 newest notes, each named
  "Customer: kind on date" with its preview as the description. `resources/read` returns the
  note's text, labelled as data written by a rep (the same text `get_note` returns). A missing
  or malformed address returns a "resource not found" error instead of crashing.
- **List-changed notifications.** `create_note` and `delete_note` call the handler's notify
  controls (`resourcesChanged()`, plus `resourceUpdated(uri)` on delete), so a client that is
  listening can refresh its list of notes.
- **Prompt `summarize_notes`.** Two optional text arguments, `customer` and `kind`. Our notes have
  no tag field, so a customer or a kind of note plays the role of the "tag" in the step brief.
  The prompt does no work itself: it builds one user message telling the model to call
  `list_notes`, read the matching notes with `get_note` (or use attached `note://` resources),
  and write a summary grouped by customer, with next actions.
- **Tests.** Four new tests (8 in total) check the resource list, reading a note resource, the
  errors for a missing or bad address, and the prompt with and without arguments.

## Why the list-changed message only reaches some clients

The server is stateless: every request to `/mcp` builds a fresh server and then forgets it.
A notification has to travel down a connection that is still open, and the only one is a
`subscriptions/listen` stream that a client has opened on the **same running copy** of the
Worker. Cloudflare may run many copies, and a client that is not listening never hears it.
That is fine for this step: no data is lost, and any client sees the new list the next time
it asks with `resources/list`. A later step can use a Durable Object if every listener must
hear every change.

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the MCP spec and not deprecated, but few servers ship them:

- **The user has to find and pick them.** Each client shows prompts differently (a "/" menu, a
  "+" menu, or not at all), so many users never see them.
- **They are only a starting message.** A prompt can't load extra instructions later in the
  conversation, when the model actually needs them.
- **Client support is uneven,** so a procedure shipped only as a prompt may not reach some users.

A **skill served over MCP** (step 10) is a folder of instructions published as a `skill://`
resource:

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task needs it (the user can also ask for it) |
| When it loads | Once, at the start, as a message | On demand, at any point, and only the parts needed |
| Across clients | Depends on each client's prompt menu | Read through `resources/read`, which every client that supports resources can use |

So for a reusable procedure like "write the weekly notes summary", a skill is usually the better
choice. This step keeps one small prompt so we learn how the primitive works.

## Tool, resource or prompt? A review of every feature

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs to browse and page through notes on its own while it works. |
| `get_note` | Tool | The model chooses which note to read in the middle of a task, such as a summary. |
| `create_note` | Tool | It changes data. Anything with side effects must be a tool. |
| `delete_note` | Tool | It destroys data, so it is a tool with `destructiveHint: true` and the host asks first. |
| `note://{id}` | Resource | Read-only reference data the rep chooses to attach on purpose ("use this note"). |
| `summarize_notes` | Prompt | A repeated request the manager starts on purpose. In step 10 it should become a skill. |

**Suggested moves:**
- `get_note` and the `note://` resource deliberately return the same data. Keep both: the tool
  works in every client, and the resource gives the user control.
- Move the summary procedure into a skill in step 10, and keep the prompt only as a shortcut.

## Testing in each client

- **Claude Desktop (tested 30 Nov 2026):** works. In the message box, **+** then **Plugins**
  then **Stockroom Step 03** opens an "Add from Stockroom Step 03" menu with two items:
  **Summarize account notes** (the prompt, speech-bubble icon) and **Account note** (the
  resource template, page icon). The tools are not in this menu, because the model picks them.
  Clicking **Account note** attached the Karachi Foods note as a file above the message box.
  Running **Summarize account notes** with the note attached gave a correct summary (customer,
  call on 29 Nov, Ali wants a price list by Friday) and listed what the note leaves out.
  Steps 02 and 03 share the same KV namespace, so with both connectors on, Claude found the
  same note in both; step 04 makes notes private to each user.
- **ChatGPT (tested 30 Nov 2026, connected through ChatGPT Plugins):** works through the
  **tools**. Asked to summarize the account notes, ChatGPT called the notes tools and returned
  a correct summary card: 1 active note, Karachi Foods, call on 29 Nov, Ali wants a price list
  on Friday, with the note id and a recommended next action. ChatGPT did not offer the
  `note://` resource or the `summarize_notes` prompt as something to pick, so in ChatGPT today
  the same notes are reached through tools only. This is why `get_note` stays as a tool beside
  the resource.
- **MCP Inspector:** _(fill in: resources/list, resources/read and prompts/get results)_
