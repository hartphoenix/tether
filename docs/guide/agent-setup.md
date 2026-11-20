# Agent setup

[Documentation](../README.md) · [CLI reference](../reference/cli.md) · [HTTP API](../reference/http-api.md)

Claude Code and Codex reach Tether through its plugin. The plugin connects the agent to Tether's eight review tools and carries two skills: the [review skill](../../integrations/agents/tether-review/SKILL.md) (`tether-review`), which teaches the agent when to reply, resolve and revise documents with its own file tools, and [Tetherball](../../integrations/agents/tetherball/SKILL.md). With the plugin, an agent reads and answers your comments without asking you to approve each step.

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

Updates rewrite only Tether's own files: the plugin's files, its skills and the port. They never add a plugin to an agent host you didn't set up, turn on a plugin you turned off, or put back a permission rule you removed. Only `tether setup`, run on purpose, does those.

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

An agent without plugin support can still use Tether through the `tether` CLI, described in the [CLI reference](../reference/cli.md). Give it the skills by copying them into its skills directory. Ask your agent to do this; with your agreement, it finds its skills directory and runs:

```sh
tether setup --agent-directory /absolute/path/to/skills --skills tetherball
```

`--skills tetherball` copies both bundled skills; `--skills tether-review` copies the review skill alone, which is also the default. Agents: if you can't determine your skills directory, ask the user. Setup won't overwrite a copy that differs from the bundled one; it lists the copy under "Not done:" and finishes the rest.

## Tetherball

[Tetherball](../../integrations/agents/tetherball/SKILL.md) (`/tetherball`) helps your agent develop a shared document with you over a long inquiry, such as research, learning, diagnosis or planning. It depends on the review skill. Claude Code and Codex get both in the plugin.

For an agent that uses a skills directory, Tether offers Tetherball at the top of the release notes it opens after you install or update. **Read the SKILL.md** opens the bundled instructions in a new reader tab. **Install Tetherball** installs it in a skills directory you've already registered with Tether, and lets you choose when you've registered several; your review skill and its customizations stay as they are. If no directory is registered, **Copy setup prompt** copies a prompt you can give your agent so it can choose a destination. **Not now** dismisses the offer, and you can still install the skill later with the command above.

## Skill updates

The skills inside the plugin are Tether's files, and each update replaces them, as any plugin's update does. To give your agent different instructions, write them in its own instruction files.

For a copy in a skills directory, setup records each skill's identity, path and content hash. Each package update refreshes any copy you haven't edited. If you've customized a copy, the update leaves it in place.

When a skill needs your review, readers and Folio show **Review agent instructions**. Choose it to compare your installed copy with the proposed instructions, then pick one:

- **Accept new version** replaces your copy with the version you reviewed. The copy then updates automatically again.
- **Keep old version** leaves your copy alone and dismisses this proposal. Tether asks again only when the bundled instructions change.
- **Ask my agent to merge** copies a prompt for your agent. Paste it into your agent chat; the agent reads the release notes, compares the two versions and asks about any preferences it needs to understand. You review and approve the merge in that conversation, and the agent installs it and clears the notice.

Before applying your choice, Tether checks that both files still match what you reviewed. It then records the decision and clears the notice, so you don't need to find or delete proposal files. Tether continues to protect the customizations in a merged copy during later updates. To decide later, close the comparison.

## Start a review

Leaving a comment doesn't start an agent turn. When you're ready, ask your agent to review the document, as shown in [getting started](../getting-started.md). Each agent working on a document gets a **Go** button at the bottom of the threads drawer that starts its next turn.
