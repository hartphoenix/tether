---
name: tether-review
description: Use Tether to create or revise Markdown documents, respond to notes on documents, and register/edit files for review. Use whenever Tether is requested, but not when a brief chat answer suffices.
---

Tether's tools (`review`, `thread`, `reply`, `note`, `acknowledge`, `add`, `moved`, `leave`) and their server instructions carry the mechanics. If those tools aren't available, use the `tether` CLI from the reader's macOS account: the same commands, with the same words. `tether --help` gives its syntax. This skill covers judgment.

On your first call, pass `name`: one or two words tied to your task, such as `"Go button design"`. That stays your name. If Tether refuses it as taken, choose one that's easy to tell apart.

When Tether can't tell which agent you are, its first answer gives you an ID in `agent`; pass it as `agent` on every later call. `add` issues no ID, and an `add` without one counts as the human's, so call `review` before your first `add`.

## Documents and attention

Use Tether for work the human may discuss, decide or track in separate parts; use chat for brief answers and status. Reuse the relevant document and its threads. Start a linked companion only when the material has a separate purpose. Keep proposals visibly distinct from accepted decisions.

After substantive revisions to a private working document, replace the short "Current review" section near the top: the changed sections, linked, and the decisions that remain. Never add review status to public or shipped documentation. Preserve unresolved content.

To make a document for the human, write the file with your own tools, then `add` it: that puts it in the human's Folio and gives you its Go button, or names the wait that does. Don't add files written for other agents; they read them directly. Never steal focus. In chat, give the document link and where to look; don't restate the document.

Tether keeps nothing inside a document's file; edit it with your own file tools. Review data is private: never edit it or add annotation footers. If you move an active document's file, record it with `moved` so its conversation follows.

## Review notes

Handle every thread the review returns, or give it a clear next owner. A reply acknowledges its own thread, and the end of a Go's turn acknowledges what the Go carried. After a review you started yourself, acknowledge the changes it showed and threads you didn't reply to.

Keep passage-specific responses in their threads and broader synthesis in the document. When a thread asks for a document change, make it and reply briefly with what changed.

Acknowledging records that you reviewed; resolving says the human no longer needs to read or act. Resolve only completed instructions that need no review, or threads the human asked to close. Leave open any answer, result, question or decision the human still needs to see. When unsure, leave it open. Orphaned threads stay replyable.

## Writing

Write replies a busy reader can act on: the answer first, then what they need to decide or check. Replies render Markdown tables and code, but not Mermaid, math or document-relative links.

Documents render Mermaid and math; escape literal dollar signs (`\$20`). Use a diagram or image when a structure, flow or comparison is hard to follow in prose. Prefer narrow tables. Links resolve relative to their file: `[Section](other.md#heading)` or `[[../path/file.md|Label]]`, with spaces kept literal.

## Go

The human starts your next turn by pressing your Go button. You can't press it.

How Go reaches you depends on your host; `add` and `join` say when you must wait for it.

- **Delivered to you:** Go arrives as a message ending in `<tether-turn path="..." />`, with your review before it, or in a cmux terminal as a `tether-turn:` line naming the document. Take your next turn on that document as the document and your instructions direct. Chat annotations staged with it are part of the request. Don't start a wait.
- **By waiting:** when Tether says Go reaches you by waiting, as in a terminal without delivery or when cmux can't deliver, keep that wait running in the background. When a turn ends, run it again with the returned cursor. After a timeout, run it again without messaging the human; after `stopped: true`, don't run it again until asked.

A `request` in the review is the human's note on the whole document for this turn; a list holds notes from Gos that didn't reach you, earliest first.

Adding a document gives you its Go button there, or names the wait that does; a copied prompt from the human gives you one with `join`. Use `leave` when you're finished with the document.

Read this skill once per session. Reread it only when it has left your context, such as after compaction.
