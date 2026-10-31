# Recovery and backups

[Documentation](../README.md) · [Installation and updates](installation.md)

Agent runbook. Run commands under the user's macOS account and `TETHER_PROFILE`. Explicit startup enable adds a profile-specific source line to supported shell startup files. Obtain the user’s consent before enabling it; managed symlinks are preserved and reported for their owner to wire.

## Diagnose

- `tether doctor`: installation and service problems.
- `tether daemon status`: whether the service is running.
- `tether startup status`: login job, service and cmux attachment. Starts nothing.
- `tether paseo status`, `tether cmux status`: host connection.

## Fix

| Symptom | Action |
| --- | --- |
| Reader or Folio can't connect | Run `tether`. Needed after a reboot, cleared browser storage, a quit or a stopped bridge. |
| Saved tab fails: port changed or cookie lost | `tether open /absolute/path/doc.md --resume VIEW_ID --host HOST`, with `VIEW_ID` from the tab's `/s/<view-id>/` URL. The user then closes the old tab. |
| cmux panes show error pages | `tether resume --inspect` lists them without starting anything; `tether resume` reloads them. If cookies were lost, use `--resume`. |
| cmux action reports a lost connection | `tether cmux attach` in a cmux terminal. If that fails: `tether daemon stop`, then `tether folio`. |
| Paseo plugin not connected | Check `tether paseo status` and Paseo **Settings → Plugins → Tether → ⋯ → Settings**. |

`--resume` keeps the view's draft and conflict base. `tether resume` never creates, focuses, closes or rearranges panes, and skips mounted readers and unidentified pages.

## Service lifecycle

- `tether` or `tether folio` starts the service, and from a cmux terminal it also attaches cmux; only cmux terminals carry cmux's authority.
- `tether daemon stop` or **Quit Tether** in Folio stops the service and bridges until the next explicit `tether` command or login. Automatic attachment never starts a stopped daemon.
- **Restart service** in Folio keeps a working cmux bridge and stops a broken one.
- The cmux bridge exits when cmux quits or relaunches, or after five minutes of failed reconnect attempts (10–60 second backoff), and logs why in `cmux-bridge.log` in the runtime directory.

## Activate cmux attachment separately

A code update alone does not provision a shell hook. `tether cmux status` reports `startup.installed`, `startup.wired` and the last recovery report independently of current bridge readiness. The bridge records attachment and recovery counts/reasons in `cmux-bridge.log`; it does not log cookies, capabilities, page contents or document paths.

For a source checkout or a cmux-only installation, use `tether cmux setup` with the user's permission to configure shell startup. This writes the profile's `cmux-startup.sh` and wires regular shell startup files; it does not register a login service or start/restart Tether. Use `--no-shell` to write only the hook and return the source line for managed dotfiles. Existing opt-outs are preserved. Source the returned hook in an existing cmux terminal to activate that shell immediately; subsequent terminals load it automatically once the source line is installed.

A restored terminal does not attach anything unless its shell actually sources this hook. If the daemon is deliberately stopped, automatic attachment leaves it stopped. If a scoped cookie is missing or invalid, an attached bridge reports `authorization_required`; it cannot recreate that authority.

## Login startup

`tether startup enable` (packaged installations; safe to repeat) registers a per-user LaunchAgent. It starts the service once per login, follows the `current` release across updates, and never retries a failed start.

Enable also installs the app-owned attachment hook and wires it into a regular zsh or bash startup file, preserving other content. Packaged `setup --host cmux` enables this integration unless `startup disable` recorded an opt-out. Repeated setup is idempotent. The result reports shell wiring and immediate attachment readiness; unsupported shells and managed symlinks require their owner to wire the returned `shellLine`. The hook stores no credentials.

A new or restored cmux terminal supplies fresh authority at shell startup; later prompts are a fallback. An existing bridge reconnects after temporary socket loss and service replacement without a prompt. A browser-only restored layout cannot supply fresh authority: cmux's documented [session restoration](https://cmux.com/docs/session-restore) restores terminal processes, and its [shell integration](https://github.com/manaflow-ai/cmux/blob/main/Resources/shell-integration/cmux-bash-integration.bash) supplies the inherited capability. No supported app-start capability callback was found. Open a cmux terminal in that case; no recurring command is needed once wiring is active.

If `startup status` reports `login_job_not_loaded`, the user must allow "tether" (older installations may still show the Bun runtime's developer) in **System Settings > General > Login Items & Extensions > Allow in the Background**.

`tether startup disable` unregisters the app-owned service before removing its bundle and hook. If the CLI is broken, run the service bundle’s `Contents/MacOS/tether --service LABEL.plist unregister`, using the bundle and label shown by `startup status`; preserve the bundle if unregister fails. Legacy jobs are migrated by installer upgrades, except those disabled in System Settings.

## Retained views and recovery bounds

Saved views do not expire. Startup does not inspect their files; a valid scoped cookie restores only its requested view. Drafts, conflict bases, positions, zoom and table layouts survive restarts and runtime eviction. Idle reader/Folio runtime objects are released after 15 minutes, checked every 30 seconds; requests and streams pin live views. Saved local views retain the prior daemon lifetime policy even when their runtime objects are evicted.

Recovery inventories at most 500 actual browser panels, rejects duplicate IDs, then looks up unique IDs in batches of 100 through the primary-key index. Each pass has a 15-second deadline; automatic recovery runs all five passes (after 0.3, 1, 2, 4 and 8 second delays), even when the first panels are already mounted, to include browser URLs restored later by cmux. The old no-keys control inventory is retained with a 10,000-view compatibility limit. Historical count does not limit the new panel-first flow or inspection.

Identified stale error pages use existing browser cookies. Same-origin recovery checks authorization before navigation and rechecks location and editor state afterward. Missing cookies require explicit reauthorization. Mounted editors, unknown pages and failed probes are untouched; an uninspectable native browser error page may therefore need a manual reload. `cmux status` exposes the last automatic report, skip reasons and error code without credentials or document contents. The cause of the original first-navigation cookie failure remains unconfirmed.

## Back up and restore

A backup holds the complete private history: comments, replies, resolved threads, Folio entries, drafts and preferences. Stop the service first:

```sh
tether daemon stop
tether backup --output /absolute/path/to/new-backup-directory
```

The backup is private; it contains conversations and drafts. It writes its checksum manifest last, so an interrupted backup isn't treated as complete. It leaves out Markdown files, customized skills, skill update registrations, login startup and browser cookies. After restoring, run setup to re-register skills and recreate the guide's banner, enable login startup again if wanted, and reopen documents to get new cookies.

Restore into a new directory and run Tether against it, as two separate commands:

```sh
tether restore --source /absolute/path/to/backup --directory /absolute/path/to/restored-config
TETHER_CONFIG_DIR=/absolute/path/to/restored-config TETHER_RUNTIME_DIR=/absolute/path/to/new-runtime tether
```

Restore never overwrites existing state. Conversations still point to their original Markdown paths; use Folio's **Locate file** for moved files. Have the user check the restored data before making it their default.
