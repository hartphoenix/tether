# Notes on images and diagrams

Choose **Add note** in an image or Mermaid diagram’s hover controls to open the viewer in region-selection mode, then drag a rectangle; in a diagram you can also tap an element. You can also choose **Add note** inside the viewer. Write your note in the viewer and submit it. Tether saves the clean visual and the selection together in private review storage; the Markdown file stays unchanged.

Escape cancels a selection before closing the viewer. Cancelling or failing to save preserves the existing thread. If the document or visual changes while you compose, cancel and select again. Pending document edits must save successfully before selection begins.

Each saved region appears as a translucent rectangle in the theme's annotation color, with a badge counting the initial note and its replies. Clicking it opens that thread. Regions appear in the reader and expanded viewer. The viewer’s drawer contains only threads attached to that image or diagram, with the selected thread expanded. Click a card to expand or collapse it; **Hide threads** closes the drawer. Threads use the usual reply, resolve and reopen controls. Resolving a thread hides its card and region unless resolved threads are included in the document drawer. Closing the viewer also closes its drawer.

When the visual changes, a badge above its block provides access to earlier notes. The thread's card says «The saved region no longer matches this visual.» and offers **Reselect**, and in the viewer the selection button becomes **Reselect**. For unchanged visuals, **Reselect** is available while editing a note. Reselecting keeps the thread, its messages, resolution state and previous anchors. Missing or ambiguous blocks remain in the orphaned-thread list; agents can retrieve their saved evidence with the CLI below.

For an orphaned text thread, choose **Reselect text**, then select a nonempty passage in the same document. Escape or clicking the active button cancels reattachment.

## Capture availability

Local images, directly exportable remote images and Mermaid diagrams support region notes. Remote images try a CORS-approved load when first displayed. If that fails, ordinary image viewing remains available, but browser security may prevent region capture. Tether reports that limitation in the viewer before submission. Adding a note never retries the remote image through a proxy, screenshot or screen-sharing prompt.

Capture is limited to 4096 pixels on either side, 8 million pixels in total and an 8 MiB PNG. Oversized images remain viewable. Mermaid exports include computed styles and embedded web fonts; inaccessible fonts and diagrams containing embedded images or HTML cannot be captured. Selection is designed for desktop Chromium and WebKit; touch interaction has not been validated.

## Agent inspection

An agent's `review` marks a note on an image or diagram with `visual`. Its `thread` returns `image`, the absolute path of a PNG with the note's region numbered on it, alongside the other notes on the same picture. **Load that path with the agent's image tool**: JSON containing a filename does not itself show the image to the agent. A note whose saved picture is missing reads without `image`.

Evidence remains available after the viewer closes or the service restarts. A known source change is reported as stale, separately from a missing block.

Tether writes review packages as version 3. A package containing visual notes or reattachment history retains referenced evidence and the history of exported open threads. Packages from earlier versions of Tether (versions 1 and 2) still import; earlier versions of Tether reject version 3.
