# Tether CLI reference

[Documentation](../README.md) · [Protocol details](protocol.md) · [HTTP API](http-api.md)

Use `tether` from an installed package, or `./tether` and `./mdreview` from a source checkout. Run commands under the same OS account as the reader. Agents with Tether's tools use them for the same [agent commands](#agent-commands), described in the [HTTP API](http-api.md#mcp); `join` and `wait` are CLI-only. To set up agents, see [agent setup](../guide/agent-setup.md).

Start with `tether --help` to find a command group, then use focused help such as `tether reply --help` for its exact flags. Replace the uppercase ID placeholders in these examples with the values Tether returns.

## Open a document

`tether open FILE --open-threads` opens the document with its threads drawer expanded. Without `--open-threads`, opening preserves the reader's usual drawer behavior. The flag also works with a document ID (`id:UUID`).

`tether recent 1`, `2` or `3` opens the first, second or third most recently opened document in the Folio's active list, skipping missing files.

## Agent commands

Ten commands make up what an agent does with Tether. Eight are also the agent tools, with the same names and the same words; `join` and `wait` are CLI-only. Each word is the same string as the tool argument and the flag: `--thread` is never needed, because `thread` is the second positional, and so on.

```sh
tether review <doc> [--all] [--continuation <c>]
tether thread <doc> <thread> [--continuation <c>]
tether reply <doc> <thread> [--body <text> | --body-file <f>] [--resolve | --reopen]
tether note <doc> --quote <text> (--body <text> | --body-file <f>) [--prefix <p>] [--suffix <s>]
tether acknowledge <doc>
tether add <doc>... [--name <n>]
tether moved <doc> <to>
tether leave <doc>
tether join <handoff>
tether wait <doc> [--after <c>] [--timeout <s>]
```

`<doc>` is a Markdown path or `id:UUID`, including the ID in a Go message. `--body-file` reads the text from a file, or from stdin for `-`. `review`, `reply`, `note` and `add` take `--name`, the agent's name (see [Agent identity](#agent-identity)). Every command takes `--agent`, only when Tether issued the agent an ID, and `--json`.

**What a command prints.** A read (`review`, `thread`, `wait`) prints its data as JSON. A change prints its news and nothing else: one sentence, or JSON when it carries data, such as the ID Tether issued the agent as `agent` or the messages a reply's author hadn't seen. A reply or note confirms itself, naming its thread: «Replied in thread ID and resolved it.», «Started thread ID.». Any other change with no news prints `ok`. `--json` prints the whole result instead, in the protocol envelope described in [protocol details](protocol.md#responses-and-diagnostics).

**Refusals.** A refusal means nothing was applied. It prints `{"error": {"code", "message"}}`, and its message names what fixes it: the arguments the command takes, `tether --help` for an unknown command, or the command to run. A removed command or tool is refused with the one that replaces it; a removed or unknown command's refusal, like any command's outside this section, also carries `details.outcome` and `details.retrySafe` (see [protocol details](protocol.md#responses-and-diagnostics)). An agent command's refusal carries `details` only when they help, such as the `candidates` for a quote that repeats. It says whether anything applied only when a change partly applied or its outcome is uncertain. Exit status is 2 for a usage refusal and 1 otherwise.

### review and thread

`review` is what's new on a document since the agent last acknowledged it: the lines others changed, as `changes`, and each thread with messages the agent hasn't been shown, in the order they began. `--all` adds the threads with nothing new. An open thread carries `id`, its passage as `quote`, and its new messages after the one they follow, each with `author` and `body`; `earlier` counts the older ones. `author` is the agent's name, or `you` for the human. A resolved or deleted thread is one line, `{id, status}`. A passage that can no longer be found is marked `orphaned: true`; a note on an image or diagram says which with `visual`. A message longer than 4 KiB arrives cut, with `truncated: true`; `thread` returns it whole.

```sh
tether review /path/to/doc.md
tether thread /path/to/doc.md THREAD_ID
```

A page holds whole threads. `continuation` appears only when threads didn't fit; `--continuation` with it returns the rest. `thread` returns one thread with every message whole, a page at a time when they don't fit, and `status: "resolved"` when it is. A note on an image or diagram carries `image`, the path of a PNG in Tether's private store with the noted region marked; open it with your image tool.

What `review` and `thread` return counts as shown to the agent: a reply acknowledges its thread that far, and so does `acknowledge`.

### reply, note and acknowledge

```sh
tether reply /path/to/doc.md THREAD_ID --body "Done: the limit is now 20 MB."
tether reply /path/to/doc.md THREAD_ID --body-file /tmp/reply.md --resolve
tether reply /path/to/doc.md THREAD_ID --reopen
tether note /path/to/doc.md --quote "the limit" --suffix " is 20 MB" --body "Why this number?"
tether acknowledge /path/to/doc.md
```

A reply acknowledges its thread as far as Tether had shown it to the agent. A message the agent hadn't seen comes back in the reply's result as `messages`, and stays new. `--resolve` resolves the thread after the reply, and `--reopen` reopens it before; either works without `--body`.

`note` starts a thread on a passage. `--quote` is the passage as it reads rendered, without Markdown syntax. When it repeats, add the words just before it with `--prefix` or just after it with `--suffix`. A quote that still repeats is refused with `candidates`, each with up to 120 characters before and after it as `prefix` and `suffix`; either selects that candidate, and so does the end of its `prefix` or the start of its `suffix`. `--json` gives the new thread's ID as `thread`.

When a Go's turn ends, Tether acknowledges what the Go carried. After a review the agent started itself, `acknowledge` records the changes it showed and the threads it didn't reply to: it acknowledges the last review Tether showed the agent, and the threads it read whole with `thread`. The [protocol reference](protocol.md#acknowledging) gives the rules.

**A repeat is applied once.** A reply repeated by the same agent, in the same thread, with the same text, within ten minutes, isn't applied again; neither is a note repeated on the same passage with the same text. The repeat succeeds and prints «Your earlier identical reply landed; this one wasn't applied.», or for a note «Your earlier identical note landed as thread ID; this one wasn't applied.». There are no operation IDs.

Acknowledgement records what the agent has reviewed. Resolution records whether the human still needs to read or act on a thread.

### add, moved and leave

```sh
tether add /path/to/doc.md /path/to/other.md --name "Go button review"
tether moved /path/to/old.md /path/to/new.md
tether leave /path/to/doc.md
```

`add` adds documents to the Folio without opening a view, and an archived document is restored. Tether writes no file for an agent: to make a document, write it with your own tools, then add it. When an agent session runs `add`, Tether gives that session its Go button on each document, alongside any other agents' buttons, and counts each as reviewed by the agent as of the add. The session keeps its existing role, including its name, icon, color and any takeover; a new role has no name until the agent gives one. The first time an agent Tether identifies adds a document after Tether's service starts, `add` says once, whether or not the agent got a Go button: «Tether keeps nothing inside the file; edit it with your own tools.» An add with no identity is treated as a human's: it gets no button and no ID, and says that sentence only when the document is new to the Folio. It also says why a document got no button, how Go reaches a session that has to wait for it, and when the Folio's shortcuts couldn't be updated. An agent with an ID Tether issued gets its button from its first [`wait`](#wait), not from `add`, so `add` names that command with its `--agent`. `--json` lists each document as `go`, with `registered`, `name` and `delivery`, a `message` saying why there is no button, or the `wait` that gives one. A human's add registers no button. `open` from an agent session registers the same way.

`moved` records a move the agent made with its own tools. Tether follows the file only when the file at `to` holds the same text Tether last read for the document; it never touches the disk. The document keeps its ID, conversation, open views and Go buttons, and a reader's save aimed before the move lands at the new path. A file with different text is refused, and the refusal says to `add` it as a new document.

`leave` removes the agent's own Go button from a document. It doesn't interrupt a turn already under way.

### join

A Go button's prompt, copied from the reader, ends with `tether join 'handoff:…'`. Run it from the agent session that should take the button: Paseo (`PASEO_AGENT_ID`), Claude Code (`CLAUDE_CODE_SESSION_ID`) or Codex (`CODEX_THREAD_ID`). A handoff either fills an empty slot, adds another agent, or takes over another session's role; `join` takes all three. Its result says what the session now holds and carries the agent's review as `review`. A takeover moves the role to this session on every document it is registered on, keeping its ID, name, icon, color, labels and attribution; the earlier session's memory doesn't come with it, its own work isn't stopped, and its later commands are refused. Running the same `join` again returns the same; a lost answer is asked again once. A handoff that another session used, that changed hands since, or that expired is refused; copy a fresh prompt.

### wait

A session that no host delivers Go to waits for it: `tether wait <doc>`, kept running in the background. When the human presses the agent's Go, it returns `{turn: {doc, cursor}, review}`; take the turn, then run it again with `--after` and the returned cursor, which ends that turn and waits for the next. A wait without that cursor returns the same unconfirmed turn again, to the same session only. `--timeout` stops waiting after that many seconds, returning `{turn: null, cursor}`. A deliberate `tether daemon stop` returns `{turn: null, stopped: true}`; don't run it again until asked. A process with no agent session is registered on its first wait, as itself. Its button stays while no wait runs, marked as not listening.

### Agent identity

Tether works out which agent conversation is calling. The CLI takes it from `PASEO_AGENT_ID` (as `paseo:ID`), then `CLAUDE_CODE_SESSION_ID` (as `claude:ID`), then `CODEX_THREAD_ID` (as `codex:ID`). Without any of these, the service issues an ID at the first `review`, `thread`, `reply`, `note`, `acknowledge` or `wait` and returns it as `agent`, with a sentence asking the agent to pass it as `--agent` on every later command; `add`, `moved` and `leave` issue none. An issued ID whose command failed is discarded, so a first `acknowledge`, which has no review yet to acknowledge, leaves none.

`--name` is the agent's name, one or two words tied to its task. It counts only on the agent's first call that carries it; later values are ignored without an error, and a long name is shown in full. Until then the agent appears as a placeholder such as `agent-3f9k`, its calls still apply, and each result asks it to name itself. The name then replaces the placeholder everywhere, earlier messages included. A name belongs to one agent at a time, ignoring case, until 24 hours after that agent's last call, or until its Paseo agent is archived. A name another agent holds is refused with `agent_name_taken`, and nothing is added to make it unique; choose another. The human can rename an agent in the reader by right-clicking its name; that name stays, and the agent's next result says so. `--name human` signs as the human reader.

Messages and Go buttons store the ID as the author, and the reader shows the ID's current name, icon and color. An agent's own messages never make a thread new in its review.

## Turn signals

The reader shows one **Go** button per agent on a document. Only the human presses Go: in the reader, or with `turn send` from the human's own terminal, which refuses an agent session.

```sh
tether turn status /path/to/doc.md
tether turn send /path/to/doc.md --agent ID
tether turn cancel /path/to/doc.md --agent ID --signal-id SIGNAL_ID
```

`status` lists each agent's button and `availableIcons`. A press is never refused: one made while the agent is busy, or while an earlier Go is underway, goes to the host, which handles a message sent during a turn as its user has set it. A repeated `turn send` is a second press. A press that no host has taken yet is replaced by a later one, which carries everything it would have. Such a press can be cancelled from its right-click menu (**Cancel queued turn**) or with `turn cancel` using the signal ID from `turn status`. Cancellation restores the button and leaves the agent session running.

### Delivery

How a press reaches the agent depends on its session's host:

- **Paseo:** the Tether Paseo plugin sends the Go message into the session, steering a running turn. The plugin must be connected.
- **cmux:** Claude Code sessions in cmux 0.65.2 or later. Tether sends the Go message as a cmux agent message (`agent.message.send`, the text as its JSON body). cmux delivers it through Claude Code's own hooks: an idle session wakes with it as a system reminder. Nothing is typed into the terminal, so the press can't land in a draft or in another tool's input. Before sending, Tether requires cmux's hook record for the session (`cmux hooks setup`), the recorded agent process still running with its recorded start time, and the hook reporting the agent idle. A press is held while the agent is busy or cmux shows a dialog.
  Codex sessions in cmux use the same delivery with a different route: Tether runs `codex queue --thread <session> --message <go>`, the message one argument to a process started without a shell, which adds it to the thread's server-side queue on Codex's shared app-server daemon. An idle thread starts a turn at once, and the composer and any draft are never touched. Tether queues only when the Codex process is a proven client of that daemon: one of its sockets is a connection the daemon accepted on its control socket. Codex runs embedded, without the daemon, when it gets any `-c` override, `--profile` or `--no-daemon`. cmux's launch wrapper adds `-c hooks.*` unless `cmux hooks codex install` has installed cmux's hooks. A line queued for a thread the daemon hasn't loaded would be stored until a later resume. For an embedded Codex, the cmux bridge instead types one line, `tether-turn: take your next turn on document id:DOCUMENT_ID signal SIGNAL_ID`, built from IDs only and carrying no notes, since a typed newline would submit and control characters would act. It uses `cmux paste --submit` only when cmux's `surface.input_state` shows an agent at an empty prompt (`state: "empty"`, `lifecycle: "idle"`, nothing blocking typing, no dialog). Unsent text in the prompt (`state: "draft"`) holds the press, and the Go button says so. A second press while it is held, a double-click in the reader, is the person's choice to send that text with the Go: the bridge then pastes the line after the text, a space between, and submits both as one message, still only at an idle prompt with no dialog. Any other state, including an unrecognized prompt, leaves the press for `tether wait`. A failed paste or a line left in the prompt is never resent; the press counts as sent.
- **Other terminals,** and cmux sessions without a mapped surface: presses wait for [`tether wait`](#wait). `add` and `join` tell such a session the command to keep running.

If any cmux check fails, the bridge can't be reached, or cmux or `codex queue` refuses the message (for example, an older cmux, agent messages turned off, or a Codex daemon without `thread/queue/add`), the press returns to `tether wait` and the Go button explains why. A refused message is never stored, so nothing arrives later. A message the system can't hand to cmux or `codex queue` at all (too large for a process argument, or holding a NUL character) fails the Go with that reason; it is never cut or replaced by the short line.

cmux and `codex queue` keep nothing Tether can look a Go up by. A Go sent through them, or whose answer was lost, is underway until the agent's first call on the document proves it arrived. It fails if cmux records the agent idle with no such call, or after two hours. The cmux bridge accepts only single-use, short-lived tickets that the daemon issues for each press; they never take text or a target from a caller. Delivery never falls back to Paseo for a non-Paseo session.

Session identity is self-asserted by the CLI from its environment. The service checks only that the identity and host kinds agree: a Paseo session needs a Paseo daemon ID, and other sessions a Tether-delivered host. A false claim can at most direct the fixed turn line to the agent cmux's own records and live state attribute to that session.

A press is accepted in every state.

| State | Meaning |
| --- | --- |
| `ready` | No Go is underway, and the host doesn't report the agent busy. |
| `busy` | The host reports the agent running a turn of its own. |
| `underway` | The latest Go is in flight: from the press until the host reports the turn finished. It doesn't mean the requested work is done. `reason` or `wait` says what holds it, when the host says; `cancellable` marks one no host has taken yet. |
| `failed` | The latest Go failed; `reason` says why. |
| `unavailable` | The host is disconnected or can't reach the agent; `reason` says why. |

The reader's Go routes (`api/turn`, `api/turns` and `api/turn-prompt`) are described in the [HTTP API](http-api.md#go).

Paseo's server plugin owns delivery, independently of the app and model. A Go button binds a document UUID, file machine, agent ID and Paseo daemon ID. The CLI finds the local Paseo daemon's ID in `TETHER_PASEO_HOST_ID` or `PASEO_HOME/server-id`; the agent tools find it from the connected plugin that lists the session.

Accepted presses and receipts persist in private SQLite. After sleep, daemon restart or plugin reload, the adapter reconnects and resumes never-dispatched signals. A claim is recorded before sending. When a send's answer is lost, the adapter settles it by checking, cheapest first: the agent's first call on the document, then the recipient's timeline after its saved pre-send position and Paseo's durable receipt, retried briefly. Found, the Go arrived. Proven absent (the whole range read), it is sent once more, byte for byte with the same message ID, which Paseo also deduplicates. Otherwise it fails, and pressing again is safe. A Go ends when the plugin reports the agent idle, or failed when Paseo reports the turn failed.

The Go message ends with `<tether-turn path="ABSOLUTE_PATH" document-id="UUID" signal-id="UUID" agent="NAME" />`. Before it, `<tether-review>` holds the agent's review as `review` returns it, whole, with every new note and its passage and no size limit set by Tether; `<` inside it is escaped as `\u003c`. Captured annotations come first. Paseo displays a Tether document chip and hides the review. Sends carry `messageId: signalId` and `activeTurnBehavior: "steer"`: Paseo's send setting lives in its app, which the plugin can read only from an open composer's internal props. Permission requests and archived/missing agents remain visible, and host events restore availability without model polling.

The startup connection uses the installed Paseo's own client modules because the current plugin context only provides its API inside callbacks: the public Node host client (every supported Paseo, 0.16.0 and later, has it). This seam is verified against Paseo 0.18.2 and 0.19.1. A failed connection writes one fixed line to the plugin output naming the failing stage. No credentials are sent in URLs, CLI output or plugin output.

Annotations are captured at press time, so later drafts stay for the next send. Batches use capture → dispatch → accepted. With Paseo 0.19 and later, a queued message's batch is accepted when Paseo accepts it into its queue, not when it is delivered. Acceptance removes only captured drafts, leaving newer annotations untouched. The open composer refreshes its private-store state. A send whose answer is lost keeps its batch: the composer checks four more times, with growing waits, for the message ID in the agent's timeline and Tether's durable receipt, and drops the batch once it finds the message. If it still can't tell, it says the notes aren't saved yet and checks again on your next click or focus in the chat. It never resends a batch itself, and it doesn't hold back your next send. The chat channel's `dispatch` operation refuses a second dispatch of a batch already dispatching: «Delivery uncertain. Tether keeps checking whether the message arrived and won't resend until it knows.»

`tether wait` confirms a turn through `/control/turn/received` before returning it; a lost confirmation still returns the turn, with a sentence saying it may come again. A waiting agent's button stays while no wait runs, marked «The agent is not listening; run tether wait». A cursor names the press it follows (`pull:<signal ID>`); presses persist, so a cursor from before a restart still ends its turn. Waits reconnect after a restart.

## Folio and file operations

Conversations have stable document IDs; local commands also accept canonical file paths. If you move a file outside Tether, Folio marks it; click its row and choose the file, or run `tether folio locate`. An agent that moved the file records it with [`moved`](#add-moved-and-leave). Tether treats annotation footers already in a Markdown file as file content; it doesn't import their notes.

Use `folio list --view active --open-threads` to find active entries with open conversations. Omit `--view active` to include archived entries. Focused help lists directory and repository filters and sort options. Address documents by path, since positions in the recent list can change.

Use `add` to register files without opening a reader; `open` creates a reader view for that document. Running `tether recents` or `tether folio` alone opens the Folio. Archiving (`folio archive`) hides an active item and keeps its conversation indefinitely by default. Expiry is optional, and adding the item again restores it and cancels the expiry. Conversation deletion and retention remove private review data while leaving Markdown files in place. `folio import`, `folio locate` and `moved` never register Go.

```sh
tether folio export /path/to/doc.md --output /path/to/review.tether
tether folio import --package /path/to/review.tether --directory /path/to/imports
```

Exports refuse an existing destination unless you pass `--overwrite`, which allows atomic replacement. Import results tell you which items succeeded and which failed. Fix failed destinations and retry the same package and directory. Saved receipts let Tether skip successful imports, even if you've since edited or removed those files. Receipts follow moved conversations and expire when their document records are deleted.

Check registry and host registration results separately from file and import outcomes. Use `folio sync` to retry host synchronization without repeating the registry change. Its status distinguishes unsupported, skipped, succeeded, and failed operations.

## Profiles and failures

Tether picks the profile from `TETHER_PROFILE`, then the default profile `tether setup` recorded, then `preview`; `default` is an alias for `preview`. Set `TETHER_PROFILE` only to isolate work, and use the same value across commands. The `TETHER_CONFIG_DIR` and `TETHER_RUNTIME_DIR` overrides name the exact private directories, not just profile names.

An agent command prints what [Agent commands](#agent-commands) describes. Every other command, and an agent command with `--json`, prints one protocol-v1 JSON envelope: check `ok`, the exit code, individual item results, and warnings. An error from these commands can arrive after some work has succeeded. See [protocol details](protocol.md) for pagination, diagnostics and durability limits.

## Workspace recovery and startup

- `tether daemon stop`: quit the service, and return once it has exited, so the next command can run at once. Agents waiting with `tether wait` stop waiting.
- `tether daemon start`: start the service, ending a quit. `tether daemon status` always reports `quit`: `true` while the service is stopped because it was quit or its profile folder is missing.
- `tether daemon restart`: stop the service and start it again. A service that runs but doesn't answer is ended first.
- A service that runs as a launchd job (the login item, or a source checkout's service) records its job; `start` and `restart` then go through `launchctl kickstart`, so launchd owns the new process, as do the Folio's **Restart service** and the restart after an update. A service started before it recorded its job is found by the login item setup made, or by its profile's source-checkout service. Without a job, the service starts on its own.
- `tether resume --inspect`: from a cmux terminal, inspect existing cmux panes, without starting a stopped daemon or navigating.
- `tether resume`: start the service, attach cmux, and inspect existing Tether panes. Shared shells recover independently; this command does not reload mounted readers or legacy error pages.
- `tether startup status`: report whether login startup is enabled and loaded, whether the daemon is running, and whether cmux is attached. Starts nothing.
- `tether startup enable`: start Tether at login for the current packaged installation. Setup does this too. It doesn't touch the cmux shell hook; `tether cmux setup` does. Safe to repeat.
- `tether startup disable`: remove the login job and the shell hook. Running processes keep running; `tether daemon stop` stops them.
- `tether cmux setup [--no-shell]`: explicitly provision automatic attachment for a source checkout or packaged installation without starting or registering a service; managed shell files are preserved and reported. After `tether startup disable`, it changes nothing and says so until `tether startup enable` or `tether setup` turns startup back on.
- `tether cmux attach`: explicitly starts the service if needed and attaches this cmux terminal’s authority. The shell hook uses `--automatic`, which starts or reuses an available profile and never reverses a deliberate quit.
- `tether wave uninstall`: remove the Wave Terminal widgets and bridge that earlier releases installed. Tether no longer supports Wave Terminal.

See [recovery](../guide/recovery.md) for limits and host constraints.

## Folio reader metadata

Folio snapshot entries include `agents` (each Go button's stable role `agentId`, current session `receiverId`, `name`, `icon`, `colorSlot`, Go `state`, and an optional `reason`), `seen` (`{bodyRevision, threadSequence}` or null), and `unread`. `folio list --agent-id <session-id>` returns documents whose roles currently deliver to that session, including all roles it holds. After takeover, the new session gains those memberships and the previous session loses them. `--role-id <role-id>` separately filters by stable role, which survives takeover; `--view all` includes archived documents.

`unread` means another author changed the body or added thread activity after the reader's marker. Human edits and acknowledgements do not count. The first body observation establishes a baseline; later unattributed filesystem writes count as other-author changes. Reader focus and visibility advance the marker independently of pending acknowledgements and change-review controls.

## Paseo plugin channel (experimental)

Paseo can't be driven from outside, so Tether queues each open as an *intent* and its Paseo plugin carries it out. The plugin runs `tether` only for `paseo turn-connection` and the `daemon` actions; everything else travels over one connection to the service: an event stream at `GET /control/hosts/paseo/events` that pushes intents, Folio changes, Go snapshots and chat changes, and plain requests for commands. The other commands here reach the same routes and remain for scripts and checks. The commands and their data shapes may change between releases.

- `tether paseo status`: report whether a plugin is connected (`listening`) and how many intents are pending. It never starts the service.
- `tether paseo wait [--after <cursor>] [--folio <version>] [--timeout <seconds>] [--agent-chat-host <id>]`: return intents newer than `--after`. It returns early when an intent arrives or Folio changes past `--folio`. The timeout is at most 25 seconds. A wait marks the plugin connected for 30 seconds. Its `goAgents` names each Paseo agent (`paseo:<id>`) with a role on some document, archived ones included, with that role's `agentId`, `name`, `icon` and `colorSlot`; the plugin shows a chat's Go menu only for these and lists the menu's documents with `folio list --view all --agent-id paseo:<id>`.
- `tether paseo agent-chat <document-id> <role-id> --host-id <id>`: resolve a role to its current Paseo `agentId` and `hostId` immediately before navigation; refuse registrations on another host. This command does not navigate or send a turn.
- `tether paseo ack <intent-id>...`: remove intents the plugin has handled. An unacknowledged intent expires after 30 seconds.
- `tether paseo turn-connection [--start]`: start the service if needed and return its address for the plugin's one connection, and on Linux the path of the control token it reads. The plugin runs it when it connects and again on each reconnect. It is automatic, so it leaves a quit Tether stopped; `--start`, which the plugin adds when a person's action (opening a document, pinning, the Folio view, going to an agent's chat) finds Tether quit or its profile folder missing, starts it (creating the folder) as that person's own command would. A chat save or send restarts a connection that stopped retrying, without starting a quit Tether.
- `tether paseo theme <client-id> <theme-id|unknown>`: report the mounted desktop client’s palette for optional theme inheritance. The plugin sends it only when the palette changes, and again after Tether restarts. The client ID is a persistent UUID, not an authorization token; unknown palettes preserve the last inherited theme.

`paseo turn-connection`, `folio --url --host paseo` and the event stream (its `plugin` parameter) answer only the plugin version this Tether ships with, which the plugin's runner names in `TETHER_PASEO_PLUGIN`. An older plugin gets a `usage` error, «Reload the Tether plugin in Paseo; it is older than this Tether.», and shows the CLI's text. The check is equality, so a Tether older than the plugin refuses it the same way, and the plugin also says to reload; reloading doesn't help until Tether is updated. A Tether with no `paseo turn-connection` at all reads as «This Tether version doesn't support Paseo. Update Tether, or set a newer tether command in settings.»

A plugin announces `agent-chat` support, only while a mounted panel supplies `navigation.openAgent`: the connected plugin posts the host with its stream's `instance` to `/control/hosts/paseo/agent-chat-host` (null to withdraw), and a wait passes `--agent-chat-host`. Each plugin instance's announcement is its own, so two Paseo hosts on one profile each keep theirs. The daemon queues that kind only for an announced host, and filters it out of every batch without the matching announcement. A wait's announcement lasts for the wait plus 30 seconds; a connected plugin's lasts until it withdraws it or that instance's last event stream closes. Chat intents carry `roleId` and `documentId`, never a resolved session or browser URL. The plugin's `tether.events` subscription additionally requires `agentChat: true` before delivering that kind to a client, and the plugin announces the host only while such a subscription is open. The client resolves the role through `tether.agent-chat`, then calls `openAgent`; acknowledgement follows successful navigation.

Inside Paseo, `tether open` picks the `paseo` host automatically when the plugin is connected, or explicitly with `--host paseo`. Opens that the plugin makes for the user open a reader tab. Any other open, such as an agent's, only lights the workspace's Tether button and reports `notified: true`, so Tether never moves your focus. An agent's `tether add` inside Paseo lights the button the same way. Links clicked in a Paseo reader open as new tabs directly from the reader.

### Chat annotation storage

`tether paseo chat <json-file|->` reaches the plugin’s internal storage channel, `/control/chat`, which the plugin calls directly. A request contains `host`, `agent` and `operation`; `-` reads bounded JSON from stdin. The authenticated Tether daemon alone owns the chat tables in its private SQLite database. The result is `{ drafts, submission, revision }`. The plugin's event stream names each chat whose revision changes, and the plugin pushes it to that chat's composer over a plugin subscription, so nothing polls.

Operations are `read`, `wait` (returns when the chat's state changes after `after`), `save` (draft), `remove` (draft ID), `capture` (batch ID, prose, attachment metadata), `dispatch` (batch ID, native message ID, text, wire options), `accepted` (matching batch/message IDs), `cancelPrepared` (batch ID), `stageBatch` (a batch the plugin captured on its side, saved with the drafts it includes removed), `finishBatch` (batch ID, once that batch is accepted) and `deleteChat`. Captured drafts are immutable; dispatch precedes transport, and acceptance deletes only that batch. `cancelPrepared` rejects uncertain delivery. `deleteChat` is reserved for confirmed permanent chat deletion and fences subsequent stale writes. Validation and state conflicts return `chat_state`. Requests are scoped by daemon and agent, independently of document paths and review ledgers.

## Setup and doctor

`tether setup` makes the installed bundle whole and opens nothing. In a packaged installation it adds the login item and, when Paseo is running, Tether's plugin in Paseo. Everywhere, it installs Tether's plugin in each agent host on PATH (Claude Code and Codex), adds Claude Code's permission rule for Tether's tools, records the default profile, and adds the getting-started guide. It asks no question and repairs what was turned off or removed. A part that fails does not stop the others.

The result's `bundle` lists each part with its `state`: `ok`, `changed`, `failed`, `not_found`, or what still differs. `report` holds the same as lines for a person: what changed, what changed outside Tether's folders, and what was not done. `next` is the line an agent relays: a session that was already open needs a new one to gain Tether's tools. `updates` reports update-channel configuration, which is not a live connectivity check; use `tether update --check` for that.

`tether doctor` runs the same comparison without changing anything. `bundle.differences` lists each part that differs, with `state` `missing`, `differs`, `disabled`, `could_not_check` or `unsupported` and a message; `could_not_check` carries the reason and never means "not set up"; `unsupported` is a host older than Tether supports (Paseo before 0.16.0), with the update that fixes it. `bundle.hosts` gives, for each agent host, its `state`: `connected` (in place, and it has reached this profile's service), `set_up` (in place, not yet reached), `differs` (Tether was installed into it and something differs, or doctor could not check it), `available` (found, Tether was never installed into it, and doctor could check it) or `not_found`; `lastReached`, when it last connected, or null; `differences`, doctor's messages for its parts; and `message`, its line in `report`. `report` holds the same as lines. On data from an earlier version, `storeNeedsConversion` is true and `report` opens with the conversion's message. `storeUpgrade` holds what a start did with such data: `state` `converting`, while a start converts it (a start that finds it left by a stopped start refuses, as for a failure); `failed`, with its `reason` and `backup` (null when it failed before the backup); `converted`, while the setup that follows runs; or `done`, with `backup` and `report`, which doctor's own `report` ends with, indented under a dated line that marks it as history (a step that failed then is current only if a difference above says so), and, when a setup step failed, `failures` (each `host` and `message`) and `dismissed` once the reader's notice was closed. After an update, when Tether had added its plugin to Paseo, `report` ends with what the update did to that plugin (reloaded it, or why it didn't), under a dated line naming the version updated to, until the next update.

## Visual evidence

A note on an image or diagram has a visual anchor. `review` marks its thread with `visual`, the kind of block, and `thread` returns `image`: the path of a private PNG, at most 1200 pixels on its longest side, with the noted region numbered on it, together with the other notes' regions on the same picture. Load it with the agent's image tool. A note whose saved picture is missing reads without `image`.

Visual anchors extend quote locators with a versioned `visual` record: kind, source identity, original occurrence count, layout revision, evidence hash, pixel dimensions, optional SVG viewBox and normalized rectangle. Tether writes package version 3, which carries retained events and their referenced evidence when a thread has visual anchors or reattachment history. Versions 1 and 2, from earlier versions, still import: what they named "comment" is read as `note`. Unknown package versions and visual-anchor versions are rejected.
