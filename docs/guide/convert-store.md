# Converting Tether's data after an upgrade

This page is for an agent helping someone upgrade Tether, and for the person.

This version of Tether stores its private data in a new form. The first time it starts on data from an earlier version, it stops and prints one command. That command converts the data once. It converts data from Tether 0.1.5 and earlier, and from the first rebuilt version. Your Markdown files are not read or changed by it.

1. Quit Tether: `tether daemon stop`.
2. Run the command Tether printed, exactly as printed.
3. Read its output, one JSON object.
   - `"ok": true`: the conversion is done. Start Tether.
   - `"ok": false`: nothing was replaced. Tell the person the `error`, and the `unknown` list or the `counts` that differ. Do not edit the database or retry with other options.

Before converting, the command saves a backup beside the data folder, in a folder whose name begins with `backup-before-conversion-`. To return to the earlier version of Tether, install that version and restore this backup with its `tether restore`.
