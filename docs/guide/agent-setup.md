# Agent setup

[Documentation](../README.md) · [CLI reference](../reference/cli.md) · [HTTP API](../reference/http-api.md)

Claude Code and Codex reach Tether through its plugin. The plugin connects the agent to Tether's eight review tools and carries two skills: the [review skill](../../integrations/agents/tether-review/SKILL.md) (`tether-review`), which teaches the agent when to reply, resolve and revise documents with its own file tools, and [Tetherball](../../integrations/agents/tetherball/SKILL.md). With the plugin, an agent reads and answers your notes without asking you to approve each step.

Your agent must run under the same macOS account as your reader.

## The plugin

The installer sets up the plugin in each agent host it finds, with no question. `tether setup` does the same and opens nothing, so you can run it again at any time to repair what's missing:

```sh
tether setup
```

- **Claude Code** gets the plugin and one rule in its `settings.json`, `mcp__plugin_tether_tether__*`, so it doesn't ask before each Tether tool.
- **Codex** gets the plugin with its tools approved. Codex needs `codex plugin add`, which 0.166.0 has; setup says so if your Codex lacks it.

Setup also records your profile as the default, so `tether` commands reach it without `TETHER_PROFILE`. It keeps the plugin's files in `~/Library/Application Support/tether/plugins/`. Claude Code reads them there, though it also keeps a copy under `~/.claude/plugins/cache/`; Codex keeps its own copy, which setup and updates refresh.

Start a new Claude Code or Codex session after setup. A session that was already open, including one whose agent ran setup, doesn't have Tether's tools.

Setup reports what it changed and what failed. A part that fails doesn't stop the others, and running `tether setup` again retries it. When an agent runs setup, its harness may ask you before the agent's own settings change, or refuse; run `tether setup` yourself in a terminal to finish.

Updates rewrite only Tether's own files: the plugin's files, its skills and the port. They never add a plugin to an agent host you didn't set up, turn on a plugin you turned off, or put back a permission rule you removed. Only `tether setup`, run on purpose, does those. The one exception is the update from Tether 0.1.5 or earlier: once it has converted your data, it runs setup once for Claude Code and Codex, as a first installation does ([details](installation.md#updating-from-tether-015-or-earlier)).

If you installed Tether before it set up agent hosts, or installed Claude Code or Codex later, the reader offers the connection: the plug in the Threads panel's header carries a dot, and its panel has a **Connect** button for that host. Connect does what `tether setup` does for that one host and nothing else. It never repairs a host Tether was already installed into; `tether setup` does that.

Agents in Paseo, cmux or a plain terminal all use the plugin. Tether recognizes each agent conversation by itself, so an agent carries no ID. Agents in Paseo sign with their Paseo identity; Claude Code and Codex elsewhere with their own session. An agent names itself once, on its first call; until then it shows as a placeholder such as `agent-3f9k`, and its Go button shows the document's title. Archiving an agent in Paseo frees its name for another agent at once; otherwise a name is free 24 hours after its agent's last call.

## Check the connection

`tether doctor` compares what setup installs with what's there and changes nothing. The plug in the reader's Threads panel shows the same comparison for Claude Code and Codex: connected, with when the host last reached Tether; set up and waiting for a new session; or what differs. Doctor's `report` lists each difference, then when each agent host found on PATH last reached Tether:

- `Everything Tether installs is in place.`
- `Claude Code: The Tether plugin is turned off. Run tether setup to fix it.`
- `Claude Code permission: Claude Code asks before each Tether tool runs. Run tether setup to fix it.`
- `Codex: could not check. REASON`
- `Claude Code last reached Tether at TIME.` or `Codex hasn't reached Tether yet.`

"Could not check" means doctor couldn't ask the agent host, for the reason given; it doesn't mean the plugin is missing. Tether keeps the same port across restarts. If another program takes it, Tether starts on a new port and says so in Folio; run `tether setup` again to point your agents at it.

## Other agents

An agent without plugin support can still use Tether through the `tether` CLI, described in the [CLI reference](../reference/cli.md).

Tether doesn't install skills for it. The skills sit in Tether's installation: under `~/.local/share/tether/current/integrations/agents/` in a packaged installation, or `integrations/agents/` in a source checkout, one folder per skill (`tether-review`, `tetherball`). Copy or link them into the agent's skills directory. A link follows each update; a copy stays as you made it.

## Tetherball

[Tetherball](../../integrations/agents/tetherball/SKILL.md) (`/tetherball`) helps your agent develop a shared document with you over a long inquiry, such as research, learning, diagnosis or planning. It depends on the review skill. Claude Code and Codex get both in the plugin.

## Skill updates

The skills inside the plugin are Tether's files, and each update replaces them, as any plugin's update does. To give your agent different instructions, write them in its own instruction files.

Tether doesn't update, record or check skills outside the plugin.

## Start a review

Leaving a note doesn't start an agent turn. When you're ready, ask your agent to review the document, as shown in [getting started](../getting-started.md). Each agent working on a document gets a **Go** button at the bottom of the threads drawer that starts its next turn.
