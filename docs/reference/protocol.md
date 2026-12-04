# CLI protocol details

[CLI workflow](cli.md) · [HTTP API](http-api.md)

Use this reference to read agent results, work out what succeeded after an error, or build a client on the CLI. Tether's agent tools return the same results; the [HTTP API](http-api.md) describes those tools and the service's routes.

## Responses and diagnostics

`TETHER_RUNTIME_DIR` and `TETHER_CONFIG_DIR` can set exact private directories for an isolated run. Exit code `0` is success, `1` is an operational failure or refusal, and `2` is invalid usage.

An agent command (`review`, `thread`, `reply`, `note`, `acknowledge`, `add`, `moved`, `leave`, `join`, `wait`) prints only what the agent needs: a read's data as JSON; a change's news as one sentence, or as JSON when it carries data; nothing for a change with no news; and `{"error": {"code", "message"}}` for a refusal. Every other command, and an agent command with `--json`, prints one protocol-v1 JSON object:

```json
{"protocol":1,"ok":true,"command":"add","data":{"news":"Tether keeps nothing inside the file; edit it with your own tools.","added":["/absolute/path/to/document.md"]}}
```

`add`'s result leaves out the rest of the registry and routine terminal-integration details. If a terminal shortcut update fails, its news says so. Use `folio list` to inspect the registry and `folio sync` for synchronization diagnostics.

An import can report overall command success even when some items fail. Its result still includes each item's success or failure and the overall import outcome.

Errors have a stable `error.code` and a readable message. An agent command's refusal means nothing was applied; its message names what fixes it, and `details` appears only when it carries something to act on, such as a repeated quote's `candidates`, or `outcome` when a change partly applied (`partially_applied`, with `completed`) or its outcome is uncertain (`outcome_unknown`).

Other commands' errors, a removed or unknown command's included, carry more. When available, `error.details.diagnostic` includes the underlying filesystem or transport codes, syscall, path, and child exit status, and `error.details.httpStatus` the HTTP status. Diagnostics redact known credential forms and indicate when output has been truncated to fit a limit. For commands with several steps, `details.completed` lists the steps known to have finished. Every such error's `details.outcome` is one of `not_applied`, `partially_applied`, `applied` and `outcome_unknown`, and `details.retrySafe` says whether repeating the identical command is harmless. An export that was written but failed directory synchronization reports `applied` and `durability: "unconfirmed"`. An error here doesn't mean the file is absent.

If a recorded service can't be reached, Tether reports a reachability error. It doesn't assume the service has stopped or start another process.

## Agent results

The CLI and the service ship together; update both when adopting this contract.

| Command | Data |
| --- | --- |
| `review` | `changes` when others changed the body, `threads`, `continuation` when more |
| `thread` | `id`, `quote`, `status` when resolved, `orphaned`, `visual` and `image` when they apply, `messages`, `continuation` when more |
| `reply` | News when there is any: `messages` the author hadn't been shown, a repeat's sentence, a request to name itself; `--json` adds `thread` |
| `note` | News when there is any; `--json` adds the new `thread` |
| `add` | News when there is any; `--json` adds `added` and, for an agent session or an issued ID, `go` per document (for an issued ID, `registered: false` and the `wait` that registers it) |
| `join` | `news`, and the agent's `review` |
| `wait` | `{turn: {doc, cursor}, review}`, `{turn: null, cursor}` or `{turn: null, stopped: true}` |
| `help` | Command names at top level, group syntax, or a command's usage and description |

A field is sent only when it says something: `orphaned`, `truncated` and `edited` when true, `status` for a thread that isn't open, `earlier` when there are older messages. An author is a name, or `you` for the human. When Tether issued the caller an ID, a result carries it as `agent`, with a sentence asking the agent to pass it.

`review` lists each thread with a message, other than the agent's own, that the agent has not handled, ordered by that thread's first such message; with `all`, every thread. A Go carries the same result, whole, on one page. An open thread is `{id, quote, earlier?, messages}`: `messages` starts at the message before the first new one, so a reply can be read in context, and `earlier` counts the messages before that. A resolved or deleted thread is `{id, status}`. A message is `{author, body}`, with `edited: true` when its text was edited. A passage is quoted up to 240 bytes, ending in `…` when cut.

A Go can carry the human's `request`, a note on the whole document for this turn, as its review's first field. With nothing else new, that review is `{"request": …}` alone. A request the agent didn't receive, from a Go that failed before arriving or that a later press replaced, rides with the next press, the earlier first; `request` is then the list of notes in the order written. So does the note of a Go that a role takeover or removing the agent retired before it arrived; the Go itself isn't replayed. A Go the human cancelled isn't carried. A Go still on its way isn't counted, since it may yet arrive; if it then fails, the press after that carries its notes. Once a press carries a note, or a Go holding it arrives, it isn't carried again. On a route that can't carry the review (a line typed into a cmux terminal), `review` returns the request first until that Go's turn finishes; on the others, `review` doesn't repeat it. The request is kept with the Go only, not in the document's conversation.

Continuations bind the agent and document state; restart the read if a continuation is rejected.

### Changes

`changes` holds the lines that anyone other than the agent changed since the body it last acknowledged, in unified-diff form: each changed region with the nearest line of text on each side (and any blank lines between), as `@@ -old,count +new,count @@` and then lines marked ` `, `-` or `+`. It comes on a review's first page and in a Go, whole. When no one else changed anything, there is no field. When the version the agent acknowledged wasn't kept, `changes` is a sentence saying so instead of lines. With no acknowledgement yet, there is no field.

Tether records each version of the body it reads or saves, with who wrote it. A save from the reader is the user's. A change found only on disk is the agent's whose Go turn was running then, when exactly one was; otherwise it counts as someone else's. The agent's own lines don't show, but a line someone else changed or removed afterward does, including one the agent wrote.

`changes` leaves out lines a reader save only respelled. A save from the reader sends `baseline`, the text it would have saved with no edit; the lines that differ between the replaced body and that baseline are respellings, and the rest are the user's changes. Across several saves, a line shows unless every change to it came from a respelling. A change to the file outside the reader shows as it is.

`changes` follows the body versions Tether stores, which survive a restart. For each document, Tether keeps the versions from the oldest one something points at onward: the version the user last read in a reader, each agent's acknowledged version, each review shown to an agent that it hasn't acknowledged yet (including a Go on its way), and the version a reader was given until it records it as read. Among those it keeps the versions whose next version has a different author, every pointed-at version, each reader save that respelled the version it replaced, with that version, and the latest. So a run of one author's versions is kept as its last, except where something points into it or a save in it respelled. A document nothing points at keeps only its latest version. Deleting a conversation deletes its versions.

A document counts as reviewed by the agent that adds it, as of the add: its acknowledged body becomes the current one. Threads already on the document stay new.

### Acknowledging

Acknowledging records how far an agent has handled the review, bounded by what Tether showed it. A review page, a thread read whole, a Go once it arrives, and a reply's result count as shown.

- When a Go's turn finishes, Tether acknowledges what that Go carried, for that agent. A note that arrived after the Go stays new. A Go that failed acknowledges nothing, and a Go on a route that can't carry the review (a line typed into a cmux terminal) carries none, so the agent acknowledges itself.
- `acknowledge` acknowledges the last review Tether showed that agent on that document, and the threads it has read whole with `thread` since, as far as it read them. It is refused when there was nothing.
- A reply acknowledges its thread as far as Tether had shown that agent the thread: the last review it was shown, the thread as it last read it, or its own earlier reply there. A message from someone else that it hadn't been shown stays new and comes back in the reply's result as `messages`; once returned, it counts as shown.

### Repeats

There are no operation IDs. A reply repeated by the same agent, in the same thread, with the same text, within ten minutes, is applied once; so is a note by the same agent on the same passage with the same text. The repeat succeeds and says the first landed and this one wasn't applied. A human's repeated notes are each applied.

### Pages

`review` and `thread` hold 50 items and 16 KiB of serialized result data a page. A review holds whole threads; a message longer than 4 KiB in it is cut, with `truncated: true`, and a thread still too large for the page alone is cut the same way. `thread` holds whole messages, one past the budget on a page of its own. A `continuation` appears only when items did not fit; pass it back with the same document and agent. Continuations keep the snapshot from the original read and reject a read if the Markdown has changed. They expire after 30 days. A review page counts as shown only through the threads it showed, so finish all pages before acknowledging.

### Quotes

`note`'s `quote` is the passage as it reads rendered, without Markdown syntax. When a quote repeats, pass `prefix` or `suffix` with the text just before or after the occurrence you mean; two or three words usually suffice. If the quote is still ambiguous, the refusal lists `candidates`, each with up to 120 characters before and after it as `prefix` and `suffix`. Either selects that candidate, and so does the end of its `prefix` or the start of its `suffix`. A thread's passage is found by its words: if it is deleted while the same words remain exactly once elsewhere, it is found at that copy. When the same words occur more than once, it is told apart by the text around it.

## Limits and write guarantees

Input limits are 256 KiB for review text, 64 KiB for quotes, 16 MiB for Markdown, and 32 MiB for packages in aggregate. HTTP also limits serialized requests before parsing JSON, so escaped characters use some of that allowance. Identifiers have size limits. Tether rejects oversized input explicitly.

Annotation changes and their receipts commit together in SQLite. Tether removes expired review observations and continuations. Tether writes no file for an agent: an agent edits and moves files with its own tools, and Tether follows. Check Folio state before retrying an uncertain Folio change; not every operation is safe to repeat blindly.

Body reads use no-follow descriptors and check the canonical path, and that the file and its folder do not change during the read. Tether keeps no file or folder identity between reads, so ordinary atomic replacement by an editor, and a folder deleted and recreated by a Git checkout, are both supported. A reader save rechecks the file’s contents and path immediately before replacement. It also syncs the temporary file and parent directory.

OS advisory locks coordinate cooperating Tether profiles even if they use different runtime directories. The locks release when the process exits. External editors don't participate, so an external write can still race with the final check and rename. Durability depends on the filesystem and hardware; a Markdown write and a SQLite change aren't one atomic transaction.

Agent results differ from browser snapshots. Smaller results use less context, but provider cache hits still need evidence from the specific harness.
