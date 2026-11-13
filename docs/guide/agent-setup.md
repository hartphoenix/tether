# Agent setup

[Documentation](../README.md) · [CLI reference](../reference/cli.md) · [HTTP API](../reference/http-api.md)

Claude Code and Codex reach Tether through its plugin. The plugin connects the agent to Tether's eight review tools and includes the [review skill](../../integrations/agents/tether-review/SKILL.md) (`tether-review`), which teaches the agent when to reply, resolve and revise documents with its own file tools. With the plugin, an agent reads and answers your comments without asking you to approve each step.

Your agent must run under the same macOS account as your reader.

## Install the plugin

Run setup, or ask your agent to run it:

```sh
tether setup
```

Before it changes any agent configuration, setup asks:

```text
Tether will add its server to Claude Code (~/.claude/settings.json: plugin tether, allow rule mcp__plugin_tether_tether__*) and Codex (~/.codex/config.toml: plugin tether). Continue? [y/N]
```

If you agree, setup installs a plugin named `tether` in each agent you have installed. It also records your profile as the default, so `tether` commands reach it without `TETHER_PROFILE`. An agent running setup for you passes `--yes` after you've agreed in chat. If you decline, or setup can't ask, the rest of setup still completes and reports:

```text
Harness setup skipped. Run tether setup --yes after agreeing to the harness configuration changes.
```

- **Claude Code** gets the plugin and an allow rule for its tools, so it doesn't ask before each one. It loads the plugin in new sessions, or after `/reload-plugins`.
- **Codex** gets the plugin with its tools approved. A Codex version without plugin support gets a direct server entry with the same approval instead.

Setup keeps its plugin copies in `~/Library/Application Support/tether/plugins/`. It changes nothing in your agent configuration beyond the entries above, and uninstalling Tether removes exactly those entries.

Agents in Paseo, cmux or a plain terminal all use the plugin. Claude agents in Paseo sign their replies with their Paseo identity; other agents receive an ID from Tether on their first call.

## Check the connection

`tether doctor` reports each agent's connection in its `harnesses` field:

- `Claude Code: Tether server set up at http://127.0.0.1:PORT/mcp.`
- `Claude Code: Tether server not set up. Run tether setup to add it.`
- `Claude Code expects Tether on port A, but Tether is on port B. Run tether setup to update it.`
- `Claude Code: Tether plugin INSTALLED installed, AVAILABLE available. Run tether setup to update it.`

Codex gets the same lines. Tether keeps the same port across restarts. If another program takes it, Tether starts on a new port and says so in Folio; run `tether setup` again to point your agents at it.

## Other agents

An agent without plugin support can still use Tether through the `tether` CLI, described in the [CLI reference](../reference/cli.md). Give it the review skill by installing the skills into its skills directory. Ask your agent to do this; with your agreement, it finds its skills directory and runs:

```sh
tether setup --agent-directory /absolute/path/to/skills --skills tetherball --no-open
```

`--skills tetherball` installs both bundled skills; `--skills tether-review` installs the review skill alone, which is also the default. Agents: if the user already agreed during setup, don't ask again. If you can't determine your skills directory, ask the user. Run from a terminal, setup first asks about the plugin, as described above; an agent's noninteractive run skips that question and doesn't wait for input. Setup won't overwrite installed instructions that differ from the bundled copy.

## Tetherball

[Tetherball](../../integrations/agents/tetherball/SKILL.md) (`/tetherball`) helps your agent develop a shared document with you over a long inquiry, such as research, learning, diagnosis or planning. It depends on the review skill, so installing it installs both.

Tether offers Tetherball at the top of the release notes it opens after you install or update. **Read the SKILL.md** opens the bundled instructions in a new reader tab. **Install Tetherball** installs it in a skills directory you've already registered with Tether, and lets you choose when you've registered several; your review skill and its customizations stay as they are. If no directory is registered, **Copy setup prompt** copies a prompt you can give your agent so it can choose a destination. **Not now** dismisses the offer, and you can still install the skill later with the command above.

## Skill updates

Setup records each skill's identity, path and content hash. Each package update checks registered skills and refreshes any copy in a skills directory that you haven't edited. If you've customized a copy, the update leaves it in place.

The review skill inside the plugin always waits for your review when it changes, even if you never edited it, because accepting it changes your agents' instructions. Until you accept, agents keep the previous text; their tools update with Tether regardless.

When a skill needs your review, readers and Folio show **Review agent instructions**. Choose it to compare your installed copy with the proposed instructions, then pick one:

- **Accept new version** replaces your copy with the version you reviewed. A copy in a skills directory then updates automatically again; the plugin's skill still waits for your review at each change, and Tether updates the plugin in Claude Code or Codex.
- **Keep old version** leaves your copy alone and dismisses this proposal. Tether asks again only when the bundled instructions change.
- **Ask my agent to merge** copies a prompt for your agent. Paste it into your agent chat; the agent reads the release notes, compares the two versions and asks about any preferences it needs to understand. You review and approve the merge in that conversation, and the agent installs it and clears the notice.

Before applying your choice, Tether checks that both files still match what you reviewed. It then records the decision and clears the notice, so you don't need to find or delete proposal files. Tether continues to protect the customizations in a merged copy during later updates. To decide later, close the comparison.

## Start a review

Leaving a comment doesn't start an agent turn. When you're ready, ask your agent to review the document, as shown in [getting started](../getting-started.md). Each agent working on a document gets a **Go** button at the bottom of the threads drawer that starts its next turn.
