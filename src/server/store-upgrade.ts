// The first start on a store from an earlier version converts it, with the standalone conversion's safety. After
// converting a store from a published 0.1 release in a packaged install, the service sets up Claude Code and Codex
// once, as a fresh install does, and reloads Tether's plugin in Paseo.
import { convertStore, failureReason, failureReport, type Progress } from "../../scripts/convert-store";
import { olderStoreFormat, readStoreUpgrade, StoreNeedsConversionError, writeStoreUpgrade, type ConversionFailure, type SetupFailure } from "../storage/conversion";
import { bundleReport, reconcileBundle, reloadLine } from "../cli/bundle";
import { discoverHosts } from "../cli/host-discovery";
import { reloadManagedPaseo } from "../cli/paseo-setup";
import type { TetherConfig } from "./config";

/**
 * Runs before the service opens its store. Every start runs under its launcher's startup lock (`ensureDaemon`,
 * `loginStart`, and 0.1.5's `ensureDaemon` when its updater hands over), so two starts never convert at once.
 * A failed conversion leaves the old store as it was and isn't retried: each attempt writes a full backup.
 */
export async function convertAtStart(config: TetherConfig): Promise<void> {
  let format: number | null;
  // A store that can't be opened read-only (a WAL store without its sidecars) is left to the store's own open, which refuses it.
  try { format = olderStoreFormat(config); } catch { return; }
  const record = await readStoreUpgrade(config);
  if (format === null) {
    // Converted by hand since the failure.
    if (record?.state === "failed") await writeStoreUpgrade(config, null);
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

/** Runs after every start, once the service is ready, so its port can go into the plugins. Records what it did, for `tether doctor`. */
export async function finishStoreUpgrade(config: TetherConfig, port: number, options: { background?: boolean } = {}): Promise<void> {
  const record = await readStoreUpgrade(config);
  if (record?.state !== "converted") return;
  // A background start (the login item, or a host's automatic start) may not have the user's PATH: one that can't
  // find both agent hosts leaves the setup to the next start from a terminal or an update.
  if (options.background && record.setup && process.env.TETHER_INSTALL_ROOT && !(Bun.which("claude") && Bun.which("codex"))) return;
  const report = [`Converted Tether's data from an earlier version. The backup made before converting is in ${record.backup}.`];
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
