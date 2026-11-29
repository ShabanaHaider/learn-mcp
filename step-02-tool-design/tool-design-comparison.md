# Bad tool vs good tool: why design decides whether the model calls it right

The model never reads our code. It picks a tool, and fills in its arguments, only from the
tool's **name, description, input schema and annotations**. So those four things are the
real interface of an MCP server.

Below, the deliberately bad tool in `src/bad-tools.ts` (never registered on the server) is
compared with `create_note` and `delete_note` in `src/index.ts`.

| Design choice | Bad: `notes` | Good: `create_note` / `delete_note` | What goes wrong with the bad one |
| --- | --- | --- | --- |
| Name | `notes` | One verb per tool: `create_note`, `delete_note` | The model can't tell from the name whether the tool reads, saves or deletes. |
| Description | None | Says what it does, when to use it and when not to | The model guesses, and may call it for a question like "what did Ali want?". |
| One job per tool | `action` switches between add and delete | A separate tool for each action | A safe "add" and a dangerous "delete" share one door, so the host can't treat them differently. |
| Input schema | `action: string`, `data: any` | Required `customer` (1 to 100 characters), `kind` from a fixed list, `text` up to 2,000 characters, `id` must be a UUID | The model sends `"save"` or `"remove"`, or a 50 KB blob. Nothing stops it until the code breaks. |
| Output | Text `"ok"` | A one-line summary plus structured content (the note with its id) | The model doesn't learn the new note's id, so it can't read or delete it later. |
| Annotations | None | `readOnlyHint` on reads, `destructiveHint` on `delete_note` | Claude and ChatGPT can't tell that this tool can destroy data, so they may not ask the user first. |
| Errors | Throws `"bad action"`; says `"ok"` even when nothing was deleted | A clear message with the next step: "No note has the id ... Call list_notes to see the ids" | The model can't recover, and may tell the user a note was deleted when it never existed. |

## In accounting terms

The bad tool is like one ledger account called "Miscellaneous" that every clerk posts to in
their own way. The good toolset is a proper chart of accounts: each account has one clear
purpose, entries must follow a format before they are posted, every posting returns a
voucher number (the id), and the risky ones (write-offs, here `delete_note`) need a second
approval (the host's confirmation prompted by `destructiveHint`).
