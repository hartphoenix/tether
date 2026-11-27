# Architecture and code map

[Contributor setup](../../CONTRIBUTING.md)

Each OS user and Tether profile gets one local daemon. The CLI and the browser clients share its document and review services, and host adapters place views in Paseo, cmux or a browser.

| Area | Source | Responsibility |
| --- | --- | --- |
| Commands | [`src/cli/`](../../src/cli/) | Public entry point, argument contracts, setup, results, backup |
| Service | [`src/server/`](../../src/server/) | Daemon lifecycle, authenticated routes, persisted views |
| Agent tools | [`src/server/mcp.ts`](../../src/server/mcp.ts), [`src/shared/operations.ts`](../../src/shared/operations.ts) | Agent operations defined once and served as MCP tools, CLI commands and control routes |
| Operations | [`src/server/server.ts`](../../src/server/server.ts) | One implementation of each document operation (review events, saves, moves, Go presses, Folio actions), beneath the reader's routes and the control routes |
| Documents | [`src/documents/`](../../src/documents/) | Operations by document ID, body saves, moves, bounded reads, observing open files, packages |
| Review model | [`src/core/`](../../src/core/) | Annotation events, anchors, Markdown projection |
| Private state | [`src/storage/`](../../src/storage/) | SQLite conversations, receipts, acknowledgements, settings |
| Chat annotations | [`src/chat/`](../../src/chat/) | Daemon-owned storage for Paseo chat annotations |
| Folio | [`src/recents/`](../../src/recents/) | Membership, retention, freshness, host synchronization |
| Hosts | [`src/hosts/`](../../src/hosts/) | Capability reporting, placement, authenticated bridges |
| Reader | [`src/web/`](../../src/web/) | Milkdown editor, threads, Folio, themes, reconnection |
| Shared contracts | [`src/shared/`](../../src/shared/) | Types, validation, diagnostics, theme definitions |
| Updates | [`src/releases/`](../../src/releases/) | Signed update verification |
| Agent plugins | [`integrations/plugins/`](../../integrations/plugins/) | Claude Code and Codex plugin templates that `tether setup` renders |
| Paseo plugin | [`integrations/paseo/`](../../integrations/paseo/) | Folio and reader panels, chat annotations, themes; see its [README](../../integrations/paseo/README.md) |
| Packaging | [`scripts/`](../../scripts/) | Builds and checks; publisher implementation in `scripts/releases/` |
| Verification | [`tests/`](../../tests/) | Unit, integration, browser and failure-boundary tests |

## State and authorization

Markdown stays at the path the user chose. Tether's private SQLite store holds comments, acknowledgement cursors, Folio state and reader recovery data. Its schema has one home, [`src/storage/schema.ts`](../../src/storage/schema.ts). The service creates a store or opens one in the current format; it refuses an older store with the command that converts it, and carries no migration code. Each body version Tether reads or saves is stored with who wrote it, so an agent's `changes` survive a restart. Versions are kept from the oldest one something points at (the user's last read, each agent's acknowledgement, a review shown to an agent and not yet acknowledged), one per run of an author's versions ([`src/storage/body-revisions.ts`](../../src/storage/body-revisions.ts)). The reader's diff review is derived from the same store: the version the user last read in any reader, with the changes the user marked seen applied, compared with the file now, so a reader that reloads, or another reader, shows the same review. The document body and its conversation carry separate revisions. Opening or commenting on a document never changes its Markdown bytes; a save checks the expected body revision, then replaces the file atomically.

Each document has one identity, its ID, and one record that holds its location: the `documents` row, with the machine, the path and a locator generation. Reader views, Go registrations and review progress refer to the ID, and every operation reads the path from that record when it runs. Nothing about a file is remembered between operations: each read or save checks the file it opens within that call. So a file that an agent moved, and then reported with `tether moved`, keeps its views, Go buttons and conversation, and a folder replaced by a Git checkout opens as before.

Readers and the Folio are told of changes and never poll; while idle they make no request and the service runs no timer for them. While a reader shows a document, [`src/documents/observation.ts`](../../src/documents/observation.ts) watches the document's folder, never the file, which an editor's atomic save replaces. A folder event is only a hint: the document service compares the file's metadata with its last read and reads the file only when they differ. An event also renews the watch when its folder was deleted or replaced. The service also compares when a reader subscribes, which includes every return to a reader, since a hidden reader closes its connection; a change the watch misses, as on a network drive, appears then. A watch that can't start is shown in the reader with its reason and tried again on the next subscribe. Each reader and Folio view holds one WebSocket, `api/events` ([`src/server/reader-events.ts`](../../src/server/reader-events.ts)). A reader's carries document changes, Go status, appearance and update status; a Folio's carries its files, appearance and update status. A socket that drops reconnects and is sent current state. Each time a Folio connects, which includes returning to view, the service scans its files afresh, so a file moved while the Folio stayed on screen gets its mark when the user returns to it. The service checks for updates when a view connects, at most every six hours, and expires archived documents when the Folio or Recents are read. The local Go route ([`src/hosts/routes/local.ts`](../../src/hosts/routes/local.ts)) acts on turn changes, reader subscribes and cmux hook events, the last only when a hook file was written or replaced, and looks again on a timer only while a cmux Go is unsettled. The Paseo plugin long-polls `tether paseo wait`.

Every operation on a document runs in that document's queue, recorded moves and relinks included, and changes to one path run one at a time. A save names the body revision it was made from and the locator generation it was aimed at. A recorded move keeps the generation; pointing the record at a different file (a relink) changes it, so an edit made before then is refused rather than landing in the newly chosen file. Folio offers a lost document's relink candidates through the `candidates` Folio action (`src/recents/relink-candidates.ts`): Markdown files near the saved path, ranked by how much of the last body Tether read they share. Listing them changes nothing; the user's click relinks through the `locate` action.

The reader's routes, the control routes (the CLI) and the MCP tools are encodings of one set of document operations in the service; an operation has no second implementation. Saving a body is carried by the reader's routes alone. A reader view is a stored row: its ID, its document's ID and its presentation state. A view is kept until it is forgotten or its document is deleted; an idle or hidden view is never revoked. On macOS the view's URL is all a reader needs; the account check identifies the caller. Without an account check (Linux) a view also needs its cookie, set when a one-use launch ticket is redeemed, and control routes need the control token. Host capabilities stay in process memory. When a host can't place a view, the adapter returns an explicit result.

Run `bun run check:lifecycle` to check reader authorization, reconnection and draft recovery in Chromium and WebKit.

## Agent and host boundaries

An agent reaches Tether through ten verbs, spelled the same as tools and as commands: `review`, `thread`, `reply`, `comment`, `acknowledge`, `add`, `moved`, `leave` and, as commands only, `join` and `wait`. One table in [`src/shared/operations.ts`](../../src/shared/operations.ts) defines them, their words and what an agent is shown of a result; the CLI, the agent tools and the `/control/<verb>` routes are its encodings. Tether does the comparing and remembering, and the agent only reads and writes:

* **A Go carries what is new for that agent:** each new comment with its passage, and the lines that anyone else changed in the body. An agent can begin its turn without a call. When the turn ends, Tether records that the agent has seen what the Go carried.
* **A reply marks its own thread handled,** up to what Tether last showed that agent.
* **Tether identifies the calling conversation itself when it can** ([`src/server/caller.ts`](../../src/server/caller.ts)), and otherwise issues an ID the agent passes as `agent`. An agent gives its name once. An agent passes no revision, sequence number or operation ID.
* **Whose change a line is, is an inference.** A save from the reader is the user's. A change Tether finds only on disk is attributed to the agent whose turn was running, when exactly one was.
* **Tether writes no file for an agent.** `add` registers a file the agent wrote, and `moved` records a move it made. [Trust boundaries](trust-boundaries.md) gives the reason.

A refusal means that nothing was applied, and it names the command that fixes it. An error says more only when a change partly applied or its outcome is uncertain. An error shown to a person says what happened and offers the recovery when one is known. [`src/shared/errors.ts`](../../src/shared/errors.ts) holds those rules and the table of what each error means to the reader and Folio; only an unanswered request reads as a lost connection.

While Tether is in beta, a contract may change without a bridge for older clients, and an argument from an older contract is refused like any unknown one. An agent session started before the change is reloaded or replaced. Two setups must keep working: a source checkout, and Linux.

To register a document for the user, call `recordRecent()` or run `tether add`; the lower-level registry doesn't synchronize host views. Terminal-specific behavior lives in host adapters, which keeps document and review code independent of any host.

A Go press has one lifecycle, in [`src/server/host-turns.ts`](../../src/server/host-turns.ts), for every host. A press is never refused; it carries the agent's review, composed when pressed. Each delivery route declares in [`src/hosts/turn-route.ts`](../../src/hosts/turn-route.ts) whether it can look a Go up by its ID and whether it can carry the review. Adapters report facts: that a Go was claimed, sent or accepted, and whether the agent is running. The lifecycle draws the conclusions in one place: the agent's call on a document proves a sent Go arrived, an idle report ends an accepted Go and fails a sent one, and a sent Go that nothing settles fails after a long limit. Only the Paseo plugin can look a Go up; it settles a lost answer by checking the agent's timeline and resends only a Go proven absent.

## Documentation and package contents

`src/onboarding.ts` copies the [walkthrough](../getting-started.md) into the user's Tether documents folder as their own practice file, and the first view after an update copies the current release notes beside it. `src/cli/bundle.ts` is the one operation behind install, update, `tether setup`, `tether doctor`, uninstall and the reader's connection panel: it compares each part of the bundle with the system and, by mode, repairs it; `harness-plugins.json` in the profile's configuration directory is its receipt. The panel (`src/server/agent-hosts.ts`, `src/web/agent-hosts.ts`) shows doctor's per-host state and runs setup limited to one host Tether was never installed into. Image and document links in both must work from that folder. `scripts/build-release.ts` selects the docs that ship: the walkthrough, the current release notes, the data conversion guide, the Paseo guide (without its navigation line) and both agent skills. Contributor docs and private work records stay out of installed packages. License notices ship with the code and assets they cover.
