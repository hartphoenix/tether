// The first start on a store from an earlier version converts it, with the standalone conversion's safety. After
// converting a store from a published 0.1 release in a packaged install, the service sets up Claude Code and Codex
// once, as a fresh install does, and reloads Tether's plugin in Paseo.
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { convertStore, failureReason, failureReport, type Progress } from "../../scripts/convert-store";
import { olderStoreFormat, StoreNeedsConversionError, type ConversionFailure } from "../storage/conversion";
import { bundleReport, reconcileBundle, reloadLine, type BundleOptions } from "../cli/bundle";
import { discoverHosts, type HostInventory } from "../cli/host-discovery";
import { reloadManagedPaseo } from "../cli/paseo-setup";
import type { TetherConfig } from "./config";

/** What the start did with an older store. `converted` waits for the setup that follows; `done` holds the report. */
export type StoreUpgrade =
  | { state: "converted"; at: string; backup: string; setup: boolean }
  | { state: "failed"; at: string } & ConversionFailure
  | { state: "done"; at: string; backup: string; report: string[] };

const recordPath = (config: TetherConfig) => join(config.configDir, "conversion.json");

export async function readStoreUpgrade(config: TetherConfig): Promise<StoreUpgrade | null> {
  try { return JSON.parse(await readFile(recordPath(config), "utf8")); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null; throw cause; }
}

async function writeStoreUpgrade(config: TetherConfig, record: StoreUpgrade): Promise<void> {
  const temporary = `${recordPath(config)}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, recordPath(config));
}

/**
 * Runs before the service opens its store. Every start runs under its launcher's startup lock (`ensureDaemon`,
 * `loginStart`, and 0.1.5's `ensureDaemon` when its updater hands over), so two starts never convert at once.
 * A failed conversion leaves the old store as it was and isn't retried: each attempt writes a full backup.
 */
export async function convertAtStart(config: TetherConfig): Promise<void> {
  const format = olderStoreFormat(config);
  const record = await readStoreUpgrade(config);
  if (format === null) {
    // Converted by hand since the failure.
    if (record?.state === "failed") await rm(recordPath(config), { force: true });
    return;
  }
  if (record?.state === "failed") throw new StoreNeedsConversionError({ config, failure: record });
  const progress: Progress = { step: "check" };
  try {
    const { backup } = await convertStore(config, progress, { startupLocked: true });
    // The update rule's one exception: a store from a published release before the rebuild gets the agent hosts set up.
    await writeStoreUpgrade(config, { state: "converted", at: new Date().toISOString(), backup, setup: format === 0 });
  } catch (cause) {
    const report = failureReport(cause, progress);
    const backup = (cause as { backup?: unknown } | null)?.backup;
    const failure: ConversionFailure = { reason: failureReason(report), backup: typeof backup === "string" ? backup : null };
    await writeStoreUpgrade(config, { state: "failed", at: new Date().toISOString(), ...failure });
    throw new StoreNeedsConversionError({ config, failure });
  }
}

export type FinishOptions = BundleOptions & { paseo?: () => Promise<HostInventory | undefined>; paseoHome?: string };

/** Runs once the service is ready, so its port can go into the plugins. Records what it did, for `tether doctor`. */
export async function finishStoreUpgrade(config: TetherConfig, port: number, options: FinishOptions = {}): Promise<void> {
  const record = await readStoreUpgrade(config);
  if (record?.state !== "converted") return;
  const report = [`Converted Tether's data from an earlier version. The backup made before converting is in ${record.backup}.`];
  // A source checkout never sets up hosts by itself: that would change a developer's own agent configuration.
  if (record.setup && process.env.TETHER_INSTALL_ROOT) {
    const skip = options.skip ?? process.env.TETHER_SETUP_SKIP?.split(",").filter(Boolean);
    const outcomes = [];
    for (const agentHost of ["claude", "codex"] as const) outcomes.push(...(await reconcileBundle(config, "setup", { ...options, skip, port, agentHost })).outcomes);
    report.push(...bundleReport(outcomes));
    report.push(skip?.includes("paseo_plugin") ? "Paseo: skipped, as TETHER_SETUP_SKIP asks."
      : await reloadManagedPaseo(await (options.paseo ?? (async () => (await discoverHosts()).find(host => host.id === "paseo")))(), { home: options.paseoHome })
        .catch(cause => `Paseo: couldn't reload Tether's plugin (${(cause as Error).message}). Reload it in Paseo's Settings → Plugins.`));
    report.push(reloadLine);
  }
  await writeStoreUpgrade(config, { state: "done", at: new Date().toISOString(), backup: record.backup, report });
}
