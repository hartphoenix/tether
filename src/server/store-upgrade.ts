// The first start on a store from an earlier version converts it, with the standalone conversion's safety. After
// converting a store from a published 0.1 release in a packaged install, the service sets up Claude Code and Codex
// once, as a fresh install does, and reloads Tether's plugin in Paseo.
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { conversionLeftovers, convertStore, failureReason, failureReport, storeIntact, type Progress } from "../../scripts/convert-store";
import { olderStoreFormat, readStoreUpgrade, StoreNeedsConversionError, writeStoreUpgrade, type ConversionFailure, type SetupFailure } from "../storage/conversion";
import { bundleReport, reconcileBundle, reloadLine } from "../cli/bundle";
import { discoverHosts } from "../cli/host-discovery";
import { reloadManagedPaseo } from "../cli/paseo-setup";
import type { TetherConfig } from "./config";

/**
 * Runs before the service opens its store. Every start runs under its launcher's startup lock (`ensureDaemon`,
 * `loginStart`, and 0.1.5's `ensureDaemon` when its updater hands over), so two starts never convert at once.
 * A failed conversion leaves the old store as it was and isn't retried: each attempt writes a full backup. Nor is
 * one a launcher stopped: it leaves `converting` behind, and the conversion command finishes the job.
 */
export async function convertAtStart(config: TetherConfig): Promise<void> {
  const record = await readStoreUpgrade(config);
  const leftovers = conversionLeftovers(config.configDir);
  // Undefined when the store can't be opened read-only and an interrupted conversion left it: its WAL may be moved
  // aside, so only the conversion command may open it. Without leftovers, a WAL store whose WAL is missing opens
  // read-write, as the store's own open would.
  let format: number | null | undefined;
  try { format = olderStoreFormat(config); }
  catch { format = leftovers.length || record?.state === "converting" ? undefined : olderStoreFormat(config, { readWrite: true }); }
  if (record?.state === "converting") {
    // A start stopped while converting, as a launcher stops one that outlasts its deadline.
    const backup = latestBackup(config, record.at);
    if (format !== null) return refuse(config, { reason: "An earlier start stopped before the conversion finished, perhaps because it took longer than a start may.", backup });
    // It stopped after the converted store was in place: the setup that follows still runs.
    await writeStoreUpgrade(config, { state: "converted", at: new Date().toISOString(), backup: backup ?? "", setup: record.setup,
      ...(leftovers.length ? { notes: leftovers.map(name => `Conversion cleanup left ${name}.`) } : {}) });
    return;
  }
  // Never open a store an interrupted conversion left: the conversion command puts it back first.
  if (format === undefined) return refuse(config, { reason: "An earlier conversion was interrupted, and its files are still in the data folder.", backup: null });
  if (format === null) {
    // Converted by hand since the failure.
    if (record?.state === "failed") await writeStoreUpgrade(config, null);
    return;
  }
  if (record?.state === "failed") throw new StoreNeedsConversionError({ config, failure: record });
  // The update rule's one exception: a store from a published release before the rebuild gets the agent hosts set up.
  const setup = format === 0;
  await writeStoreUpgrade(config, { state: "converting", at: new Date().toISOString(), setup });
  const progress: Progress = { step: "check" };
  let result: Awaited<ReturnType<typeof convertStore>>;
  try { result = await convertStore(config, progress, { startupLocked: true }); }
  catch (cause) {
    const report = failureReport(cause, progress);
    const backup = (cause as { backup?: unknown } | null)?.backup;
    return refuse(config, { reason: failureReason(report), backup: typeof backup === "string" ? backup : null, intact: storeIntact(report) });
  }
  // Outside the try: once the store is converted, a failure to record it isn't a failed conversion. `converting`
  // stays, and the next start finds the store converted.
  await writeStoreUpgrade(config, { state: "converted", at: new Date().toISOString(), backup: result.backup, setup, ...(result.notes.length ? { notes: result.notes } : {}) });
}

async function refuse(config: TetherConfig, failure: ConversionFailure): Promise<never> {
  await writeStoreUpgrade(config, { state: "failed", at: new Date().toISOString(), ...failure });
  throw new StoreNeedsConversionError({ config, failure });
}

/** The backup a conversion started at `at` made, if it got that far: its folder name ends in the time it was made. */
function latestBackup(config: TetherConfig, at: string): string | null {
  const parent = dirname(config.configDir), prefix = `backup-before-conversion-${basename(config.configDir)}-`;
  const made = readdirSync(parent).filter(name => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map(name => Number(name.slice(prefix.length))).filter(time => time >= Date.parse(at)).sort((a, b) => b - a)[0];
  return made === undefined ? null : join(parent, prefix + made);
}

/** Runs after every start, once the service is ready, so its port can go into the plugins. Records what it did, for `tether doctor`. */
export async function finishStoreUpgrade(config: TetherConfig, port: number, options: { background?: boolean } = {}): Promise<void> {
  const record = await readStoreUpgrade(config);
  if (record?.state !== "converted") return;
  // A background start (the login item, or a host's automatic start) may not have the user's PATH: one that finds
  // neither agent host leaves the setup to a later start that finds one.
  if (options.background && record.setup && process.env.TETHER_INSTALL_ROOT && !Bun.which("claude") && !Bun.which("codex")) return;
  const report = [`Converted Tether's data from an earlier version. The backup made before converting is in ${record.backup}.`, ...record.notes ?? []];
  const failures: SetupFailure[] = [];
  // A source checkout never sets up hosts by itself: that would change a developer's own agent configuration.
  if (record.setup && process.env.TETHER_INSTALL_ROOT) {
    const skip = process.env.TETHER_SETUP_SKIP?.split(",").filter(Boolean);
    const outcomes = [];
    for (const host of ["claude", "codex"] as const) {
      const own = (await reconcileBundle(config, "setup", { skip, port, agentHost: host })).outcomes;
      outcomes.push(...own);
      // A host that isn't installed is reported, not failed.
      const failed = own.filter(outcome => !["ok", "changed", "not_found"].includes(outcome.state));
      if (failed.length) failures.push({ host, message: failed.map(outcome => outcome.message).join(" ") });
    }
    report.push(...bundleReport(outcomes));
    // Paseo not installed, not running, or without Tether's plugin is reported; only a reload that fails is a failure.
    if (skip?.includes("paseo_plugin")) report.push("Paseo: skipped, as TETHER_SETUP_SKIP asks.");
    else {
      try { report.push(await reloadManagedPaseo((await discoverHosts()).find(host => host.id === "paseo"))); }
      catch (cause) {
        const message = `Paseo: couldn't reload Tether's plugin. ${(cause as Error).message}`;
        report.push(`${message} Reload it in Paseo's Settings → Plugins.`);
        failures.push({ host: "paseo", message });
      }
    }
    report.push(reloadLine);
  }
  await writeStoreUpgrade(config, { state: "done", at: new Date().toISOString(), backup: record.backup, report, ...(failures.length ? { failures } : {}) });
}
