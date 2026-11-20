import { reconcileBundle, bundleReport } from "../src/cli/bundle";
import { resolveConfig } from "../src/server/config";

// Older installers call this filename. Refresh Tether's own plugin files and guide after installation.
// Maintenance must not turn an already installed update into a failure.
try {
  const { outcomes } = await reconcileBundle(resolveConfig(), "update");
  const notable = outcomes.filter(outcome => outcome.state === "changed" || outcome.state === "failed");
  if (notable.length) for (const line of bundleReport(notable)) console.log(line);
} catch (cause) { console.log(`Tether was installed, but its plugin update needs attention: ${(cause as Error).message}`); }
