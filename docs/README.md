# Tether documentation

Try your first exchange of notes with the [getting-started guide](getting-started.md).

## Using Tether

- [Host setup](guide/hosts.md): use Tether in Paseo, cmux or a separate browser.
- [Tether in Paseo](guide/paseo.md): install the Paseo plugin, use Folio and panels, and annotate agent chats.
- [Converting data after an upgrade](guide/convert-store.md): how Tether converts its data once after an upgrade, and what to do if that fails.
- [Folio and sharing](guide/folio.md): organize documents, keep conversations and share reviews.
- [Writing and formatting](guide/markdown-support.md): editing tools, supported Markdown, links, images and diagrams.
- [Visual annotations](guide/visual-annotations.md): select regions, reattach threads and retrieve visual evidence.
- [Agent setup](guide/agent-setup.md): connect Claude Code and Codex to Tether, and install and update the agent skills.
- [Installation and updates](guide/installation.md): package locations, updates and uninstalling.
- [Recovery and backups](guide/recovery.md): agent runbook for reconnecting views, login startup and backing up private data.

## Using the CLI and API

The [CLI reference](reference/cli.md) covers reviewing notes and working with files. [Protocol details](reference/protocol.md) cover pagination, diagnostics, limits and write guarantees. Run `tether <command> --help` for exact arguments. The [HTTP API](reference/http-api.md) describes the daemon's routes, its MCP tools for agents and its compatibility policy.

## Release notes

- [Tether 0.2.2](releases/0.2.2.md)
- [Tether 0.2.1](releases/0.2.1.md)
- [Tether 0.2.0](releases/0.2.0.md)
- [Tether 0.1.5](releases/0.1.5.md)
- [Tether 0.1.4](releases/0.1.4.md)

## Contributing

To run Tether from source and check your changes, start with [CONTRIBUTING.md](../CONTRIBUTING.md). The [architecture and code map](contributing/architecture.md) explains how the code is organized, [trust boundaries](contributing/trust-boundaries.md) says whom Tether defends against and which checks do that work, and [package verification](contributing/packages.md) covers builds and installation checks. Agents working in a checkout should read [AGENTS.md](../AGENTS.md).

[Visual annotation implementation](contributing/visual-annotations.md) covers capture, identity, private evidence and resource limits.
