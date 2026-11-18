import { reconcileBundle, bundleReport } from "../src/cli/bundle";
import { updateAgentSkills } from "../src/cli/agent-skills";
import { resolveConfig } from "../src/server/config";

// Runs after every package installation, under this name because older installers call it.
// Maintenance must not turn an already installed update into a failure.
try {
  for (const warning of await updateAgentSkills(resolveConfig())) console.log(warning);
} catch (cause) {
  console.log(`Tether was installed, but its agent skill update needs attention: ${(cause as Error).message}`);
}

// An update restores only what Tether owns; it never connects a host the person did not set up.
try {
  const { outcomes } = await reconcileBundle(resolveConfig(), "update");
  const notable = outcomes.filter(outcome => outcome.state === "changed" || outcome.state === "failed");
  if (notable.length) for (const line of bundleReport(notable)) console.log(line);
} catch (cause) { console.log(`Tether was installed, but its plugin update needs attention: ${(cause as Error).message}`); }
