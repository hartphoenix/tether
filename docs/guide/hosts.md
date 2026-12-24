# Host setup

[Documentation](../README.md) · [Recovery](recovery.md)

A **host** is the app on your Mac that displays Tether's reader and Folio. Tether supports Paseo, cmux and a separate browser.

* [Paseo](#paseo)
* [cmux](#cmux)
* [Separate browser](#separate-browser)
* [Go delivery](#go-delivery)
* [Compatibility limits](#compatibility-limits)

Setup chooses the host. `tether setup --host auto` uses the supported terminal you run it from: Paseo when its Tether plugin is connected, then cmux, and otherwise a separate browser. `tether setup --host browser` always uses a separate browser. To name a terminal, use `--host cmux`. Inside Paseo, the Tether plugin selects the `paseo` host itself. Hosts running under the same macOS account and Tether profile share your documents and conversations.

## Paseo

[Paseo](https://paseo.sh) is a desktop app for coding agents. Tether's Paseo plugin puts Folio in each workspace's sidebar, opens documents in Tether panels, lets you annotate agent chats, and shares themes with Paseo. The installer adds it when it finds Paseo running; if Paseo wasn't running, or you install it later, open Paseo and run `tether setup`. [Tether in Paseo](paseo.md) covers setup and use.

## cmux

Tether requires cmux 0.64.22 or later. The cmux Dock keeps Folio a hotkey away, so you can open documents in any workspace without cluttering your screen. Enable the Dock in **cmux Settings > Beta Features > Dock**; `⌘-⌥-B` then shows and hides it.

From a cmux terminal, you or your agent can run:

```sh
tether open /absolute/path/to/document.md
tether open /absolute/path/to/another.md --no-focus
tether folio
tether cmux status
```

`tether open` puts the document in a shared Tether pane beside the surface you ran it from, and each additional document opens as a new tab in that pane. A document opened from Folio goes to a Tether pane in the focused workspace, preferring the active one; if the workspace has none, Tether splits the focused or most recently active main pane. Links to local Markdown open in the reader's current pane. cmux opens other local files with its native file handling and website links in its browser.

Tether doesn't change cmux's key bindings or settings. See [cmux keyboard shortcuts](https://cmux.com/docs/keyboard-shortcuts) for sidebar, workspace and pane controls.

## Separate browser

To use Tether from another terminal or agent environment, or in your own browser, run these commands one at a time:

```sh
tether open /absolute/path/to/document.md --host browser
tether folio --host browser
```

Tether starts its local service if it isn't running and opens your default browser. You can bookmark the pages once they load; they survive service restarts. If a bookmark stops working, Tether has probably moved to a new port. Run the commands again. To keep a reader's saved state, add `--resume VIEW_ID` to the `open` command, with `VIEW_ID` from the old tab's `/s/<view-id>/` URL; see [saved views](recovery.md#saved-views). A browser can't place panes or manage focus the way the terminal hosts do.

## Go delivery

Each agent working on a document gets a **Go** button at the bottom of the threads drawer. How a press reaches the agent depends on where the agent runs:

| Agent runs in | Delivery |
| --- | --- |
| Paseo | The Tether Paseo plugin sends the press into the agent's session. The plugin must be connected. |
| cmux 0.65.2 or later | cmux delivers the press to Claude Code or Codex without typing into the terminal, except to an embedded Codex, which gets one line typed at an empty prompt. |
| Other terminals and older cmux | The agent receives presses by keeping `tether wait` running. |

Any press cmux can't deliver waits for `tether wait`. The [CLI reference](../reference/cli.md#delivery) gives the exact conditions.

Right-click a Go button or its role label for **Go** (or **Cancel queued turn** while a press is held), **Add another agent**, **Rename agent…**, **Remove agent** and **Copy role takeover prompt**; Paseo and cmux add **Go to agent chat**. **Add another agent** copies a prompt that gives the agent you paste it into its own Go button on the document; in Paseo it can also deliver the prompt to an agent you choose. **Remove agent** removes the agent's Go button from this document. [Tether in Paseo](paseo.md#go) describes each item.

A press is always accepted. If the agent is in the middle of a turn, Paseo steers the turn. For an agent in cmux, Tether holds the press until cmux reports the agent idle with no dialog open; a later press replaces one still held. For a Codex agent whose prompt has text you haven't sent, clicking Go opens an alert, apart from the Go menu: «The agent's chat window has unsent text in the input field. Double-click Go to send it.», with a **Cancel** button and, where the agent's chat can be shown, **Go to agent chat**, which brings the agent's terminal to the front. Right-click still opens the Go menu. Double-clicking Go types the Go after your text and sends both as one message. A Go carries every note the agent hasn't handled, with its passage, and the lines others changed in the document since the agent last acknowledged it (see [Changes](../reference/protocol.md#changes)), so the agent can answer without reading the document first; a press typed into a cmux terminal carries only the document's ID.

To tell the agent something about the whole document for this turn, use the small «+» (**Add note**) at the bottom right of the Go button in the threads drawer. It opens the note window; **Note + Go**, or ⌘↩, presses Go with your text, which reaches the agent at the top of the Go. Tether keeps the text with that Go only; it doesn't become a thread. If that Go fails before the agent receives it, or a later press replaces it, your next press carries the note too, so nothing you wrote is lost.

The button shows the Go's progress by its shape. A turning ring means a Go is underway, from your press until the host reports the agent's turn finished; it doesn't mean the requested work is done. A still, dotted ring means the agent is busy with a turn of its own. A red ring with a mark at its bottom left means the last Go failed; hover over the button to read why, and press again to retry.

## Compatibility limits

Tether checks each host's minimum version and never refuses a later one. A later host release can still break an integration. The Paseo plugin is tested with Paseo 0.18.2, 0.19.1, 0.20.2, 0.22.2 and 0.22.4, and it needs Paseo 0.16.0 or later; see [Tether in Paseo](paseo.md#compatibility).

When you request something your host doesn't support, Tether reports it instead of switching to a browser. To find what failed, run `tether doctor` and the host's status command: `tether paseo status` or `tether cmux status`. [Recovery](recovery.md) covers relaunching and reconnecting saved views.
