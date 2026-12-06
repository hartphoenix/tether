// The notice the reader and the Folio show when a setup step after a conversion failed (see store-upgrade.ts).
import { pastableCommand } from "./command";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readStoreUpgrade, writeStoreUpgrade, type StoreUpgrade } from "../storage/conversion";
import { runtimeRoot } from "../runtime-paths";
import type { TetherConfig } from "./config";

export type SetupNotice = { summary: string; backup: string; prompt: string };
const hostNames = { claude: "Claude Code", codex: "Codex", paseo: "Paseo" } as const;
const tilde = (path: string) => path.startsWith(homedir() + "/") ? "~" + path.slice(homedir().length) : path;
const and = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** The reader's notice after a setup step failed, until the user dismisses it: what failed, what's safe, and a prompt for their agent. */
export function setupNotice(record: StoreUpgrade | null, version: string | null): SetupNotice | null {
  if (record?.state !== "done" || !record.failures?.length || record.dismissed) return null;
  const { failures, backup } = record;
  const hosts = failures.filter(failure => failure.host !== "paseo"), paseo = failures.some(failure => failure.host === "paseo");
  const action = failures.length > 1 ? `finish setting up ${and(failures.map(failure => hostNames[failure.host]))}`
    : paseo ? "reload its plugin in Paseo" : `add its plugin to ${hostNames[hosts[0]!.host]}`;
  // `current` is the installer's link to the running release, so the path stays valid after later updates.
  const root = runtimeRoot();
  const guides = process.env.TETHER_INSTALL_ROOT ? join(dirname(dirname(root)), "current/docs/guide") : join(root, "docs/guide");
  const read = [...hosts.length ? ["agent-setup.md"] : [], ...paseo ? ["paseo.md"] : []].map(name => tilde(join(guides, name)));
  // The agent runs these in a shell where `tether` may not be on PATH: the full path always works.
  const fix = [...hosts.length ? [`run \`${pastableCommand("setup")}\``] : [], ...paseo ? ["reload Tether's plugin in Paseo"] : []].join(", then ");
  const prompt = `Tether updated${version ? ` to ${version}` : ""} and converted its data from the earlier version. It then tried to ${action}, which failed:

${failures.map(failure => failure.message).join("\n")}

Tether and my documents work. The conversion's backup is in ${tilde(backup)}; don't delete it, and don't run the conversion again.

Read ${and(read)}, then ${fix}.

You're done when \`${pastableCommand("doctor")}\` says everything Tether installs is in place.`;
  return { summary: `Tether updated, but couldn't ${action}.`, backup: tilde(backup), prompt };
}

/** The user dismissed the notice: it never shows again for this update. */
export async function dismissSetupNotice(config: TetherConfig): Promise<void> {
  const record = await readStoreUpgrade(config);
  if (record?.state === "done" && record.failures?.length) await writeStoreUpgrade(config, { ...record, dismissed: true });
}
