# Tether in Paseo

[Documentation](../README.md) · [Host setup](hosts.md)

[Paseo](https://paseo.sh) is a desktop app for coding agents. Tether's Paseo plugin puts Folio in each workspace's sidebar, opens documents in Tether panels, lets you annotate agent chats, and shares themes with Paseo.

- [Install](#install)
- [Folio and documents](#folio-and-documents)
- [Go](#go)
- [Chat annotations](#chat-annotations)
- [Settings](#settings)
- [Compatibility](#compatibility)

## Install

Packaged Tether includes a compiled plugin tested with Paseo 0.18.2, 0.19.1, 0.20.2, 0.22.2 and 0.22.4. It needs Paseo 0.16.0 or later. The full Folio, reader panels and chat annotations need the Paseo desktop app, the Paseo daemon and Tether on the same Mac; Paseo's web and mobile clients show a basic document list.

The installer registers the bundled plugin with the local Paseo daemon when it finds Paseo, using the CLI inside the Paseo app if `paseo` isn't on your PATH. Paseo must be running: if it isn't, setup says so, and you open Paseo and run `tether setup` again. If you install Paseo later, open it, then run:

```sh
tether setup
```
 Setup refuses a Paseo older than 0.16.0 and says to update it. For any later version, it installs the plugin and notes when the version isn't a tested one. If you already have an unmanaged Tether plugin, setup keeps it and reports it for review.

Paseo plugins run trusted, unsandboxed code, so setup leaves Paseo's global plugin switch alone. Turn it on in **Settings → Plugins** when you're ready. Paseo 0.19 and later also ask once before running Tether's plugin in the app; choose **Allow**, or allow it later under **Settings → Plugins**. Until you do, Folio, Tether's panels and chat annotations don't appear, while Go still works. Disable other chat annotation plugins before using Tether's.

A Tether update reloads the plugin in a running Paseo, so it runs the new code; when Paseo isn't running, it loads the new code when it next starts. An update never turns on a disabled plugin. If Tether's panel misbehaves, reload the plugin in **Settings → Plugins**. `tether paseo status` reports whether the plugin is connected.

An agent that was open before setup doesn't have Tether's tools. Right-click its tab and choose **Reload agent** (in Paseo 0.18.2 and later), or start a new agent.

## Folio and documents

- **Folio.** Click the Tether button in a workspace header to open Folio in that workspace's sidebar. Each Paseo workspace has its own sidebar, so you add Folio once per workspace; after that, `⌘-E` shows and hides it. On desktop, Folio has its usual filters, sorting, menus, Active and Archive views, settings and theme, and it stays in sync across workspaces. If Tether is stopped, the Folio and readers say so and offer **Start Tether**; if Tether runs but doesn't answer, they offer **Restart Tether**. If the Folio can't load for another reason, Paseo shows a basic document list with **Retry full Folio**.
- **Documents.** Clicking a document in Folio opens it in a Tether panel: a Paseo tab named for the document, without an address bar or back and forward buttons. Links to local Markdown open more panels, and web links open in your default browser. To put a reader beside your work, split the pane before opening the document. Paseo keeps only the three most recently used tabs in each pane loaded, so an older reader reloads when you return to it and keeps your scroll position.
- **Agent documents.** When an agent runs `tether open` or `tether add` in a workspace, that workspace's Tether button shows the document's name, and clicking the button opens it. Agents never move your focus.
- **Focus mode.** With a reader focused, `⌘-⇧-F` hides the other panes and gives the threads drawer more room. Press it again to restore them.
- **Themes.** Once the plugin is installed, Paseo's **Appearance** settings list Tether Light, Tether Dark, Light Treason and Dark Academia; your current theme doesn't change. At the top of a reader's theme menu, choose how Tether and Paseo share a theme: **Set Paseo theme** applies the theme you pick in Tether to Paseo too, **Inherit Paseo theme** makes Tether follow your Paseo palette, and **Separate themes** keeps them apart. Picking a theme while inheriting returns to Set if you used it last, otherwise to Separate. If Tether can't reach Paseo's theme setting, Set instead updates a **Tether (follows reader)** theme; select it once in Paseo's Appearance settings.

## Go

An agent gets a Go button on a document by adding it, with `tether add FILE` or its `add` tool. Press its Go button to start its next turn on that document. If a press fails, the button turns red and its label says why until you press again. The Paseo daemon delivers the invitation even with the app closed; no agent watcher needs to stay running. Staged chat annotations go with the invitation, which appears as a Tether document chip in chat. A Go pressed with **Note + Go** shows your text in the chip, along with any note it carried from a Go that didn't arrive.

Right-click a Go button or its role label for its menu:

- **Go** presses it; while a press waits to be delivered, **Cancel queued turn** takes it back.
- **Go to agent chat** opens the agent's Paseo chat, when this workspace can reach it.
- **Add another agent** gives the document another Go button. Choose an agent from those on this document, elsewhere in your profile, or in this workspace, project or host, or **New agent in this workspace**; Paseo delivers the handoff and the agent runs `tether join`. **Copy prompt** copies the handoff for you to paste instead.
- **Rename agent…** changes the name Tether shows for the agent.
- **Remove agent** removes its Go button from this document.
- **Copy role takeover prompt** copies a prompt for a replacement agent.

Paste the takeover prompt into the replacement agent's chat; it runs `tether join`. Takeover transfers that identity on every document, preserving its name, icon, color and attribution. It redirects future presses and retires outstanding invitations, which aren't replayed; a note one carried rides on your next press. It does not stop work already running in the old session.

When a document has no assigned agent, click its empty Go placeholder to copy a prompt. The agent you paste it into runs `tether join` and names itself; Tether assigns its icon and color. The prompt refuses to fill a slot another agent has since occupied. Adding an additional role to an occupied document is separate from takeover.

A Go that arrives during a turn steers it, whatever Paseo's send setting. Subscriptions and accepted presses survive service restarts. The plugin reconnects automatically and resumes unsent work. When its answer about a send is lost, it looks the Go up in the agent's conversation: one that arrived is kept, one that provably didn't is sent once more, and otherwise the button shows that the Go failed. The button shows permission requests when attention is needed.

## Chat annotations

You can add notes to passages in an agent chat and send all your notes with your next message.

1. Select a passage in the chat and choose the **Add note** icon. (The **Copy** icon copies the passage without annotating it.)
2. Write your feedback, or leave it empty to send just the quote.
3. Choose **Add note**, click away or press Escape to save it. **Cancel** discards your edits.

Each saved passage gets a numbered badge. Click a badge or its highlight to edit that annotation. The **N annotations** pill above the composer lists them all; from there you can edit or delete one, or choose **Clear all**.

Send a message as usual, and your annotations go with it in the order you made them. To send only annotations, press Enter in an empty composer. Paseo's queue, steer and interrupt settings still apply. The sent message shows each quote, labeled with who said it, followed by your feedback, and you can select and annotate that text again for your next turn.

Queued annotations belong to that queued message; new annotations accompany your next send. Use Paseo’s queue edit control to revise the combined message. In Paseo 0.19 and later, Paseo holds the queue: Tether counts a queued message's annotations as sent once Paseo accepts it into the queue, and editing it returns the message, its notes as text, to the composer. Paseo presents send failures and its retry controls.

If notes cannot load, open the annotations pill and choose **Retry**. If Tether stops answering, the pill says so; click in the chat to try again. If notes could not be attached, use **Copy notes** there to include them yourself.

Unsent annotations stay saved until you send or delete them, including when you archive the chat.

## Settings

Open **Settings → Plugins → Tether → ⋯ → Settings**. The screen shows whether the plugin is connected and has these controls:

- **Header button** shows or hides the workspace Tether button.
- **Open documents in custom Tether panels** is on by default. If a Paseo update breaks panels, turn it off to open readers as browser tabs.
- **Tether command** and **Profile** choose the `tether` executable and profile the plugin uses. By default, the plugin finds `tether` on your PATH or in `~/.local/bin` and uses the profile Tether was set up with. Chat annotations are stored in that profile, so reload Paseo after changing it.

## Compatibility

Tether is tested with Paseo 0.18.2, 0.19.1, 0.20.2, 0.22.2 and 0.22.4: package and Go adapter runtime checks run against 0.18.2 and 0.19.1, and the checks against an installed Paseo app ran against 0.20.2, 0.22.2 and 0.22.4. Tether needs Paseo 0.16.0 or later, whose plugin subscriptions let the plugin push each change to Paseo's views instead of their asking; setup refuses anything older, and `tether doctor` reports it. Tether doesn't block later Paseo releases. Its embedded Folio, reader panels and chat annotations rely on parts of Paseo's desktop app outside the supported plugin API, so a later Paseo release can break them. If that happens, the basic document list still works, and turning off custom panels opens readers as browser tabs.
