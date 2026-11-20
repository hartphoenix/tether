# Recovery and backups

[Documentation](../README.md) · [Installation and updates](installation.md)

Agent runbook. Run commands under the user's macOS account. Bare `tether` reaches the profile `tether setup` recorded; set `TETHER_PROFILE` only to recover a different profile. `tether setup` repairs whatever `tether doctor` reports missing, including the login item and agent plugins. `tether cmux setup` adds a profile-specific source line to supported shell startup files; obtain the user’s consent before running it. Managed symlinks are preserved and reported for their owner to wire.

## Diagnose

- `tether doctor`: installation and service problems.
- `tether daemon status`: whether the service is running.
- `tether startup status`: login job, service and cmux attachment. Starts nothing.
- `tether paseo status`, `tether cmux status`: host connection.

## Fix

| Symptom | Action |
| --- | --- |
| Reader or Folio can't connect | Start Tether with `tether` if you quit it. Otherwise leave the pane open; it reconnects automatically. |
| Saved tab fails: port changed, or cookie lost on an unchecked listener | `tether open /absolute/path/doc.md --resume VIEW_ID --host HOST`, with `VIEW_ID` from the tab's `/s/<view-id>/` URL. The user then closes the old tab. |
| Restored cmux pane shows a native connection error | Start Tether, then reload the failed pane if cmux does not retry it. |
| cmux action reports a lost connection | Open a cmux terminal, then retry the action. |
| Paseo plugin not connected | Check `tether paseo status` and Paseo **Settings → Plugins → Tether → ⋯ → Settings**. |

`--resume` keeps the view's draft and conflict base. Checked local listeners need no reader cookie. On unchecked listeners, a missing, wrong or revoked cookie requires an authorized reopen through Folio or the CLI. Retry never grants access on its own.

## Service lifecycle

- `tether` or `tether folio` starts the service, and from a cmux terminal it also attaches cmux; only cmux terminals carry cmux's authority.
- `tether daemon stop` or **Quit Tether** in Folio stops the service and bridges until an explicit start or document/Folio operation, or the next login. Status checks, background plugin reconnects and shell attachment leave it stopped. A start refused because your data needs [conversion](convert-store.md) leaves it stopped too.
- Background plugin reconnects and shell attachment never recreate a profile whose folder is missing; `tether` creates it.
- **Restart service** keeps the cmux bridge available through the service gap. Mounted readers retain their editor and unsaved work.
- The cmux bridge exits when cmux quits or relaunches, or after five minutes of failed reconnect attempts (10–60 second backoff), and logs why in `cmux-bridge.log` in the runtime directory.

## Activate cmux attachment separately

A code update alone does not provision a shell hook. `tether cmux status` reports shell wiring and current bridge readiness. The bridge records attachment and connection failures in `cmux-bridge.log`; it does not log cookies, capabilities, page contents or document paths.

For a source checkout or a cmux-only installation, use `tether cmux setup` with the user's permission to configure shell startup. This writes the profile's `cmux-startup.sh` and wires regular shell startup files; it does not register a login service or start/restart Tether. Use `--no-shell` to write only the hook and return the source line for managed dotfiles. Existing opt-outs are preserved. Source the returned hook in an existing cmux terminal to activate that shell immediately; subsequent terminals load it automatically once the source line is installed.

A restored terminal does not attach anything unless its shell actually sources this hook. If the daemon is deliberately stopped, automatic attachment leaves it stopped. Readers load independently of the bridge. On unchecked listeners, a missing or invalid scoped cookie requires an authorized reopen; the bridge cannot recreate access.

## Login startup

A packaged installation's setup registers a per-user LaunchAgent; `tether startup enable` does the same alone (safe to repeat). It starts the service once per login, follows the `current` release across updates, and never retries a failed start. It doesn't touch shell startup files: cmux attachment is the separate, explicit `tether cmux setup` above. The hook stores no credentials.

A new or restored cmux terminal supplies fresh authority at shell startup; later prompts are a fallback. An existing bridge reconnects after temporary socket loss and service replacement without a prompt. A browser-only restored layout cannot supply fresh authority: cmux's documented [session restoration](https://cmux.com/docs/session-restore) restores terminal processes, and its [shell integration](https://github.com/manaflow-ai/cmux/blob/main/Resources/shell-integration/cmux-bash-integration.bash) supplies the inherited capability. No supported app-start capability callback was found. Open a cmux terminal in that case; no recurring command is needed once wiring is active.

If `startup status` reports `login_job_not_loaded`, the user must allow "tether" (older installations may still show the Bun runtime's developer) in **System Settings > General > Login Items & Extensions > Allow in the Background**.

`tether startup disable` unregisters the app-owned service before removing its bundle and any cmux hook. An update leaves it off; `tether setup`, run on purpose, turns it back on. If the CLI is broken, run the service bundle’s `Contents/MacOS/tether --service LABEL.plist unregister`, using the bundle and label shown by `startup status`; preserve the bundle if unregister fails. Legacy jobs are migrated by installer upgrades, except those disabled in System Settings.

## Saved views

Saved views do not expire. A view holds its document's ID, so it keeps working after a restart or after `tether document move`; Tether keeps no per-tab record in memory. Drafts, conflict bases, positions, zoom and table layouts survive service restarts. A draft that may predate its document being pointed at a different file (Folio's Locate), including one saved by a release before this one, reopens held for review rather than saving into that file; a draft made before a move recovers as usual. Reloading a destroyed renderer restores persisted state; it cannot preserve an editor object or edits that were never saved as a draft.

Readers and Folio show “Reconnecting to Tether” only when Tether can't be reached, and retry that automatically while visible. Returning to a pane or restoring the network retries immediately; a visible pane already backing off may take up to 30 seconds. Use **Retry** to try immediately. A lost-access message requires reopening through an authorized Folio or CLI operation.

When Tether is reachable but can't read the file, the reader says what happened: the file is missing from its saved location, can't be read for lack of permission, no longer a file, or too large. It offers **Retry** and **Show in Folder**, which shows the file, or the nearest folder that still exists. While the reader is open, Tether watches the file's folder, so the message clears by itself once the file can be read again, as when a Git checkout recreates its folder; **Retry** checks at once. Any other failure shows its message with **Reload**. A save whose answer was lost is checked against the file before you are asked to retry it.

If another application occupies the saved listener port, `tether daemon status` reports the collision and verified successor address. Old tabs cannot discover that address automatically; reopen explicitly through Tether, using `--resume` to retain a reader's saved state.

## Back up and restore

A backup holds the complete private history: comments, replies, resolved threads, Folio entries, drafts and preferences. Stop the service first:

```sh
tether daemon stop
tether backup --output /absolute/path/to/new-backup-directory
```

The backup is private; it contains conversations and drafts. It writes its checksum manifest last, so an interrupted backup isn't treated as complete. It leaves out your Markdown files, customized skills, skill update registrations, login startup and browser cookies. It keeps the Markdown files in Tether's own documents folder, such as the guide, and restore writes them back. After restoring, run setup to re-register skills and recreate the guide's banner, enable login startup again if wanted, and reopen documents; unchecked listeners also issue new cookies.

Restore into a new directory and run Tether against it, as two separate commands:

```sh
tether restore --source /absolute/path/to/backup --directory /absolute/path/to/restored-config
TETHER_CONFIG_DIR=/absolute/path/to/restored-config TETHER_RUNTIME_DIR=/absolute/path/to/new-runtime tether
```

Restore never overwrites existing state. Conversations still point to their original Markdown paths; use Folio's **Locate file** for moved files. Have the user check the restored data before making it their default.

Data and backups from Tether 0.1.5 and earlier are in an older form. Tether refuses them, and its message gives the one command that converts them. For a backup, run that command, then restore the converted copy.

A backup made before the data conversion can be restored only by the version that made it; see [Converting data after an upgrade](convert-store.md).
