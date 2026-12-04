# Contributing to Tether

Read the [README](README.md) to get a feel for Tether, and use the [documentation map](docs/README.md) to find user and agent workflows. In your contribution, explain the problem, what changes for the user, and how you checked it.

## Run from source

Use macOS and Bun 1.4.5 to match CI and the bundled runtime license notice. From the checkout, run each command separately:

```sh
bun install --frozen-lockfile
cp /path/to/document.md /tmp/tether-example.md
TETHER_PROFILE=development ./tether open /tmp/tether-example.md --host browser
```

Keep the `TETHER_PROFILE=development` prefix on later CLI calls. It gives your development work separate private state, but still edits the Markdown files you point it to. Use a disposable copy. `./tether` and `./mdreview` use the same service. Stop it with `TETHER_PROFILE=development ./tether daemon stop`.

## Check a change

```sh
bun run check
```

This runs unit and integration tests, TypeScript checking of Tether and the Paseo plugin, the reader checks (`check:reader`) and the browser build. The plugin's check needs its dependencies: run `npm ci` in `integrations/paseo` once. The reader checks drive real browsers: install Playwright's Chromium and WebKit once with `bun node_modules/playwright/cli.js install chromium webkit`. It also checks the README and every page under `docs/`: links and heading anchors resolve, every page is in the documentation map, the README's install line matches the release build's, every `tether` command and flag a page names exists, and no term on the rebuild's removed-terms list appears there or in this file, `AGENTS.md`, the Paseo plugin's README and the agent skills. The tests need temporary loopback ports. Nothing they start opens your own browser or Finder: the test preload replaces the system launcher, and each check imports `scripts/no-system-browser.ts` first, which sets `TETHER_SUPPRESS_BROWSER=1`; the CLI and the service both honor it, and the service gets it from whatever starts it. A host a check injects into the CLI is the check's own and still receives views. A new check imports that file first too. If you change editor geometry, also run `bun run check:geometry`. For reader connection or restart changes, run `bun run check:reader-views` for desktop Chromium and WebKit. After a change to the reader's drawer, threads, menus, tables, images or diagrams, run `bun run check:browser`, which drives those surfaces in Chromium, and most of them in WebKit too. After a change to how a document is opened, annotated, delivered by Go, replied to, resolved or saved, run `bun run check:loop`; CI runs it too. `--config-dir` runs it against an existing configuration copy. Check native host behavior in the host you changed.

Run `bun run check:go` to verify the reader’s Go states, Paseo agent chat navigation, and the Paseo document and turn-chip fixtures (`check-go-documents.ts` and `check-paseo-turn-chip.ts`) in browsers. Run `bun run check:package` after a change to setup, the installer or what the package ships: it builds a candidate and runs the release and installer checks, as CI does. Run `bun run check:paseo-runtime` to verify Go delivery and recovery in a disposable Paseo daemon with a deterministic provider.

The [architecture guide](docs/contributing/architecture.md) explains the code boundaries; [package verification](docs/contributing/packages.md) covers installation and runtime checks. The GitHub workflow runs the full check plus package and installer checks on macOS.

## Patched dependencies

`patches/` holds Bun patches to Milkdown and one ProseMirror package. Change one with `bun patch <package>`, edit the package in `node_modules`, then `bun patch --commit <package>`. Bun 1.3.9 was seen to identify a patch by about its first 16 KB, and later versions may too, so a change only past that point leaves every checkout on the machine on the old copy in Bun's shared cache. After changing a patch, run `BUN_INSTALL_CACHE_DIR="$(mktemp -d)" bun install` and confirm your change is in `node_modules`; if it isn't, move the changed section to the front of the patch file, which doesn't change how it applies.

## Submit a contribution

Keep changes focused and preserve unrelated work. List the commands you tested and any behavior you still need to check in a native host. Open an issue before introducing a new terminal host, major dependency, or public extension API.

For a bug report, include your Tether and macOS versions, CPU architecture, and host or browser version. Describe how to reproduce it, what you expected, and what happened. Leave out private documents, conversations, and credentials.

To add Linux or Windows support, provide a way to build Tether, implement file access, opening, and pickers for that platform, and test on the actual OS before advertising support.

Keep personal plans, session records, audits, and publisher operations under ignored `.local/`. Public docs should help people use Tether or contribute to it; development history stays local.
