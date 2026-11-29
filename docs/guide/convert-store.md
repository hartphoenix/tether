# Converting Tether's data after an upgrade

This page is for an agent helping someone upgrade Tether, and for the person.

This version of Tether stores its private data in a new form. The first time it starts on data from an earlier version, it stops and prints one command. That command converts the data once. It converts data from Tether 0.1.5 and earlier, and from the earlier rebuilt versions. It also renames what earlier versions stored as comments to notes, and checks every renamed note against the backup before replacing anything. Your Markdown files are not read or changed by it.

The conversion also drops stored versions of documents that no one will compare against again, by the rule Tether now follows: it keeps each document's versions from the oldest one you or an agent last read, one per run of saves by the same author, plus any version something still points at and any save that reformatted the text before it. It checks what it kept against that rule before replacing anything, and writes the data compactly, so the folder can shrink.

1. Quit Tether: `tether daemon stop`.
2. Run the command Tether printed, exactly as printed.
3. Read its output, one JSON object.
   - `"ok": true`: the conversion is done. `versions` and `size` say how many stored versions and bytes it had before and after; `renamed` counts the events by type before and after, and whether the converted data's note text size preference was renamed; if the live preferences file could not be updated, a note says so and what to do. Start Tether.
   - `"ok": false`: nothing was replaced. Tell the person the `error`, and the `unknown` list, the `counts` that differ, or the versions `missing`, `unexpected` or `changed`. Do not edit the database or retry with other options.

The conversion expects Tether to be stopped and nothing else to have its data open. It refuses, and replaces nothing, when it sees Tether's data written while it works; what was written then is kept beside the data, under the name the message gives. A program outside Tether that keeps the data open and writes to it during the conversion is outside what it can detect.

Before converting, the command saves a backup beside the data folder, in a folder whose name begins with `backup-before-conversion-`. To return to the earlier version of Tether, install that version and restore this backup with its `tether restore`.
