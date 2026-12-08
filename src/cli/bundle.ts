import { tetherCommand } from "../server/command";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { locations, run, json, atomicWrite, type HarnessSetupOptions } from "./harness-config";
import { defaultProfilePath, type TetherConfig } from "../server/config";
import { runtimeRoot } from "../runtime-paths";
import { readHostContacts, type AgentHost } from "../server/host-contacts";
import { discoverHosts, type HostInventory } from "./host-discovery";
import { paseoPluginStatus, paseoTooOld, setupPaseo } from "./paseo-setup";
import { versionAtLeast } from "../hosts/version";
import { enableStartup, startupStatus } from "./startup";
import { guideState, writeGuide } from "../onboarding";

/** Install, update, repair and doctor are one operation: compare the bundle with the system and, by mode, make them match.
 * `setup` is a person's deliberate run and may restore anything. `update` runs automatically and restores only what Tether
 * owns (plugin files, skill text, the port, the unedited guide). `check` changes nothing. */
export type BundleMode = "setup" | "update" | "check";
export type BundleOptions = HarnessSetupOptions & {
  /** The packaged installation's release root, or null for a source checkout. */
  installRoot?: string | null;
  /** Parts not to touch, for checks that must stay inside a fake home. */
  skip?: string[];
  hosts?: () => Promise<HostInventory[]>;
  /** The port agents should reach; defaults to the running service's, then the saved one. */
  port?: number;
  /** Limits a run to this agent host's parts: no other host, no Paseo, login item or guide, and no default profile.
   * The setup after converting a store from a 0.1 release uses it (`src/server/store-upgrade.ts`). */
  agentHost?: AgentHost;
};

// Claude Code namespaces plugin-bundled server names with plugin and server IDs.
export const CLAUDE_TETHER_ALLOW = "mcp__plugin_tether_tether__*";
/** The Codex release this build was verified with; any Codex that has `codex plugin add` works. */
export const CODEX_PLUGIN_VERSION = "0.166.0";
const PLUGIN_SKILLS = ["tether-review", "tetherball"];
/** Codex's list of Tether's own marketplace. Unfiltered, a signed-in Codex first fetches OpenAI's remote plugin catalog,
 * which took 71 seconds on one Mac; naming the marketplace skips that fetch and reads the same local state. */
const CODEX_LIST = ["plugin", "list", "--marketplace", "tether", "--json"];
const hostName = { claude: "Claude Code", codex: "Codex" } as const;

type Check = { ok: true } | { ok: false; state: "missing" | "differs" | "disabled" | "could_not_check" | "unsupported"; reason: string };
type Part = {
  id: string;
  /** Where the part lives outside Tether's own folders, if anywhere. */
  outside?: string;
  check(): Promise<Check>;
  /** Null when this run's mode may not restore the part in its current state. Never called when checking. */
  repair(check: Check): (() => Promise<string>) | null;
};
export type BundleOutcome = { part: string; state: "ok" | "changed" | "failed" | "not_found" | Exclude<Check, { ok: true }>["state"]; message: string; outside?: string };

const ok: Check = { ok: true };
const reason = (cause: unknown) => (cause as Error).message.split("\n")[0]!.trim();
const tilde = (path: string, home: string) => path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;

async function files(directory: string): Promise<string[]> {
  try { return await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: directory, dot: true })); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []; throw cause; }
}
const exists = (path: string) => stat(path).then(() => true, () => false);
async function text(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch(cause => { if (cause.code === "ENOENT") return null; throw cause; });
}

/** The plugin each host should hold: the template, the port, the release version, and both skills. */
export async function expectedPlugin(host: AgentHost, root: string, port: number): Promise<Map<string, string>> {
  const expected = new Map<string, string>(), template = join(root, "integrations/plugins", host);
  for (const path of await files(template)) expected.set(path, await readFile(join(template, path), "utf8"));
  for (const skill of PLUGIN_SKILLS) {
    const source = join(root, "integrations/agents", skill);
    for (const path of await files(source)) expected.set(`tether/skills/${skill}/${path}`, await readFile(join(source, path), "utf8"));
  }
  const manifestPath = `tether/.${host}-plugin/plugin.json`, manifest = JSON.parse(expected.get(manifestPath)!);
  const release = await json(join(root, "release.json")) ?? await json(join(root, "package.json"));
  if (release?.version) manifest.version = release.version;
  expected.set(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  expected.set("tether/.mcp.json", expected.get("tether/.mcp.json")!.replaceAll(":PORT/", `:${port}/`));
  return expected;
}

/** Differences between a directory and the files it should hold; extras count only when `exact`. */
async function compare(directory: string, expected: Map<string, string>, exact: boolean): Promise<string | null> {
  for (const [path, content] of expected) if (await text(join(directory, path)) !== content) return path;
  if (exact) for (const path of await files(directory)) if (!expected.has(path)) return path;
  return null;
}

export async function savedListenerPort(config: TetherConfig): Promise<number> {
  const port = (await json(join(config.runtimeDir, "listener.json")))?.port;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error(`Tether hasn't recorded its port yet. Start Tether with ${tetherCommand("daemon start")}, then run ${tetherCommand("setup")}.`);
  return port;
}

function withoutDirectServer(source: string): string {
  // Retain every unrelated table verbatim, including its comments.
  return source.split(/(?=^\s*\[)/m).filter(section => !/^\s*\[mcp_servers\.(?:tether|"tether")(?:\.|\])/.test(section)).join("");
}
/** Removes the `[mcp_servers.tether]` table an install before the plugin wrote. */
export async function removeDirectServer(codexHome: string): Promise<void> {
  const file = join(codexHome, "config.toml"), current = await text(file);
  if (current !== null && withoutDirectServer(current) !== current) await atomicWrite(file, withoutDirectServer(current));
}

/** The receipt names what setup installed. It is written before each change so uninstall can follow a run that stopped. */
export const receiptPath = (config: TetherConfig) => join(config.configDir, "harness-plugins.json");
type Receipt = { claude?: "plugin"; codex?: "plugin" | "direct" };
async function readReceipt(config: TetherConfig): Promise<Receipt> {
  const saved = await json(receiptPath(config)) ?? {};
  return { ...(saved.claude === "plugin" ? { claude: "plugin" } : {}), ...(saved.codex === "plugin" || saved.codex === "direct" ? { codex: saved.codex } : {}) };
}

function bundleParts(config: TetherConfig, mode: BundleMode, options: BundleOptions, port: number | Error, receipt: Receipt, hosts: Record<AgentHost, string | null>, paseo: HostInventory | undefined): Part[] {
  const paths = locations(options), command = options.run ?? run, root = options.root ?? runtimeRoot();
  const directory = (host: AgentHost) => join(paths.plugins, host);
  const record = async (change: Receipt) => { Object.assign(receipt, change); await atomicWrite(receiptPath(config), JSON.stringify(receipt) + "\n"); };
  const pluginFiles = (host: AgentHost): Part => ({
    id: `${host}_plugin_files`,
    async check() {
      if (port instanceof Error) return { ok: false, state: "could_not_check", reason: port.message };
      if (!(await files(directory(host))).length) return { ok: false, state: "missing", reason: "Missing from Tether's folder." };
      const differs = await compare(directory(host), await expectedPlugin(host, root, port), true);
      return differs === null ? ok : { ok: false, state: "differs", reason: `${differs} is out of date.` };
    },
    repair: check => port instanceof Error ? null : async () => {
      const expected = await expectedPlugin(host, root, port);
      for (const [path, content] of expected) if (await text(join(directory(host), path)) !== content) await atomicWrite(join(directory(host), path), content);
      for (const path of await files(directory(host))) if (!expected.has(path)) await rm(join(directory(host), path));
      return `${!check.ok && check.state === "missing" ? "Added" : "Updated"} the ${hostName[host]} plugin's files.`;
    },
  });
  const parts: Part[] = [];
  const claude = hosts.claude, codex = hosts.codex;
  if (claude) {
    const settings = join(paths.claude, "settings.json");
    parts.push(pluginFiles("claude"), {
      id: "claude_plugin", outside: "Claude Code's plugin list",
      async check() {
        let list: any[];
        try { list = JSON.parse(await command(claude, ["plugin", "list", "--json"], paths.env)); }
        catch (cause) { return { ok: false, state: "could_not_check", reason: reason(cause) }; }
        const plugin = Array.isArray(list) ? list.find(entry => entry?.id === "tether@tether") : undefined;
        return !plugin ? { ok: false, state: "missing", reason: "The Tether plugin isn't installed." }
          : plugin.enabled === false ? { ok: false, state: "disabled", reason: "The Tether plugin is turned off." } : ok;
      },
      // Claude Code reads the plugin from Tether's folder, so an update needs no command. `plugin install` also
      // turns a disabled plugin back on, which only a deliberate setup may do.
      repair: () => mode !== "setup" ? null : async () => {
        await record({ claude: "plugin" });
        await mkdir(paths.claude, { recursive: true, mode: 0o700 });
        await command(claude, ["plugin", "marketplace", "add", directory("claude")], paths.env);
        await command(claude, ["plugin", "install", "tether@tether", "--scope", "user"], paths.env);
        return "Installed the Tether plugin in Claude Code.";
      },
    }, {
      id: "claude_permission", outside: `${tilde(settings, paths.home)}: one rule that lets Tether's tools run without asking`,
      async check() {
        let allow: unknown;
        try { allow = (await json(settings))?.permissions?.allow ?? []; }
        catch (cause) { return { ok: false, state: "could_not_check", reason: `${tilde(settings, paths.home)}: ${reason(cause)}` }; }
        if (!Array.isArray(allow)) return { ok: false, state: "could_not_check", reason: `permissions.allow in ${tilde(settings, paths.home)} isn't a list.` };
        return allow.includes(CLAUDE_TETHER_ALLOW) ? ok : { ok: false, state: "missing", reason: "Claude Code asks before each Tether tool runs." };
      },
      // A rule the person removed stays removed until they run setup themselves.
      repair: check => mode !== "setup" || (!check.ok && check.state === "could_not_check") ? null : async () => {
        await record({ claude: "plugin" });
        const current = await json(settings) ?? {};
        current.permissions = { ...current.permissions, allow: [...current.permissions?.allow ?? [], CLAUDE_TETHER_ALLOW] };
        await atomicWrite(settings, JSON.stringify(current, null, 2) + "\n");
        return "Let Claude Code run Tether's tools without asking.";
      },
    });
  }
  if (codex) {
    parts.push(pluginFiles("codex"), {
      id: "codex_plugin", outside: `Codex's plugin list (${tilde(join(paths.codex, "config.toml"), paths.home)})`,
      async check() {
        // Codex refuses to run while its home folder doesn't exist, as in a home where it never ran.
        if (!await exists(paths.codex)) return { ok: false, state: "missing", reason: "The Tether plugin isn't installed." };
        let list: any;
        try { list = JSON.parse(await command(codex, CODEX_LIST, paths.env)); }
        catch (cause) { return { ok: false, state: "could_not_check", reason: reason(cause) }; }
        const plugin = list?.installed?.find((entry: any) => entry?.pluginId === "tether@tether");
        if (!plugin) return { ok: false, state: "missing", reason: receipt.codex === "direct" ? "Tether is connected the older way, without its plugin." : "The Tether plugin isn't installed." };
        if (plugin.enabled === false) return { ok: false, state: "disabled", reason: "The Tether plugin is turned off." };
        if (port instanceof Error) return { ok: false, state: "could_not_check", reason: port.message };
        // Codex keeps its own copy, refreshed only when the plugin is added again.
        const expected = new Map([...await expectedPlugin("codex", root, port)].filter(([path]) => path.startsWith("tether/")).map(([path, content]) => [path.slice(7), content]));
        const differs = await compare(join(paths.codex, "plugins/cache/tether/tether", String(plugin.version)), expected, false);
        return differs === null ? ok : { ok: false, state: "differs", reason: "Codex holds an older copy of the plugin." };
      },
      // `plugin add` also turns a disabled plugin back on, so an update refreshes only an enabled copy it installed.
      repair: check => {
        if (mode === "update" && (check.ok || check.state !== "differs" || receipt.codex !== "plugin")) return null;
        return async () => {
          await mkdir(paths.codex, { recursive: true, mode: 0o700 });
          // Too old only when Codex runs and reports an older version; any other failure is its own cause, such as `node` missing.
          const unsupported = await command(codex, ["plugin", "add", "--help"], paths.env).then(() => null, (cause: Error) => cause);
          if (unsupported) {
            const version = await command(codex, ["--version"], paths.env).then(out => /^codex-cli (\d+\.\d+\.\d+)/m.exec(out)?.[1], () => undefined);
            if (version && !versionAtLeast(version, CODEX_PLUGIN_VERSION)) throw new Error(`This Codex can't install plugins. Update Codex to ${CODEX_PLUGIN_VERSION} or later, then run ${tetherCommand("setup")}.`);
            throw unsupported;
          }
          const direct = receipt.codex === "direct";
          if (!direct) await record({ codex: "plugin" });
          await command(codex, ["plugin", "marketplace", "add", directory("codex"), "--json"], paths.env);
          await command(codex, ["plugin", "add", "tether@tether", "--json"], paths.env);
          // The agent must never see two Tether servers.
          if (direct) { await removeDirectServer(paths.codex); await record({ codex: "plugin" }); }
          return !check.ok && check.state === "differs" ? "Refreshed Codex's copy of the Tether plugin." : "Installed the Tether plugin in Codex.";
        };
      },
    });
  }
  const installRoot = options.installRoot === undefined ? process.env.TETHER_INSTALL_ROOT ?? null : options.installRoot;
  if (installRoot && paseo?.cli) {
    parts.push({
      id: "paseo_plugin", outside: "Paseo's plugin list",
      async check() {
        const old = paseoTooOld(paseo);
        if (old) return { ok: false, state: "unsupported", reason: old };
        try { return await paseoPluginStatus(paseo, { root: installRoot }) ? ok : { ok: false, state: "missing", reason: "The Tether plugin isn't in Paseo." }; }
        catch (cause) { return { ok: false, state: "could_not_check", reason: reason(cause) }; }
      },
      repair: check => mode !== "setup" || (!check.ok && check.state === "unsupported") ? null : async () => {
        const result = await setupPaseo(paseo, { root: installRoot });
        return [result.status === "disabled" ? "Added the Tether plugin to Paseo. Turn on plugins in Paseo's settings to use it." : "Added the Tether plugin to Paseo.", result.note].filter(Boolean).join(" ");
      },
    });
  }
  if (installRoot && process.platform === "darwin") {
    parts.push({
      id: "login_item", outside: "Login Items, in System Settings",
      async check() {
        try { return (await startupStatus(config, { home: paths.home, root: installRoot })).enabled ? ok : { ok: false, state: "missing", reason: "Not set up, so Tether doesn't start when you log in." }; }
        catch (cause) { return { ok: false, state: "could_not_check", reason: reason(cause) }; }
      },
      repair: () => mode !== "setup" ? null : async () => {
        const result = await enableStartup(config, { root: installRoot, home: paths.home });
        if (result.registration === 2) throw new Error("macOS is waiting for your approval. In System Settings > General > Login Items & Extensions, allow tether.");
        return "Tether now starts when you log in.";
      },
    });
  }
  parts.push({
    id: "guide",
    // The guide is Tether's while unedited: setup adds it, and any run refreshes an unedited copy.
    async check() {
      const { current } = await guideState(config, root);
      return current === "missing" ? { ok: false, state: "missing", reason: "Missing from your documents folder." }
        : current === "outdated" ? { ok: false, state: "differs", reason: "Out of date." } : ok;
    },
    repair: check => mode === "update" && !check.ok && check.state === "missing" ? null : async () => {
      const path = await writeGuide(config, root);
      return !check.ok && check.state === "missing" ? `Added the guide: ${tilde(path, paths.home)}` : "Updated the guide.";
    },
  });
  return parts.filter(part => !options.skip?.includes(part.id));
}

const stateMessage = (name: string, check: Exclude<Check, { ok: true }>) =>
  check.state === "could_not_check" ? `${name}: could not check. ${check.reason}`
    // An unsupported host names its own fix; setup alone can't make it.
    : check.state === "unsupported" ? `${name}: ${check.reason}` : `${name}: ${check.reason} Run ${tetherCommand("setup")} to fix it.`;
const partName: Record<string, string> = {
  claude_plugin_files: "Claude Code plugin files", codex_plugin_files: "Codex plugin files", claude_plugin: "Claude Code",
  claude_permission: "Claude Code permission", codex_plugin: "Codex", paseo_plugin: "Paseo", login_item: "Starting at login", guide: "Guide",
};

/** Runs the operation. Each part is independent: one that fails does not stop the others. */
export async function reconcileBundle(config: TetherConfig, mode: BundleMode, options: BundleOptions = {}): Promise<{ outcomes: BundleOutcome[]; defaultProfile?: string }> {
  const paths = locations(options), which = options.which ?? Bun.which, receipt = await readReceipt(config);
  const port = options.port ?? await savedListenerPort(config).catch(cause => cause as Error);
  const only = options.agentHost;
  const found = { claude: !only || only === "claude" ? which("claude") : null, codex: !only || only === "codex" ? which("codex") : null };
  // An update never adds Paseo's plugin, so it needn't look for Paseo.
  const paseo = only || mode === "update" || options.skip?.includes("paseo_plugin") ? undefined : (await (options.hosts ?? (() => discoverHosts({ home: paths.home })))().catch(() => [])).find(host => host.id === "paseo");
  const outcomes: BundleOutcome[] = [];
  for (const host of only ? [only] : ["claude", "codex"] as const) {
    // An update never connects a host the person did not set up.
    if (!found[host] && (mode !== "update" || receipt[host])) outcomes.push({ part: `${host}_plugin`, state: "not_found", message: `${hostName[host]} wasn't found on PATH, so it was skipped.` });
  }
  const parts = bundleParts(config, mode, options, port, receipt, mode === "update" ? { claude: receipt.claude ? found.claude : null, codex: receipt.codex ? found.codex : null } : found, paseo)
    .filter(part => !only || part.id.startsWith(`${only}_`));
  for (const part of parts) {
    let check: Check;
    try { check = await part.check(); } catch (cause) { check = { ok: false, state: "could_not_check", reason: reason(cause) }; }
    if (check.ok) { outcomes.push({ part: part.id, state: "ok", message: `${partName[part.id]}: set up.` }); continue; }
    const repair = mode === "check" ? null : part.repair(check);
    if (!repair) { outcomes.push({ part: part.id, state: check.state, message: stateMessage(partName[part.id]!, check), ...(part.outside ? { outside: part.outside } : {}) }); continue; }
    try { outcomes.push({ part: part.id, state: "changed", message: await repair(), ...(part.outside ? { outside: part.outside } : {}) }); }
    catch (cause) { outcomes.push({ part: part.id, state: "failed", message: `${partName[part.id]}: ${reason(cause)}` }); }
  }
  if (mode !== "setup" || only) return { outcomes };
  await atomicWrite(defaultProfilePath(paths.home, paths.env), JSON.stringify({ profile: config.profile }) + "\n");
  return { outcomes, defaultProfile: config.profile };
}

/** The person-facing summary: what changed, where outside Tether, and what failed. */
export function bundleReport(outcomes: BundleOutcome[]): string[] {
  const changed = outcomes.filter(outcome => outcome.state === "changed");
  const outside = [...new Set(changed.flatMap(outcome => outcome.outside ? [outcome.outside] : []))];
  const problems = outcomes.filter(outcome => !["ok", "changed"].includes(outcome.state));
  return [
    ...(changed.length ? ["Done:", ...changed.map(outcome => `  ${outcome.message}`)] : ["Nothing needed changing."]),
    ...(outside.length ? ["Changed outside Tether's folders:", ...outside.map(place => `  ${place}`)] : []),
    ...(problems.length ? ["Not done:", ...problems.map(outcome => `  ${outcome.message}`)] : []),
  ];
}

/** Where an agent host stands. `available`: found, Tether was never installed into it, and doctor could check it; the
 * user can run setup for it. `differs`: doctor names what differs, or what it could not check. `set_up`: in place, but
 * it hasn't reached the service yet. */
export type AgentHostState = "connected" | "set_up" | "differs" | "available" | "not_found";
export type AgentHostStatus = { host: AgentHost; state: AgentHostState; lastReached: string | null; differences: string[]; message: string };

/** Doctor's view: every difference, and where each agent host stands. */
export async function bundleDoctor(config: TetherConfig, options: BundleOptions = {}) {
  const { outcomes } = await reconcileBundle(config, "check", options);
  const differences = outcomes.filter(outcome => !["ok", "not_found"].includes(outcome.state)).map(({ part, state, message }) => ({ part, state, message }));
  const contacts = await readHostContacts(config), receipt = await readReceipt(config);
  const hosts = (["claude", "codex"] as const).map((host): AgentHostStatus => {
    const own = differences.filter(item => item.part.startsWith(`${host}_`));
    const missing = outcomes.some(outcome => outcome.part === `${host}_plugin` && outcome.state === "not_found");
    const unchecked = own.some(item => item.state === "could_not_check");
    const state: AgentHostState = missing ? "not_found" : own.length ? (receipt[host] || unchecked ? "differs" : "available") : contacts[host] ? "connected" : "set_up";
    return { host, state, lastReached: contacts[host] ?? null, differences: own.map(item => item.message),
      message: contacts[host] ? `${hostName[host]} last reached Tether at ${contacts[host]}.` : `${hostName[host]} hasn't reached Tether yet.` };
  });
  return { differences, hosts, notFound: outcomes.filter(outcome => outcome.state === "not_found").map(outcome => outcome.message) };
}

/** The commands that remove Tether's plugin from a host, for a person to run where that host is installed. The message
 * quotes them in backticks, so a copy never carries the next sentence's first word. */
const handRemoval = {
  claude: "claude plugin uninstall tether@tether --scope user; claude plugin marketplace remove tether",
  codex: "codex plugin remove tether@tether; codex plugin marketplace remove tether",
} as const;

/**
 * Removes what the receipt names. Each removal checks first, so a run that stopped halfway uninstalls cleanly.
 * `kept` names each plugin left in a host that isn't on PATH, with the commands that remove it.
 */
export async function removeBundle(config: TetherConfig, options: HarnessSetupOptions = {}): Promise<{ removed: string[]; kept: string[] }> {
  const receipt = await readReceipt(config), path = receiptPath(config);
  const paths = locations(options), command = options.run ?? run, which = options.which ?? Bun.which;
  const removed: string[] = [], kept: string[] = [];
  for (const host of ["claude", "codex"] as const) {
    const kind = receipt[host];
    if (!kind) continue;
    // A host that can't be reached keeps its receipt entry; everything else is still removed.
    const executable = which(host);
    const reachable = kind !== "plugin" || !await exists(host === "claude" ? paths.claude : paths.codex) || executable !== null;
    if (!reachable) kept.push(`${hostName[host]} wasn't found on PATH, so its Tether plugin wasn't removed. Where ${hostName[host]} is installed, run \`${handRemoval[host]}\`.`);
    if (kind === "plugin" && executable && await exists(host === "claude" ? paths.claude : paths.codex)) {
      const listed = JSON.parse(await command(executable, host === "claude" ? ["plugin", "list", "--json"] : CODEX_LIST, paths.env));
      const installed = host === "claude" ? listed.some?.((entry: any) => entry?.id === "tether@tether") : listed.installed?.some((entry: any) => entry?.pluginId === "tether@tether");
      if (installed) await command(executable, host === "claude" ? ["plugin", "uninstall", "tether@tether", "--scope", "user"] : ["plugin", "remove", "tether@tether", "--json"], paths.env);
      const marketplaces = JSON.parse(await command(executable, ["plugin", "marketplace", "list", "--json"], paths.env));
      if ((host === "claude" ? marketplaces : marketplaces.marketplaces)?.some?.((entry: any) => entry?.name === "tether")) await command(executable, ["plugin", "marketplace", "remove", "tether"], paths.env);
      removed.push(`The Tether plugin in ${hostName[host]}`);
    }
    if (host === "codex") await removeDirectServer(paths.codex);
    if (host === "claude") {
      const file = join(paths.claude, "settings.json"), settings = await json(file);
      if (settings?.permissions?.allow?.includes?.(CLAUDE_TETHER_ALLOW)) {
        settings.permissions.allow = settings.permissions.allow.filter((rule: string) => rule !== CLAUDE_TETHER_ALLOW);
        await atomicWrite(file, JSON.stringify(settings, null, 2) + "\n");
        removed.push("Claude Code's permission rule for Tether");
      }
    }
    if (reachable) { delete receipt[host]; await atomicWrite(path, JSON.stringify(receipt) + "\n"); }
  }
  if (!kept.length) await rm(path, { force: true });
  return { removed, kept };
}


/** The installer's last line, and what setup tells an agent to relay. */
export const reloadLine = "Tether's tools appear in new Claude Code and Codex sessions. A session that was already open, including one that ran this setup, doesn't have them: start a new one.";
