import { reconcileBundle, bundleReport, reloadLine } from "../src/cli/bundle";
import { resolveConfig } from "../src/server/config";
import { olderStoreFormat } from "../src/storage/conversion";
import { reloadForUpdate } from "../src/cli/paseo-setup";

// Older installers call this filename. Refresh Tether's own plugin files and guide after installation.
// Maintenance must not turn an already installed update into a failure.
try {
  const config = resolveConfig();
  const { outcomes } = await reconcileBundle(config, "update");
  const notable = outcomes.filter(outcome => outcome.state === "changed" || outcome.state === "failed");
  if (notable.length) for (const line of bundleReport(notable)) console.log(line);
  // The update's report: what the first start of this release will do with data from an earlier one.
  const format = olderStoreFormat(config);
  if (format !== null) console.log(format === 0
    ? `Tether converts its data from the earlier version when it next starts, then sets up Claude Code and Codex and reloads its plugin in Paseo. tether doctor reports what it did. ${reloadLine}`
    : "Tether converts its data from the earlier version when it next starts. tether doctor reports what it did.");
  // Every update reloads the Paseo plugin Tether added, so Paseo runs the new code. The update from 0.1.5 or earlier
  // reloads it on its first start instead, after setting up the agent hosts.
  const reload = format === 0 ? null : await reloadForUpdate(config, { skip: process.env.TETHER_SETUP_SKIP?.split(",").filter(Boolean) });
  if (reload) console.log(reload);
} catch (cause) { console.log(`Tether was installed, but its plugin update needs attention: ${(cause as Error).message}`); }
