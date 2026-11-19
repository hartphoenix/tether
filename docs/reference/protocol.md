# CLI protocol details

[CLI workflow](cli.md) · [HTTP API](http-api.md)

Use this reference to read the CLI's paginated results, work out what succeeded after an error, or build a client on the CLI. Tether's MCP tools return the same results; the [HTTP API](http-api.md) describes those tools and the daemon's routes.

## Responses and diagnostics

`TETHER_RUNTIME_DIR` and `TETHER_CONFIG_DIR` can set exact private directories for an isolated run. CLI stdout is one protocol-v1 JSON object. Exit code `0` is success, `1` is an operational failure, and `2` is invalid usage.

Registration returns the paths it added. It leaves out the rest of the registry and routine terminal-integration details:

```json
{"protocol":1,"ok":true,"command":"recents.add","data":{"added":[{"path":"/absolute/path/to/document.md"}]}}
```

If registration succeeds but a terminal shortcut update fails, `data.warnings` describes the failure and includes diagnostics. Unsupported or unnecessary shortcut updates produce no warning. Use `folio list` to inspect the registry and `folio sync` for synchronization diagnostics.

An import can report overall command success even when some items fail. Its result still includes each item's success or failure and the overall import outcome.

Errors have a stable `error.code` and a readable message. When available, `error.details.diagnostic` includes the underlying filesystem or transport codes, syscall, path, and child exit status. HTTP status appears in `error.details.httpStatus`. Diagnostics redact known credential forms and indicate when output has been truncated to fit a limit.

For commands with several steps, `details.completed` lists the steps known to have finished. Every error's `details.outcome` is one of `not_applied`, `partially_applied`, `applied` and `outcome_unknown`, and `details.retrySafe` says whether repeating the identical command is harmless. A refusal or a failed read is `not_applied`; a change interrupted without an answer is `outcome_unknown`, safe to retry only with the same operation ID. An export that was written but failed directory synchronization reports `applied` and `durability: "unconfirmed"`. An error here doesn't mean the file is absent.

If a recorded daemon can't be reached, Tether reports a reachability error. It doesn't assume the daemon has stopped or start another process.

## Pagination and bounded reads

### Review results

Ordinary review commands return the following bounded data inside the protocol-v1 envelope. The CLI and daemon ship together; update both when adopting this contract. Host/Folio results and browser snapshots keep their existing shapes.

| Command | Data |
| --- | --- |
| `pending` | `bodyRevision`, `reviewState`, `acknowledgedBodyRevision` when `changed`, `threads`, `cursor`, `continuation` when more |
| `thread` | `bodyRevision`, `thread: {id, status, sequence, selection}`, `messages`, `continuation` when more |
| `threads` | `bodyRevision`, summaries in `threads`, `continuation` |
| Annotation mutations | `mutation: {operationId, appliedEventId, appliedSequence, replayed}` |
| `operation` | `operationId`, `outcome`, canonical `receipt` or null |
| `document save` | `path`, resulting `bodyRevision` |
| `help` | Command names/groups at top level, group syntax, or focused syntax; no repeated reporting guidance |

Warnings and additional outcome information are preserved. Other commands pass through unchanged, including `event`, document reads/context/diffs, host operations, launch results, diagnostics, and partial import outcomes. Stored receipts and browser snapshots remain unchanged; agent control responses use the canonical fields above.

`pending` lists each thread with an event, other than the agent's own, since its acknowledgement and since the agent's latest reply in that thread, ordered by that thread's first such event. A Go carries the same result, whole, on one page. An open thread is `{id, status: "open", sequence, selection, earlier?, messages}`: `messages` starts at the message before the first new one, so a reply can be read in context, and `earlier` counts the messages before that. A resolved or deleted thread is `{id, status, sequence}`. A message is `{id, actor, body}`, with `edited: true` when its text was edited; `thread` adds `seq`. Timestamps and stored events remain available through `event`.

Pending continuations bind actor/consumer and document state; restart the read if a continuation is rejected.

`reviewState` is `never_reviewed`, `current`, or `changed`, independently of whether threads are listed; `acknowledgedBodyRevision` accompanies `changed`. Review relevant body changes before acknowledging their revision. Thread reads can observe events newer than the pending snapshot; acknowledge only the pending cursor actually handled.

### Pages

`pending`, `thread`, and `threads` default to 50 items and 16 KiB of serialized result data. Use `--limit` for 1–200 items and `--max-bytes` for 2–64 KiB. The small CLI envelope adds to that size.

The `threads` command returns summaries; `thread` returns current messages. To read another page, pass the returned `--continuation` with the same document and actor/consumer or thread/filter settings. The `--before-sequence` bound includes only sequences below the value you specify. Continuations keep the annotation snapshot from the original read and reject a read if the Markdown has changed.

Review cursors (`r-…`) and continuation tokens (`p-…`) serve different purposes; both expire after 30 days. A page's review cursor never advances past a thread it did not show. Finish all pages before acknowledging the final reviewed cursor.

Pages hold whole items. A message longer than 4 KiB is cut, with `truncated: true` and an `offset`; an item still too large for the page alone is cut the same way. `event <file> <event-id> --offset <offset>` returns the stored event with its body from that offset, cut again with a new `offset` if it does not fit. A cut edited message names the edit as `event`.

### Diffs

`document diff <file> --from-revision <revision>` returns `status` and, when `changed`, `diff`: the lines that differ, each changed region with the nearest line of text on each side (and any blank lines between), in unified-diff form (`@@ -old,count +new,count @@`, then lines marked ` `, `-` or `+`). A diff over the budget keeps whole regions and adds `truncated: true`; a first region too large alone is cut at a line.

The diff leaves out lines a reader save only respelled. A save from the reader sends `baseline`, the text it would have saved with no edit; the lines that differ between the replaced body and that baseline are respellings, and the rest are the user's changes. Across several saves since `revision`, a line shows unless every change to it came from a respelling. A write that is not a reader save, including a `document save` or a change to the file outside Tether, shows as it is. When only respellings changed the body, `status` is `unchanged`.

Bodies and save records live in the process: at most 64 bodies or 32 MiB, with a 2 MiB limit per body. Restarting clears them; deleting a conversation clears its cached bodies. If a revision is unavailable, the result is `revision_unavailable` with a bounded outline instead of the full document. Context results describe anchors as located, ambiguous, or orphaned against the current rendered text. Use the returned `nextOffset` for another outline page.

When a quote repeats, pass `--prefix` or `--suffix` to `comment` with the text just before or after the occurrence you mean; two or three words usually suffice. If the quote is still ambiguous, the error lists candidates, each with up to 120 characters before and after it as `prefix` and `suffix`. Either selects that candidate, and so does the end of its `prefix` or the start of its `suffix`. Alternatively, use `quote-candidates <file> --quote <text>` to get bounded surrounding text and candidate IDs tied to a body revision, then pass your chosen `--candidate-id` and `--expected-body-revision` to `comment`, without calculating rendered offsets. You can use a unique quote directly. Tether always enforces a body precondition if you supply one.

## Limits and write guarantees

Input limits are 256 KiB for review text, 64 KiB for quotes, 16 MiB for Markdown, and 32 MiB for packages in aggregate. HTTP also limits serialized requests before parsing JSON, so escaped characters use some of that allowance. Identifiers have size limits, and revisions must use `sha256:<64 lowercase hex characters>`. Tether rejects oversized input explicitly.

Annotation changes and their operation receipts commit together in SQLite. Receipts last for the conversation's lifetime; Tether removes expired review observations and continuations. Body saves require `--expected-body-revision` and `--body-file` and do not use annotation operation IDs. If a save's outcome is uncertain, read the current body and revision before retrying. Check Folio state before retrying an uncertain mutation there, too; not every operation is safe to repeat blindly.

Body reads use no-follow descriptors and check the canonical path, and that the file and its folder do not change during the read. Tether keeps no file or folder identity between reads, so ordinary atomic replacement by an editor, and a folder deleted and recreated by a Git checkout, are both supported. A body save rechecks the file’s contents and path immediately before replacement. It also syncs the temporary file and parent directory.

OS advisory locks coordinate cooperating Tether profiles even if they use different runtime directories. The locks release when the process exits. External editors don't participate, so an external write can still race with the final check and rename. Durability depends on the filesystem and hardware; a Markdown write and a SQLite change aren't one atomic transaction.

Agent read results differ from browser snapshots. `pending` returns new messages grouped in `threads`, the `threads` command returns summaries, and `thread` returns messages in pages. Use `appliedEventId` and `appliedSequence`. Smaller results use less context, but provider cache hits still need evidence from the specific harness.
