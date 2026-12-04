# Installation and updates

[Documentation](../README.md) · [Recovery and backups](recovery.md)

To install the macOS package, follow [Install](../../README.md#install).

## How installation works

The download script detects your Mac's architecture and fetches the release archive over HTTPS. It checks the archive against the SHA-256 hash embedded in the script, then runs the packaged installer. A first installation trusts the official HTTPS source; later updates verify signed metadata against the public trust material the first installation put in place.

The installer puts versioned releases in `~/.local/share/tether` and the `tether` command in `~/.local/bin`. To use other locations, set `TETHER_INSTALL_DIR` and `TETHER_BIN_DIR` to absolute paths. The installer preserves other commands and never changes shell profiles; `tether cmux setup`, run on purpose, adds cmux's attachment hook to supported shell startup files. If `~/.local/bin` isn't on your PATH, it prints the line to add. It keeps temporary download files and older release directories for recovery.

A first installation then runs `tether setup`, which installs the rest of the bundle with no question: the login item, Tether's plugin in each agent host it finds ([agent setup](agent-setup.md)), Tether's plugin in Paseo when Paseo is running, and the getting-started guide. The installer's last lines list what setup installed, what it changed outside Tether's folders and what failed, and then it opens the guide. To skip opening the guide, save the official release's `install.sh` and run `bash install.sh --no-open`.

Setup itself opens nothing, and running it again repairs whatever `tether doctor` reports. Updates need no account or mailing-list registration.

## Updates

In a packaged installation, choose **Check for updates** from the Folio menu or run `tether update --check`. When an update is available, a package icon with a notification dot appears in the middle of the reader and Folio toolbars. Click it for the update controls: **Release Notes** opens the notes in a new tab, **Install** applies the update, and **Dismiss** hides the notice. A manual check always reports its result. If background checks keep failing for two days, a notice explains why and offers **Check now**.

An installation without publisher trust material, such as a local candidate build, can't check for updates; reinstall a published release to get them. Source checkouts update through Git.

Before installing, an update backs up your private state; afterward, it restarts the Tether service. Save your work before quitting a host. Open readers reconnect without reloading, and Folio reloads once the update succeeds. The first reader or Folio view to load the new version opens its release notes in a new tab. If a view won't reconnect, run `tether doctor`.

To update from the terminal, save your edits, then run these commands one at a time:

```sh
tether daemon stop
tether update
tether
```

The update saves its backup beside the configuration directory, verifies the signed metadata and the archive, and then runs the installer. If the download or verification is interrupted, your current installation stays in place. If an upgrade fails, keep the backup and the old release files. Don't run an older `tether` against a database that a newer version has upgraded unless you have a tested way to restore it.

An update rewrites only Tether's own files: the plugin's files and skills, the port and an unedited guide. It never connects an agent host you didn't set up, turns on a plugin you turned off, puts back a permission rule you removed, or adds a login item; run `tether setup` to do those. The one exception is the update from Tether 0.1.5 or earlier, which sets up Claude Code and Codex once ([below](#updating-from-tether-015-or-earlier)). An update reloads Tether's plugin in Paseo when Paseo is running and the plugin is on; otherwise Paseo loads the new code when it next starts. If Tether's panel in Paseo misbehaves after an update, reload the plugin in Paseo's **Settings → Plugins**.

### Updating from Tether 0.1.5 or earlier

This version stores its private data in a new form. The first start after the update converts the data once, whatever starts Tether: the update itself, a `tether` command or the login item. It saves a backup first, beside the configuration directory, in a folder whose name begins with `backup-before-conversion-`, and checks the converted data against it before replacing anything.

If the conversion fails, or is stopped before it finishes (a start that takes too long is stopped), your data stays as it was and Tether doesn't start. The message says what failed, where the backup is, and the one command that converts the data by hand; later starts give the same message until you run it. See [Converting data after an upgrade](convert-store.md).

After converting, a packaged installation runs setup once, for this update only: it puts Tether's plugin, skills and permission rule into Claude Code and Codex where they are installed, as a first installation does. It then reloads Tether's plugin in Paseo if Paseo is running, and says so if it isn't. `tether doctor` reports what it did. If that first start happens in the background, from the login item or Paseo, and finds neither Claude Code nor Codex, setup waits until Tether next starts where it can find one, such as from a terminal. If adding the plugin to Claude Code or Codex fails, or reloading it in a running Paseo fails, the reader and the Folio show a notice at the top right: what failed, where the backup is, and a prompt to copy to your coding agent. Close it with ×; it doesn't come back. Start new Claude Code and Codex sessions to use Tether's tools; a session that was already open doesn't have them.

## Uninstall

Quit Tether with `tether daemon stop`, then run `tether uninstall --confirm`. It removes the login item, the `tether` command links, the Claude Code and Codex plugins and the Claude Code permission rule that setup recorded, the packaged Paseo plugin registration that Tether manages and any legacy Wave widgets, and moves the current-release pointer aside. Setup records each change before making it, so uninstall also removes what an interrupted installation left. If a command link now points somewhere else, uninstall leaves it alone, removes everything else and names the link. If Claude Code or Codex is no longer on PATH, uninstall removes everything else and names the commands that remove Tether's plugin from that host. If Paseo isn't running, uninstall removes everything else and names the Paseo command that removes Tether's plugin once Paseo is open. Your versioned releases, skills copied into a skills directory, Markdown files and private data stay in place, and reinstalling restores the command launchers.

## Verify an archive independently

Get the archive's hash from the publisher through a separate, authenticated channel; a checksum from the same download source doesn't authenticate anything. Compare it with the output of `shasum -a 256` before unpacking the archive. Then run the unpacked installer, as a single command:

```sh
bash /path/to/unpacked-tether/install.sh --archive /path/to/release.tar.gz --sha256 PUBLISHER_CONFIRMED_SHA256
```
