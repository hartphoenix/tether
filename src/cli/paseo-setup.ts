import { tetherCommand } from "../server/command";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { realpath, readFile, writeFile, rename, rm } from "node:fs/promises";
import { runtimeRoot } from "../runtime-paths";
import { discoverHosts, hostCommand, type HostInventory } from "./host-discovery";
import { versionAtLeast } from "../hosts/version";
import { writeUpdateState } from "../server/updates";
import { shellWord } from "../hosts/routes/pull";
import type { TetherConfig } from "../server/config";

/** Paseo 0.23.0 brought startup server.paseo/server.host, SQLite receipts, PromptEditor/composers, parameterized panels, and sidebarSelected themes. Any later release installs; Tether never sets an upper bound. */
export const MINIMUM_PASEO_VERSION = "0.23.0";
export const TESTED_PASEO_VERSIONS = ["0.23.3"];
const testedPaseo = TESTED_PASEO_VERSIONS.length > 1
  ? `${TESTED_PASEO_VERSIONS.slice(0, -1).join(", ")} and ${TESTED_PASEO_VERSIONS.at(-1)}`
  : TESTED_PASEO_VERSIONS[0] ?? MINIMUM_PASEO_VERSION;

type Plugin = { id: string; path: string; enabled: boolean; status: string };
export type PaseoSetupOptions = { root?: string; home?: string; run?: typeof hostCommand };

/** Directory paths are retained lexically by Paseo 0.11.2, so `current` follows updates. */
async function managedPath(root: string): Promise<string> {
  const path = resolve(dirname(dirname(root)), "current/integrations/paseo");
  if (await realpath(path) !== await realpath(join(root, "integrations/paseo"))) throw new Error("Paseo setup requires the selected packaged installation.");
  return path;
}

/** Paseo's Tether plugin, whatever its path; this installation's path; and a runner for Paseo's plugin commands. The
 * list comes from Paseo's daemon, so it fails when Paseo isn't running. */
async function pluginInventory(host: HostInventory & { cli: string }, options: PaseoSetupOptions) {
  const path = await managedPath(options.root ?? runtimeRoot());
  const home = resolve(options.home ?? process.env.PASEO_HOME ?? join(homedir(), ".paseo"));
  const run = options.run ?? hostCommand;
  const command = (...args: string[]) => run(host.cli, ["plugin", ...args, "--home", home, "--json"]);
  const plugins: Plugin[] = JSON.parse(await command("ls"));
  if (!Array.isArray(plugins)) throw new Error("Invalid Paseo plugin inventory.");
  const tether = plugins.find(plugin => plugin.id === "tether");
  return { path, home, command, tether, managed: tether?.path === path ? tether : undefined };
}
const turnedOn = (plugin: Plugin) => plugin.enabled && plugin.status !== "disabled";

export async function setupPaseo(host: HostInventory, options: PaseoSetupOptions = {}) {
  if (!host.cli) throw new Error("Paseo CLI was not found. Install Paseo before adding its Tether plugin.");
  const stable = stableVersion(host);
  const old = paseoTooOld(host);
  if (old) throw new Error(old);
  if (!options.root && !process.env.TETHER_INSTALL_ROOT) throw new Error("Managed Paseo setup requires a packaged Tether installation.");
  // Paseo's plugin list fails, among other causes, while Paseo isn't running; other failures keep their own message.
  const { path, home, command, tether: current } = await pluginInventory({ ...host, cli: host.cli }, options).catch(cause => {
    throw (cause as { code?: unknown }).code === "host_command_failed" ? new Error(`Couldn't reach Paseo; it may not be running. Open Paseo, then run ${tetherCommand("setup")} again.`) : cause;
  });
  if (current && current.path !== path) throw new Error("An unmanaged Tether plugin is already configured in Paseo; preserved. Review it before replacing it.");
  // An explicit rerun refreshes the bundle but never enables a disabled plugin.
  const result: Plugin = current ? turnedOn(current) ? JSON.parse(await command("reload", "tether")) : current : JSON.parse(await command("install", path));
  const receipt = resolve(dirname(dirname(options.root ?? runtimeRoot())), "paseo-installation.json");
  const temporary = `${receipt}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ path, home }) + "\n", { mode: 0o600 });
  await rename(temporary, receipt);
  return { path, installed: !current, status: result.status, enabled: result.enabled, testedPaseo,
    ...(stable && TESTED_PASEO_VERSIONS.includes(stable) ? {} : { note: `Tested with Paseo ${testedPaseo}; detected ${host.version ?? "an unknown version"}. If a Paseo change breaks panels, turn off custom Tether panels in Settings → Tether.` }),
    themes: ["Tether Light", "Tether Dark", "Light Treason", "Dark Academia"],
    next: result.status === "disabled" ? "Enable plugins in Paseo Settings → Plugins when ready. Tether left the global switch unchanged." : "The plugin follows Tether package updates." };
}

function stableVersion(host: HostInventory): string | undefined { return host.version?.match(/^(\d+\.\d+\.\d+)(?:[-+]|$)/)?.[1]; }

/** Why this Paseo can't run the Tether plugin, with the fix, or null when it can. */
export function paseoTooOld(host: HostInventory): string | null {
  const stable = stableVersion(host);
  return stable && !versionAtLeast(stable, MINIMUM_PASEO_VERSION)
    ? `The Tether plugin requires Paseo ${MINIMUM_PASEO_VERSION} or later; detected ${host.version}. Update Paseo, then run ${tetherCommand("setup")} again.` : null;
}

/** Read-only: whether this installation's plugin is registered in Paseo. */
export async function paseoPluginStatus(host: HostInventory, options: PaseoSetupOptions = {}): Promise<boolean> {
  if (!host.cli) return false;
  return Boolean((await pluginInventory({ ...host, cli: host.cli }, { ...options, home: options.home ?? await recordedHome(options.root) })).managed);
}

/** Reloads this installation's plugin in a running Paseo, so it runs the updated code. Never adds it or turns it on. */
export async function reloadManagedPaseo(host: HostInventory | undefined, options: PaseoSetupOptions = {}): Promise<string> {
  if (!host?.cli) return "Paseo: not installed, so there was no plugin to reload.";
  let inventory: Awaited<ReturnType<typeof pluginInventory>>;
  try { inventory = await pluginInventory({ ...host, cli: host.cli }, options); }
  catch { return "Paseo: not running. Tether's plugin loads the new code when Paseo next starts."; }
  const { managed, command } = inventory;
  if (!managed) return `Paseo: Tether's plugin isn't in Paseo. Run ${tetherCommand("setup")} to add it.`;
  if (!turnedOn(managed)) return "Paseo: Tether's plugin is turned off; left as it is.";
  await command("reload", "tether");
  return "Paseo: reloaded Tether's plugin.";
}

/** After an update, the reload's line for the update's report. A failed reload is reported, never thrown. */
export async function reloadAfterUpdate(options: PaseoSetupOptions & { skip?: string[]; discover?: typeof discoverHosts } = {}): Promise<{ line: string; failure?: string }> {
  if (options.skip?.includes("paseo_plugin")) return { line: "Paseo: skipped, as TETHER_SETUP_SKIP asks." };
  try {
    const home = options.home ?? await recordedHome(options.root);
    return { line: await reloadManagedPaseo((await (options.discover ?? discoverHosts)()).find(host => host.id === "paseo"), { ...options, home }) };
  }
  catch (cause) {
    const failure = `Paseo: couldn't reload Tether's plugin. ${(cause as Error).message}`;
    return { line: `${failure} Reload it in Paseo's Settings → Plugins.`, failure };
  }
}

/** Every update but the one from 0.1.5 or earlier, which reloads on its first start: reloads the plugin Tether added to
 * Paseo and records the line for `tether doctor`. Null, doing nothing, in a source checkout or when Tether never added it. */
export async function reloadForUpdate(config: TetherConfig, options: Parameters<typeof reloadAfterUpdate>[0] = {}): Promise<string | null> {
  if (!options.root && !process.env.TETHER_INSTALL_ROOT) return null;
  const root = options.root ?? runtimeRoot();
  const receipt = await paseoReceipt(root);
  if (!receipt) return null;
  const { line } = await reloadAfterUpdate({ ...options, root });
  const version = await Bun.file(join(root, "release.json")).json().then(release => release.version ?? null, () => null);
  await writeUpdateState(config, { paseoReload: { at: new Date().toISOString(), version, line } });
  return line;
}

/** The record `setupPaseo` leaves of the plugin it added: its path and Paseo's home. Null when Tether never added it. */
export async function paseoReceipt(root = runtimeRoot()): Promise<{ path: unknown; home: unknown } | null> {
  const receipt = resolve(dirname(dirname(root)), "paseo-installation.json");
  return readFile(receipt, "utf8").then(JSON.parse).catch(cause => { if (cause.code === "ENOENT") return null; throw cause; });
}

/** The Paseo home setup recorded, so later checks and reloads reach the Paseo that holds Tether's plugin, whatever
 * PASEO_HOME is now. Undefined when Tether never added it. */
async function recordedHome(root?: string): Promise<string | undefined> {
  const home = (await paseoReceipt(root))?.home;
  return typeof home === "string" ? home : undefined;
}

/**
 * Remove only the exact managed registration; never remove another installation. While Paseo isn't running its plugin
 * list fails, so the plugin and its receipt stay, and `kept` names the command that removes it.
 */
export async function removeManagedPaseo(host: HostInventory, options: PaseoSetupOptions = {}): Promise<{ removed: boolean; kept?: string }> {
  const receipt = resolve(dirname(dirname(options.root ?? runtimeRoot())), "paseo-installation.json");
  const saved = await paseoReceipt(options.root);
  if (!saved) return { removed: false };
  if (!host.cli) throw new Error("Paseo is unavailable. Remove the managed Tether plugin in Paseo before uninstalling Tether.");
  const path = await managedPath(options.root ?? runtimeRoot());
  if (saved.path !== path || typeof saved.home !== "string") throw new Error("Paseo installation record changed; preserved.");
  const run = options.run ?? hostCommand;
  const flags = ["--home", saved.home, "--json"];
  let plugins: Plugin[];
  try { plugins = JSON.parse(await run(host.cli, ["plugin", "ls", ...flags])); }
  catch (cause) {
    if ((cause as { code?: unknown }).code !== "host_command_failed") throw cause;
    const cli = host.cli === Bun.which("paseo") ? "paseo" : shellWord(host.cli);
    const home = saved.home === join(homedir(), ".paseo") ? "" : ` --home ${shellWord(saved.home)}`;
    return { removed: false, kept: `Paseo wasn't running, so Tether's plugin in Paseo wasn't removed. Open Paseo, then run \`${cli} plugin remove tether${home}\`.` };
  }
  if (!plugins.some(plugin => plugin.id === "tether" && plugin.path === path)) return { removed: false };
  await run(host.cli, ["plugin", "remove", "tether", ...flags]);
  await rm(receipt);
  return { removed: true };
}
