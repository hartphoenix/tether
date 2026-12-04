![Tether: harness your attention](docs/assets/tether-banner-dark.webp#gh-dark-mode-only)
![Tether: harness your attention](docs/assets/tether-banner-light.webp#gh-light-mode-only)

# Tether

Tether is a local Markdown editor that works with your coding agent. It's crafted to improve your focus even when agentic work gets complex. Highlight a passage, leave a note, and get a reply beside the text.

## Install

One line installs Tether and connects it to each agent host it finds, without further questions:

- The reader, the service and the `tether` command, in Tether's own folders.
- A macOS login item that starts Tether when you log in.
- Tether's plugin in Claude Code and Codex, when they're installed. It carries the review tools, the review skill and the Tetherball skill.
- One rule in Claude Code's settings, so Tether's tools run without asking.
- Tether's plugin in Paseo, when it's running. Paseo's own plugin switch stays as you set it.
- The getting-started guide, in Tether's documents folder.

Paste this into Terminal:

```sh
bash -o pipefail -c 'curl --proto "=https" --proto-redir "=https" -fsSL https://github.com/hartphoenix/tether/releases/latest/download/install.sh | bash'
```

Nothing is added to your shell profile. The installer's last lines list what it installed, what it changed outside Tether's folders and anything that failed. Then it opens the [getting-started guide](docs/getting-started.md) for a practice exchange. If it prints a PATH command, run that to make `tether` available in your terminal.

Start a new Claude Code or Codex session to use Tether's tools. A session that was already open doesn't have them.

An agent can run the same line for you. Its own session started before the plugin existed, so you'll still need a new session. Its harness may also ask before the installer changes the agent's settings, or refuse. If any part fails, run `tether setup` in a terminal; it repairs whatever `tether doctor` reports missing.

**To uninstall**, quit Tether with `tether daemon stop`, then run `tether uninstall --confirm`. It removes the `tether` command, Tether's plugin from Claude Code and Codex and the permission rule it added, Tether's plugin registration in Paseo and the login item. If Claude Code or Codex is no longer on PATH, it removes the rest and names the commands that remove Tether's plugin from that host. If Paseo isn't running, it removes the rest and names the Paseo command that removes Tether's plugin. Your documents and notes stay, and so do Tether's own folders with its private data.

### Opening documents

Resume with `tether`, or use the **Open Tether.command** launcher in the folder the installer names after "Installed Tether:". To open a particular document:

```sh
tether open /path/to/doc.md
```

Tether opens documents in the supported terminal you're in; `tether setup --host browser` selects a separate browser instead. See [host setup](docs/guide/hosts.md) for requirements and optional integrations. If an old tab can't connect, launch Tether again.

### The perennial focus problem

Your agent hands you a design document. Halfway through, you find a claim that needs more research, followed by a whole section you'd like to rethink. Meanwhile, you're still trying to parse the neuralese.

You might start a list of changes in the chat, losing your flow as you bounce between the draft and the chat window. Or you open the draft in an editor and start making inline edits, losing track of your own words amid the agent's. When the agent rereads the whole doc, your token spend balloons and the agent's attention scatters.

### Threads that don't unravel

**Tether** solves this with a workflow like Google Docs: highlight some text, write a question or todo, and keep going. Your notes collect in the sidebar, easy to find and edit. When you're ready, ask your agent to work through them. Its replies appear in those same threads, where you can keep discussing a point until you're satisfied.

Click **Resolve** on any thread you're done with to hide it. Quit the session and resume later with a different agent; anything unfinished will be there when you come back. A file organizer with custom filters keeps multi-draft projects moving.

**Tether works in macOS with any coding agent** with access to your local files and Tether's CLI. It integrates with [Paseo](https://paseo.sh/) and [cmux](https://cmux.com/), and also works in a separate browser.

The macOS package includes everything Tether needs to run.

[Install](#install) · [Your agent and Tether](#your-agent-and-tether) · [CLI reference](docs/reference/cli.md)

## Working in Tether

You and your agent can edit the same Markdown file and discuss individual passages in persistent threads. **Folio**, the document organizer, keeps active work together with project filters and pins. The archive preserves finished conversations in case you need them again.

The reader includes Tether Light, Tether Dark, Light Treason, and Dark Academia, followed by seven Paseo palettes: Light, Dark, Zinc, Midnight, Claude, Ghostty, and Pure Black. You can also make your own themes, set custom colors, and link fonts from Google Fonts.

![Tether Light in Paseo](docs/assets/tether-light-paseo-020.png)

*Tether Light in Paseo.*

![Tether Dark in Paseo](docs/assets/tether-dark-paseo-020.png)

*Tether Dark in Paseo.*

### Your files and conversations

Tether includes a WYSIWYG Markdown editor; any change to the document body saves automatically in that file. The app stores notes separately on your machine; opening a file or adding notes to it doesn't change its Markdown. Sharing the file alone doesn't share its notes. A `.tether` export lets you share the document with its open threads.

## Your agent and Tether

Agents in Claude Code and Codex use Tether's tools through its plugin. Any other agent with access to your files can use the `tether` command under the same macOS account and profile as the reader; `tether --help` lists the commands.

The plugin carries two skills. The [review skill](integrations/agents/tether-review/SKILL.md) equips your agent for the review workflow, safe edits and formatting. The [Tetherball skill](integrations/agents/tetherball/SKILL.md) helps you and your agent build a shared understanding in a document that evolves as questions, evidence and feedback reshape the work. The plugin's files belong to Tether, and updates replace them. To give your agent different instructions, write them in its own instruction files.

For an agent without a plugin, copy or link the skills from Tether's installation into its skills directory; see [other agents](docs/guide/agent-setup.md#other-agents).

Agents can also use the [CLI reference](docs/reference/cli.md) directly. It covers reading what's new, replying in threads, and adding documents to the Folio; an agent edits files with its own tools.

## Help and development

Run `tether doctor` for installation and service diagnostics. [Host setup](docs/guide/hosts.md) covers terminal integration; [installation and recovery](docs/guide/installation.md) covers managed packages, updates, and backups.

Report problems in [GitHub Issues](https://github.com/hartphoenix/tether/issues), including your macOS and host/browser versions, what you tried, and what happened. See the [documentation map](docs/README.md) for guides and references, or [CONTRIBUTING.md](CONTRIBUTING.md) for source setup and checks.

Tether is maintained by [Hart the Phoenix](https://github.com/hartphoenix) and released under the [MIT license](LICENSE).

The Paseo chat annotation adapter adapts selection/Markdown recovery, composer editing and send-capture patterns from [Annotations by neunzig-zehn](https://github.com/neunzig-zehn/paseo-annotations), including inherited [Quote](https://github.com/keefeere/paseo-quote) work; see its [notices](integrations/paseo/chat/NOTICE.md).

Tetherball's writing-style rules adapt a [style guide by Mariven](https://gist.github.com/Mariven/17c2223a1293559a0b6868fbb136fedd).
