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
- `GET /control/status` returns the same fields plus `origin`, `pid`, `sessions`, the release `version`, `accountCheck` and, after a port collision, `listenerCollision`.
- `/mcp` returns the release version in `serverInfo.version` from `initialize` and `server/discover`.

The CLI won't send requests to a daemon that reports a different `protocol`; it reports the daemon as unreachable.

## Access checks

A local profile checks every request:

1. **`Host` header.** It must equal the daemon's listener address.
2. **`Origin`.** A state-changing request (any method other than `GET` or `HEAD`) whose `Origin` is not the daemon's own origin is refused with `403 origin_mismatch`. Requests without `Origin`, such as the CLI's and the harnesses', pass.
3. **Account.** On macOS, the daemon refuses any connection whose socket belongs to another account, or whose owner it cannot determine.
4. **Control token, `/control/*` and `/mcp`.** The local listener accepts these routes without a token and ignores `Authorization` when its account check reports `checked` (macOS), even if the profile also runs a shared gateway. When the check reports `not_applicable`, it requires `Authorization: Bearer TOKEN`, where `TOKEN` is the content of the private `control.token` file in the profile's runtime directory. The CLI sends a readable token and otherwise omits the header.

No response carries CORS headers, so a web page from another origin can't read any result. Shared profiles authenticate their remote callers as described in [shared profiles](../guide/shared-profile.md).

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

`instructions` tells agents how to page, retry, quote and acknowledge. Each tool has a one-line description and a `readOnlyHint` annotation:

| Tool | Read-only | Does | `/control/*` route |
| --- | --- | --- | --- |
| `review_start` | yes | Returns the document, pending events with their `cursor` and `reviewState`, and the first threads | `/control/review/pending`, then `/control/review/thread` per thread |
| `thread` | yes | Returns one thread's status, sequence, selection and messages | `/control/review/thread` |
| `reply` | no | Replies in a thread, resolving it when `resolve` is true | `/control/review/reply` |
| `set_status` | no | Resolves or reopens a thread | `/control/review/resolve`, `/control/review/reopen` |
| `comment` | no | Starts a thread on a quoted passage; `prefix` and `suffix` choose among repeats | `/control/review/comment` |
| `read` | yes | Reads the body, outline, a thread's context, a diff or one event | `/control/document/read`, `/control/document/outline`, `/control/document/context`, `/control/document/diff`, `/control/review/event` |
| `acknowledge` | no | Records that pending events up to a cursor were handled | `/control/review/acknowledge` |
| `folio_add` | no | Adds Markdown files to Folio | `/control/folio/add` |

No tool sends a turn: only the human can press Go.

**Arguments.** `doc` is a Markdown path or `id:UUID`. `review_start`, `reply`, `set_status`, `comment` and `acknowledge` take `actor`, the agent's role name, and `agent_id`, as the CLI's `--actor` and `--agent-id`. `reply`, `set_status` and `comment` take an optional `operation_id`; when it is absent, the daemon generates one and returns it in the receipt. A caller that may need to retry should supply its own, since a lost response also loses the generated ID. `acknowledge` generates its own operation ID. `folio_add` returns no receipt and is safe to repeat.

**Identity.** When the request URL carries a nonempty `callerAgentId` query parameter, the daemon signs the caller's work as `paseo:CALLER_AGENT_ID`. The Claude Code plugin sets it from `PASEO_AGENT_ID`. Otherwise the first signed call issues an ID, returned as `agent: {id, name, issued: true}`, which the agent passes as `agent_id` from then on.

**Results.** Each result is `structuredContent` plus a `text` item holding the same JSON. A failure sets `isError: true` and returns `{error: {code, message, details}}`, with the same `details.outcome` and `details.retrySafe` as a `/control/*` error, described below.

**Paging.** Results hold whole items up to a byte budget. An item too large for the budget alone arrives cut, with `truncated: true` and an `offset`. A result's `next` lists further reads, each a complete call `{tool, arguments}`. Continuation tokens use the same `p-` format and bindings as the CLI's.

## `/control/*`

Protocol version 1. Requests are `POST` with a JSON body, except `GET /control/status` and `GET /control/turn/events`. A successful response is the result data as JSON. The CLI wraps that data in its protocol-v1 envelope, described in [protocol details](protocol.md#responses-and-diagnostics). An error response has an HTTP error status and `{error: {code, message, details}}`. Every error's `details` carries `outcome`, whether the change applied (`applied`, `not_applied`, `partially_applied` or `outcome_unknown`), and `retrySafe`, whether repeating the identical request is harmless. A failed read is always `not_applied`. A change whose outcome is unknown is safe to retry only with its operation ID. The reader's `/s/<view>/api/*` errors carry the same fields.

Request bodies name the document with `path` or `documentId`, and the caller with `actor` and `agentId`. Each agent-facing route takes the fields of the CLI command it serves, in camel case: `--expected-thread-sequence` becomes `expectedThreadSequence`, and a `--body-file` becomes `body`. The routes the MCP tools use are listed in the tool table above. The other route groups:

| Routes | Serve |
| --- | --- |
| `/control/review/threads`, `operation`, `quote-candidates`, `edit`, `delete`, `reanchor`, `visual` | The matching CLI review commands |
| `/control/document/save`, `create`, `move`, `history` | Body saves, creation, moves and shared history |
| `/control/turn/*` | Go registration, assignment, takeover, waits and sends |
| `/control/folio/*`, `/control/recents/*` | Folio entries and launch URLs |
| `/control/hosts/*`, `/control/launch` | Terminal-host integration and reader views |
| `/control/recovery/views` | Reader view lookup after a restart |
| `/control/shared/*`, `/control/chat`, `/control/updates/check`, `/control/session/revoke` | Shared-profile settings, Paseo chat storage, updates and reader sessions |
| `/control/stop`, `/control/cancel`, `/control/activate`, `/control/delivery/redeem` | Daemon lifecycle and terminal-host delivery internals |

`POST /control/recovery/views` accepts `{keys: [{id, kind}]}` with at most 100 entries, where `kind` is `document` or `folio`. It returns `{views: [{id, kind, url}]}` for known IDs without loading readers, issuing authority or navigating. Omitting `keys` returns the compatibility inventory, capped at 10,000 views.

## Reader routes

Each reader view has a URL `/s/VIEW_ID/`, and its API lives under `/s/VIEW_ID/api/`. On a local listener whose account check is `checked`, `/control/launch` returns this URL directly; no ticket or reader cookie is required, including when the profile also runs a shared gateway. View IDs retain their document, host target and presentation state across daemon restarts and idle eviction.

Protocol 1 keeps numeric `expiresAt`: `9007199254740991` (`Number.MAX_SAFE_INTEGER`) means the view never expires. Folio launches use the same convention under `/r/VIEW_ID/`. `revocable: true` reports support for explicit session revocation. Clients must preserve a view launched with `resumeId` when placement fails or goes unused.

Unchecked listeners still require a one-use ticket and a scoped cookie. The shared gateway keeps its separate authentication. On checked listeners, legacy `/launch?ticket=` URLs work for one release and log a deprecation notice. Every request is limited to the view's document. The routes below are stable; other reader routes serve only the reader and may change in any release.

### Body history

`GET api/revisions?from=BODY_REVISION` returns `{base, revisions}`. `base` contains `bodyRevision` and `body`. Each later revision contains `bodyRevision`, `parentRevision`, `authorId`, `savedAt` (Unix milliseconds), `body` and `open`. Revisions run oldest first through the current disk body. An unavailable base returns `{base: null, revisions: []}`, and the reader shows the change without attribution.

The private database keeps body history across restarts and document moves. Signed saves record the caller's stable role ID, including after takeover; reader saves record the human. A direct disk change is attributed to the only active Go turn on that document. This is an inference from turn activity, not proof of which process wrote the file. Overlapping turns, writes outside a turn and changes first seen after a restart get no author.

Disk changes seen within one turn coalesce into one open revision, which turn completion closes with the final body. A body already returned to a reader stays available as a base, so a turn can hold more than one retained checkpoint. Explicit saves are separate revisions. The daemon reads disk bodies on reads and turn transitions; it doesn't keep every intermediate write.

`POST api/reviewed` with `{bodyRevision}` marks a completed reader review. The daemon then keeps that version, its 50 predecessors and every later revision. `GET api/identities?ids=…` resolves revision authors to current names, icons and colors. `identityRevision` in change responses tells the reader to refresh cached identities after a rename. These routes also work through authenticated shared readers.

### Attention

`POST api/seen` with `{bodyRevision, threadSequence, focused: true, visible: true}` records what the reader has seen. The reader sends it only while the document has focus and is visible; other values return `saved: false`. The daemon validates the revision and sequence and advances each value only forward. The marker is private, keyed by document ID, and survives moves and restarts. It grants no access and doesn't change agent acknowledgements. Folio publishes it as `seen`, with the resulting `unread` flag.

A thread is `unreceived` when the human wrote its root comment, nobody has replied, it isn't deleted, and no agent acknowledgement covers the root's sequence. A deleted reply doesn't make a thread unreceived again. `api/changes` reports `acknowledgementRevision` separately from body and conversation revisions, so the reader refreshes these flags after an acknowledgement; the file's ETag includes it too.

### Go

- `POST api/turn` with `{agentId, operationId}` presses an agent's Go button. It returns `{signalId, agentId, state, reason?}`, plus `cursor` and `sequence` for watcher delivery. Repeating an operation ID returns the original signal; using it for a different agent is refused.
- `POST api/turn-cancel` cancels a queued press before the host claims it.
- `GET api/turns` returns each agent's state, busy-agent behavior, reason, signal ID and acceptance time. `GET api/turn-events` streams the same snapshots.
- `GET api/turn-prompt` returns `{prompt, host}`: an assignment prompt for an empty Go slot, or with `?agentId=ROLE_ID` a takeover prompt for that role. `?add=1` returns a prompt that adds another agent. `host` is `paseo`, `cmux`, `browser` or `unknown`. Each prompt is one sentence and a command with a handoff reference that expires after seven days.
- In a local Paseo reader, `GET api/agent-chat?roleId=…` reports `{available}`, and `POST api/agent-chat` with `{roleId}` asks the Paseo plugin to open that role's agent chat.

### Annotations

`POST api/annotations` also accepts `type: reanchor`, with `threadId`, `anchor`, `expectedBodyRevision`, `expectedThreadSequence` and `operationId`. It keeps the original comment and derives the current anchor from later events. Creating or replacing a visual anchor also requires `evidenceData` (a base64 PNG) and `currentVisualRevision`. A stale body, thread sequence or image revision refuses the change; operation receipts make retries safe.

## Compatibility

- Protocol version 1 changes only by addition: new routes, new optional request fields and new response fields. Clients ignore response fields they don't know.
- Removing a route or field, or changing its meaning, increases `protocol`.
- A deprecated route keeps working for at least one release and logs a deprecation notice that names its replacement.
- MCP tools follow the same rules within a protocol version. A new tool or optional argument can arrive in any release.
- Reader routes not listed above belong to the reader and carry no compatibility promise.
