# Tether HTTP API

[Documentation](../README.md) · [CLI reference](cli.md) · [Protocol details](protocol.md)

The Tether daemon serves HTTP on `127.0.0.1`, at the port it saved on first start. Agents, the CLI and the reader are all clients of this API, through three surfaces:

| Surface | Client | Contract |
| --- | --- | --- |
| `POST /mcp` | Agent harnesses such as Claude Code and Codex | MCP tools, described below |
| `/control/*` | The `tether` CLI and scripts | Protocol version 1 |
| `/s/VIEW_ID/api/*` | The reader web app | The routes listed under [Reader routes](#reader-routes) |

`tether doctor` reports the daemon's `origin` in its `daemon` field.

## Version

The daemon reports its versions in response bodies; there is no version header.

- `GET /health` returns `{service, protocol, instanceId}` and needs no authorization. `protocol` is the `/control/*` protocol version, currently `1`.
- `GET /control/status` returns the same fields plus `origin`, `pid`, the release `version`, `accountCheck` and, after a port collision, `listenerCollision`.
- `/mcp` returns the release version in `serverInfo.version` from `initialize` and `server/discover`.

The CLI won't send requests to a daemon that reports a different `protocol`; it reports the daemon as unreachable.

## Access checks

A local profile checks every request:

1. **`Host` header.** It must equal the daemon's listener address.
2. **`Origin`.** A state-changing request (any method other than `GET` or `HEAD`) whose `Origin` is not the daemon's own origin is refused with `403 origin_mismatch`. Requests without `Origin`, such as the CLI's and the harnesses', pass.
3. **Account.** On macOS, the daemon refuses any connection whose socket belongs to another account, or whose owner it cannot determine.
4. **Control token, `/control/*` and `/mcp` (Linux only).** When the account check reports `checked` (macOS), there is no control token: these routes need none and ignore `Authorization`. When it reports `not_applicable`, the daemon creates a private `control.token` file in the profile's runtime directory, marks its discovery record with `controlToken: true`, and requires `Authorization: Bearer TOKEN`. The CLI sends the token only to a daemon whose discovery record asks for it.

No response carries CORS headers, so a web page from another origin can't read any result.

## `/mcp`

`POST /mcp` is a stateless Streamable HTTP endpoint. It keeps no MCP session and answers with JSON only, never a stream. `GET` returns 405; `DELETE` returns 200.

| Method | Result |
| --- | --- |
| `initialize` | `protocolVersion` (the client's, from 2025-03-26 through 2025-11-25), `serverInfo`, `capabilities.tools` and `instructions` |
| `server/discover` | Protocol `2026-07-28`, `serverInfo`, `capabilities`, `instructions` and `tools` |
| `tools/list` | The eight tools below |
| `tools/call` | A tool result |
| `ping` | `{}` |
| Any notification | 202 with no body |

An `initialize` request:

```json
{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}
```

`instructions` says four things: what a Go is, to answer each note by its thread ID, to edit a document with the agent's own file tools, and that `quote` is rendered text. Each tool has a short description and a `readOnlyHint` annotation. The tools are the [agent commands](cli.md#agent-commands) other than `join` and `wait`, with the same words:

| Tool | Read-only | Does |
| --- | --- | --- |
| `review` | yes | Returns `changes` others made to the body and each thread with new messages; `all` adds the rest |
| `thread` | yes | Returns one thread with every message whole, and `image` for a visual note |
| `reply` | no | Replies in a thread; `resolve` or `reopen` sets its status, with or without `body` |
| `note` | no | Starts a thread on a quoted passage; `prefix` and `suffix` choose among repeats |
| `acknowledge` | no | Records that the agent handled the last review shown to it, and the threads it read whole |
| `add` | no | Adds documents to the Folio, restoring an archived one, and gives the caller its Go button on each |
| `moved` | no | Records that the agent moved a document's file to `to`, when that file holds the same text |
| `leave` | no | Removes the caller's Go button from a document |

No tool sends a turn: only the human can press Go.

**Arguments.** Each argument is one word, the same string as the CLI's flag: `doc`, `thread`, `body`, `quote`, `prefix`, `suffix`, `resolve`, `reopen`, `all`, `continuation`, `name`, `agent` and `to`. `doc` is a Markdown path or `id:UUID`; `add` also takes a list. `agent` is optional everywhere. An unknown argument, or a tool that doesn't exist, is refused with what the tool takes.

**Identity.** The service identifies the calling conversation itself, as the ID the CLI would sign with for the same conversation, in this order:

1. A nonempty `callerAgentId` query parameter, or `Tether-Paseo-Agent-Id` header, signs as `paseo:ID`. The Claude Code plugin sets the parameter, and the Codex plugin the header, from `PASEO_AGENT_ID`, so both are empty outside Paseo.
2. A `threadId` in the call's `params._meta`, which Codex sends with every call, signs as `codex:THREAD_ID`.
3. On macOS, the process that owns the connection, found by the account check: when Claude Code keeps a session record for it at `~/.claude/sessions/PID.json`, its `sessionId` signs as `claude:SESSION_ID`. The record is read on every call, so `/clear` starts a new identity. Tether looks in its own `~/.claude`, so a Claude Code session that keeps its records elsewhere (`CLAUDE_CONFIG_DIR`) is issued an ID instead.

An `agent` the agent passes wins over all three, so a Claude subagent that shares its parent's connection can keep the ID Tether issued it. When none applies, the call issues an ID, returned as `agent` with a sentence asking the agent to pass it from then on. Each of these is a label, never a permission; see [trust boundaries](../contributing/trust-boundaries.md).

**Results.** Each result is one `text` item. A read returns its data as JSON. A change returns its news: one sentence, JSON when it carries data (`news`, and `messages` a reply's author hadn't seen), or `ok` when there is none. There is no `structuredContent`: clients that show both would show every result twice. A failure sets `isError: true` and returns `{error: {code, message}}`, as the [CLI](cli.md#agent-commands) prints it: a refusal names its fix and applied nothing, and `details` appears only with news, such as quote `candidates`, or `outcome` when a change partly applied or may have.

**Paging.** Results hold whole items up to a byte budget. A message in a review longer than 4 KiB arrives cut, with `truncated: true`; `thread` returns it whole. A `continuation` appears only when items did not fit; pass it back to the same tool.

## `/control/*`

Protocol version 1. Requests are `POST` with a JSON body, except `GET /control/status` and `GET /control/turn/events`.

**Agent commands.** Each is `POST /control/<command>`, from `/control/review` to `/control/wait`, and its body is the tool's arguments as JSON, the same words. A successful response is the whole result: a read's data, or a change's news (`news`, `messages`, `review`) with its details, such as the new thread of a note or each document's Go registration from `add`. The CLI and the agent tools both use these routes, and show the agent only the news. A refusal has a 4xx status and `{error: {code, message, details?}}`, with no outcome or retry advice. Three fields are not tool arguments: `limit` and `maxBytes` on `review` and `thread`, and `beforeSequence` on `thread`, page by count and size, for tests; `hostId` on `add` and `join` names the host that delivers Go to the caller's session, which the CLI finds and the tools look up. `wait` holds at most 25 seconds; the CLI repeats it.

**Other routes.** A successful response is the result data as JSON. The CLI wraps that data in its protocol-v1 envelope, described in [protocol details](protocol.md#responses-and-diagnostics). An error response has an HTTP error status and `{error: {code, message, details}}`. Every error's `details` carries `outcome`, whether the change applied (`applied`, `not_applied`, `partially_applied` or `outcome_unknown`), and `retrySafe`, whether repeating the identical request is harmless. A failed read is always `not_applied`. The reader's `/s/<view>/api/*` errors carry the same fields.

| Routes | Serve |
| --- | --- |
| `/control/turn/status`, `send`, `cancel`, `received`, `adapter`, `events` | Go status, the human's presses and cancels, a pulled turn's receipt, and host adapters |
| `/control/folio/*`, `/control/recents/*` | Folio entries and launch URLs; `folio/candidates` lists a lost document's relink candidates and changes nothing, `folio/locate` relinks to `target` |
| `/control/hosts/*`, `/control/launch` | Terminal-host integration and reader views |
| `/control/recovery/views` | Reader view lookup after a restart |
| `/control/chat`, `/control/updates/check`, `/control/session/revoke` | Paseo chat storage, updates and forgetting a reader view |
| `/control/stop`, `/control/cancel`, `/control/activate`, `/control/delivery/redeem` | Daemon lifecycle and terminal-host delivery internals |

`POST /control/folio/candidates` takes `documentId` or `path` and returns `{documentId, path, candidates: [{path, match, sameName}]}`, at most five, best first. `match` runs from 0 to 1 and is 1 only for text identical to the body Tether last read; it is null when Tether never read the body, and then only files with the same name are offered.

`POST /control/recovery/views` accepts `{keys: [{id, kind}]}` with at most 100 entries, where `kind` is `document` or `folio`. It returns `{views: [{id, kind, url}]}` for known IDs without loading readers, issuing authority or navigating. Omitting `keys` returns the compatibility inventory, capped at 10,000 views.

## Reader routes

Each reader view has a URL `/s/VIEW_ID/`, and its API lives under `/s/VIEW_ID/api/`. A view stores its document's ID, host target and presentation state; every request reads the document's path from its record, so a view keeps working across restarts and after a recorded move. Folio views live under `/r/VIEW_ID/`.

On macOS (account check `checked`), `/control/launch` and `/control/recents/launch` return `{url, viewId}`, where `url` is the view itself; no ticket, cookie or expiry exists, and `/launch` is not served. On Linux (`not_applicable`) they return `{url, ticket, expiresAt}`: a one-use ticket at `/launch` or `/recents/launch`, valid for 30 seconds, whose redirect sets the view's cookie, which every later request needs. Clients must preserve a view launched with `resumeId` when placement fails or goes unused.

Every request is limited to the view's document. The routes below are stable; other reader routes serve only the reader and may change in any release.

### Saves

`PUT api/file` with `{content, expectedBodyRevision, expectedLocationVersion, baseline?}` saves the body. `expectedLocationVersion` is the `locationVersion` the reader's text came from. A recorded move keeps it; pointing the document at a different file changes it, and a save naming an older one is refused with `409 stale_location`, `outcome: not_applied`. An image upload (`POST api/image`) names the same value in its `x-tether-location-version` header, and so does a recovery draft (`POST api/draft`), so a draft made before a relink reopens held for review instead of saving into the new file.

### Events

`GET api/events` is a WebSocket that tells the reader what changed, so it polls for nothing it carries; an idle reader makes no request. The upgrade must carry the daemon's origin, as a WebSocket is not covered by CORS; asked without an upgrade, the route answers `426`. Each message is JSON with a `type`, and each type is sent when it differs from what that socket was last sent:

- `document`: `path`, `bodyRevision`, `ledgerRevision`, `acknowledgementRevision` and `identityRevision`, as the service last observed them, and `unwatched` when the service couldn't watch the file's folder: the reason, in the reader's words. Until a later subscribe starts the watch, changes made outside Tether reach the reader only when it subscribes again. A file it can't read is sent instead as `error`, with the HTTP error's `status` and `error`; the next `document` replaces it.
- `turns`: the snapshot `GET api/turns` returns.
- `preferences`: the reader's appearance.
- `updates`: the update status (`managed`, `available`, `installing`, `failed`, `checkError`, `releaseNotesPending` and the rest), sent when the socket opens and when it changes. When a reader or Folio connects, the service checks for an update, at most every six hours.

Nothing is replayed. A socket that closes reconnects, and the service compares the file with its last read before sending current state. A hidden reader closes its socket, so returning to it compares the file again. A view that no longer exists is sent `error` with `401 session_expired`.

A Folio's `api/events` (under `/r/VIEW_ID/` or a reader's `/s/VIEW_ID/folio/`) works the same way and carries `folio`, `preferences` and `updates`. `folio` holds `snapshot`, the body `GET api/snapshot` returns without `options` and `preferences`. Each time a Folio connects, the service scans its files afresh, so a Folio that opens or returns to view shows a file moved meanwhile; while it stays open, the service sends each change Tether makes. Reading the Folio or Recents expires archived documents past their retention.

`POST api/updates/install`, `api/updates/dismiss` and `api/updates/check` act on updates and send the new status to every open view; `check` also returns it. After a start converted an older store, the status's `setupNotice` holds the notice for a setup step that failed: `summary`, `backup` and `prompt`. `POST api/updates/setup-notice/dismiss` dismisses it for good and sends the new status.

### Body history

`GET api/revisions?from=BODY_REVISION` returns `{base, revisions}`. `base` contains `bodyRevision` and `body`. Each later revision contains `bodyRevision`, `parentRevision`, `authorId`, `savedAt` (Unix milliseconds), `body` and `open`. Revisions run oldest first through the current disk body. An unavailable base returns `{base: null, revisions: []}`, and the reader shows the change without attribution.

The private database keeps body history across restarts and document moves. Reader saves record the human. A direct disk change is attributed to the only active Go turn on that document. This is an inference from turn activity, not proof of which process wrote the file. Overlapping turns, writes outside a turn and changes first seen after a restart get no author.

Disk changes seen within one turn coalesce into one open revision, which turn completion closes with the final body. A body already returned to a reader or an agent becomes its own version, so a turn can hold more than one checkpoint. Reader saves are separate revisions. The daemon reads disk bodies on reads, on turn transitions and when it sees a change to a file an open reader shows; it doesn't keep every intermediate write.

Which body versions the daemon keeps follows the retention rule in [the protocol reference](protocol.md#changes). `GET api/identities?ids=…` resolves revision authors to current names, icons and colors. `identityRevision` in the reader's events tells it to refresh cached identities after a rename.

### The reader's review

The reader reviews what changed since the user last read the document, in any reader. `POST api/reviewed` with `{bodyRevision}` records that version as read: the reader sends it when a review finishes, and whenever it shows a version with nothing to review: on opening a document, or after a change the review draws nothing for, such as one to the frontmatter only. A save from the reader is read too: when the version it replaced was the last read, the saved version becomes the last read, so the user's own edits never show as changes. `GET api/review` returns `{lastRead, marks}`: `lastRead` is `{bodyRevision, body}` or null, and `marks` are the changes marked seen, as editor steps over `lastRead`, in order. `PUT api/review` with `{bodyRevision, marks}` stores them; when `bodyRevision` is no longer the last read it is refused with `409 review_moved`. Recording a new last read clears the marks. Each version a view is given by `GET api/bootstrap` or `GET api/file` is kept until the last read reaches it, even after a later one, so a reader that records it as read finds it stored. Being given a version doesn't count as reading it. `GET api/bootstrap` includes the record as `review`. An open reader isn't told when another reader marks a change seen or finishes the review; it shows the stored state when it next loads.

### View state

`POST api/position` with `{scroll, zoom?, tableLayouts?, drawer?}` stores a view's presentation, and `GET api/bootstrap` returns it as `scroll`, `zoom`, `tableLayouts` and `drawer`. `drawer` is the thread drawer: `{open, scroll, thread}`, where `thread` is the selected thread's ID or null. A reader restores the drawer, then the scroll, after it has drawn its review.

### Attention

`POST api/seen` with `{bodyRevision, threadSequence, focused: true, visible: true}` records what the reader has seen. The reader sends it only while the document has focus and is visible; other values return `saved: false`. The daemon validates the revision and sequence and advances each value only forward. The marker is private, keyed by document ID, and survives moves and restarts. It grants no access and doesn't change agent acknowledgements. Folio publishes it as `seen`, with the resulting `unread` flag.

A thread is `unreceived` when the human wrote its root note, nobody has replied, it isn't deleted, and no agent acknowledgement covers the root's sequence. A deleted reply doesn't make a thread unreceived again. The reader's events report `acknowledgementRevision` separately from body and conversation revisions, so the reader refreshes these flags after an acknowledgement; the file's ETag includes it too.

### Go

- `POST api/turn` with `{agentId, operationId, request?}` presses an agent's Go button, in any state. `request` is the human's note on the whole document for this turn, up to a note's 256 KB; blank text counts as none. The press also carries, first, any note from the agent's earlier Gos that failed before arriving or that this press replaces. It returns `{signalId, agentId, state, reason?}`. The reader names each press with its own operation ID; repeating one returns the original signal, and using it for a different agent is refused.
- `POST api/turn-cancel` cancels a press before a host takes it.
- `GET api/turns` returns each agent's `state` (`ready`, `busy`, `underway`, `failed` or `unavailable`, as in the [CLI reference](cli.md#turn-signals)), `reason`, `wait`, `cancellable` and the latest signal ID. The reader's events carry the same snapshots.
- `GET api/turn-prompt` returns `{prompt, host}`: an assignment prompt for an empty Go slot, or with `?agentId=ROLE_ID` a takeover prompt for that role. `?add=1` returns a prompt that adds another agent. `host` is `paseo`, `cmux`, `browser` or `unknown`. Each prompt is one sentence and a command with a handoff reference that expires after seven days.
- In a local Paseo reader, `GET api/agent-chat?roleId=…` reports `{available}`, and `POST api/agent-chat` with `{roleId}` asks the Paseo plugin to open that role's agent chat.

### Agent hosts

- `GET api/agent-hosts` returns `{hosts, reload}`: doctor's `bundle.hosts` (see the [CLI reference](cli.md#setup-and-doctor)) and the line that says a session already open needs a new one. The service reuses its comparison for 30 seconds; `?fresh` compares again.
- `POST api/agent-hosts` with `{host: "claude" | "codex"}` runs `tether setup` for that host alone and returns `{hosts, failed}`. It is refused unless the host's state is `available`, so it never turns back on a plugin or rule the user turned off. It needs the daemon's origin, as every state-changing route does.

### Annotations

`POST api/annotations` also accepts `type: reanchor`, with `threadId`, `anchor`, `expectedBodyRevision`, `expectedThreadSequence` and `operationId`. It keeps the original note and derives the current anchor from later events. Creating or replacing a visual anchor also requires `evidenceData` (a base64 PNG) and `currentVisualRevision`. A stale body, thread sequence or image revision refuses the change; operation receipts make retries safe.

## Compatibility

- `protocol` versions the response envelope, its shape, not individual routes. Clients ignore response fields they don't know.
- While Tether is in beta, a route or field may change or be removed without a deprecation period or a bridge for older clients. The CLI, the agent tools and the Paseo plugin ship with the service and are updated together; an older Paseo plugin is told to reload.
- Reader routes not listed above belong to the reader and carry no compatibility promise.
