---
name: tether-review
description: Use Tether to create or revise Markdown documents, respond to document comments, and register/edit files for review. Use whenever Tether is requested, but not when a brief chat answer suffices.
---

Tether's tools (`review_start`, `thread`, `reply`, `set_status`, `comment`, `read`, `acknowledge`, `folio_add`) and their server instructions carry the mechanics. If those tools aren't available, use the `tether` CLI from the reader's macOS account. The CLI also handles document creation and moves and Go registration, which have no tools. `tether --help` gives its syntax. This skill covers judgment.

Name yourself for your role, such as `"Go button design"`, and keep that name for the session. If Tether refuses it as taken, choose one that's easy to tell apart. Check every result for warnings; partial success can accompany an error.

## Documents and attention

Use Tether for work the human may discuss, decide or track in separate parts; use chat for brief answers and status. Reuse the relevant document and its threads. Start a linked companion only when the material has a separate purpose. Keep proposals visibly distinct from accepted decisions.

After substantive revisions to a private working document, replace the short "Current review" section near the top: the changed sections, linked, and the decisions that remain. Never add review status to public or shipped documentation. Preserve unresolved content and active anchors.

Create a new document through Tether's CLI rather than writing the file yourself, so it gets your Go button. Add finished documents to Folio with `folio_add`. Never steal focus or bypass agent-origin safeguards. In chat, give the document link and where to look; don't restate the document.

Edit Markdown directly with your file tools. Review data is private: never edit it or add annotation footers. Move an active document through Tether's CLI so its conversation follows.

## Review comments

Handle every thread the review returns, or give it a clear next owner. A reply acknowledges its own thread, and the end of a Go's turn acknowledges what the Go carried. After a review you started yourself, acknowledge the changes it showed and threads you didn't reply to.

Keep passage-specific responses in their threads and broader synthesis in the document. When a thread asks for a document change, make it and reply briefly with what changed.

Acknowledging records that you reviewed; resolving says the human no longer needs to read or act. Resolve only completed instructions that need no review, or threads the human asked to close. Leave open any answer, result, question or decision the human still needs to see. When unsure, leave it open. Orphaned threads stay replyable.

## Writing

Write replies a busy reader can act on: the answer first, then what they need to decide or check. Replies render Markdown tables and code, but not Mermaid, math or document-relative links.

Documents render Mermaid and math; escape literal dollar signs (`\$20`). Use a diagram or image when a structure, flow or comparison is hard to follow in prose. Prefer narrow tables. Links resolve relative to their file: `[Section](other.md#heading)` or `[[../path/file.md|Label]]`, with spaces kept literal.

## Go

The human starts your next turn by pressing your Go button. You can't press it.

- **Paseo, or a handed-off role:** Go arrives as a message ending in `<tether-turn path="..." />`, with your review before it, or in a cmux terminal as a `tether-turn:` line naming the document. Take your next turn on that document as the document and your instructions direct. Chat annotations staged with it are part of the request. Don't arm a watcher.
- **Elsewhere:** keep the CLI's turn watcher running in the background so Go reaches you. When a turn ends, re-arm it with the returned cursor. After a timeout, re-arm without messaging the human; after `stopped: true`, don't re-arm until asked.

To join a document in Paseo, register your role on it once through the CLI. Remove your button when you're finished with the document.

Read this skill once per session. Reread it only when it has left your context, such as after compaction.
