# Folio and sharing

[Documentation](../README.md) · [Host setup](hosts.md)

Folio is Tether's document organizer. It keeps active projects together and shows which documents have open conversations. Run `tether folio` to open it, or use your host's shortcut: the Tether button in Paseo, the Dock in cmux (`⌘-⌥-B`). [Host setup](hosts.md) describes each one.

## Toolbar

* **Active** lists ongoing work, and **Archive** holds documents you've finished with. Clicking an archived document asks whether to restore it to Active.
* **Filter** (funnel icon) shows and hides the filter field. Text typed there narrows the list, and return saves it as a filter you can turn on and off. Filters match each document's path and its title (its first heading at the highest level it uses, or its file name when it has none). A project folder's name makes a useful filter.
* **View options** (arrow with lines icon) orders documents by when they were opened, modified, added to Folio or created, by recent conversation activity, or by name. It can also group them by directory or Git repository. Its **Open threads** toggle lists only the documents that need your attention.
* **Folio menu** (three lines icon) has **Select documents**, **Add new markdown**, **Import annotations**, **Check for updates** (in a managed installation) and **Settings**, along with **Restart service** and **Quit Tether**.

**Select documents** lets you pin, archive, restore or export several documents at once. **Add new markdown** picks existing Markdown files to add to Folio; it creates no file. It appears where the host can show a file picker.

## Settings

**Interface scale** sizes the application controls, and **Note text size** sets the size of conversation text, starting at 16px. Both apply to every reader in the current Tether profile; a reader's **Zoom** menu in its toolbar has the same two controls, as **Interface scale** and **Note text**. **Default document zoom** sets the scale for newly opened documents.

Under **Archive**, **Keep archived conversations** defaults to **Forever**. You can instead choose **For a set number of days** or **Delete immediately**. When an archived entry expires, Tether deletes its conversation and recovery data and leaves the Markdown file alone. Restoring a document to Active cancels its expiry.

Each setting can be changed once Tether has said its current value. The archive setting arrives with the list of documents, so while that list is slow, the other settings can be changed and saved without it.

## Document actions

Right-click a document in Folio for these actions:

* **Pin** keeps the document at the top of the list.
* **Copy file path**, **Reveal in Finder** (on macOS) and **Open in Default App** work with the Markdown file.
* **Export with annotations** creates a `.tether` package; see [Sharing](#sharing).
* **Archive** moves the document to Archive, and **Restore to active** brings it back.
* **Remove from Folio** appears for documents without a conversation and removes their entry.
* **Delete conversation** permanently deletes the document's threads and leaves the Markdown file alone.
* **Move file to Trash** moves the Markdown file to the macOS Trash and archives its Folio entry, so the conversation follows your archive retention setting.
* **Locate file** appears when a document's file is gone from its saved location. Choose the file's new location to reconnect the conversation.

When a document's file has been moved, renamed or deleted outside Tether, Folio marks its row with a file and question mark and shows its title in red. Folio checks for the mark when you open it or return to it, and when it reconnects to Tether; a Folio left on screen doesn't notice a file moved outside Tether until then. Click the row to see the Markdown files nearby that may be the same document, closest match first. A bar beside each shows how much of the text Tether last read it shares; a full bar means the same text. Click one to reconnect the document's conversation, views and agents to that file. Tether never reconnects a document by itself. When the document has a conversation, **Locate file** below the list lets you choose any file instead.

An agent that moves an active document's file records the move with `tether moved`, and the conversation follows the file.

## Sharing

Tether stores notes apart from your Markdown files, so sharing a file alone doesn't share its conversation. **Export with annotations**, in the reader or Folio, creates a `.tether` package containing the document body and its open threads, with authors, timestamps and anchors. The package leaves out resolved and deleted threads, event history, drafts, acknowledgement cursors and absolute source paths.

To add a package from another machine or profile, choose **Import annotations** in the Folio menu and pick a destination directory. Tether won't overwrite existing files or conversations, and it adds imported documents to Active. If some items fail, fix their destinations and import the same package into the same directory again; Tether skips items it has already imported.

The [CLI reference](../reference/cli.md#folio-and-file-operations) lists command-line equivalents. To keep your complete private history, make a [backup](recovery.md#back-up-and-restore).
