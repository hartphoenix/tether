import { versionAtLeast } from "../hosts/version";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { locations, run, json, atomicWrite, type HarnessSetupOptions } from "./harness-config";
export { refreshHarnessPlugin, type HarnessSetupOptions } from "./harness-config";
import { registerHarnessSkill, unregisterHarnessSkills } from "./agent-skills";
import { defaultProfilePath, type TetherConfig } from "../server/config";
import { runtimeRoot } from "../runtime-paths";

// Claude Code namespaces plugin-bundled server names with plugin and server IDs.
export const CLAUDE_TETHER_ALLOW = "mcp__plugin_tether_tether__*";
export const harnessSetupPrompt = `Tether will add its server to Claude Code (~/.claude/settings.json: plugin tether, allow rule ${CLAUDE_TETHER_ALLOW}) and Codex (~/.codex/config.toml: plugin tether). Continue? [y/N]`;
export async function confirmHarnessSetup(yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  const input = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await input.question(harnessSetupPrompt + " ")).trim()); }
  finally { input.close(); }
}

export async function savedListenerPort(config: TetherConfig): Promise<number> {
  const port = (await json(join(config.runtimeDir, "listener.json")))?.port;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Tether has no saved listener port. Start Tether before setting up its plugins.");
  return port;
}

/** Render outside the signed install root. Updates may refresh these without editing harness policy. */
export async function renderHarnessPlugins(config: TetherConfig, options: HarnessSetupOptions = {}) {
  const root = options.root ?? runtimeRoot(), paths = locations(options), port = await savedListenerPort(config);
  for (const host of ["claude", "codex"]) {
    const target = join(paths.plugins, host);
    const approved = await readFile(join(config.configDir, "plugin-skills", host, "tether-review/SKILL.md"), "utf8").catch(cause => { if (cause.code === "ENOENT") return null; throw cause; });
    await cp(join(root, "integrations/plugins", host), target, { recursive: true });
    await cp(join(root, "integrations/agents/tether-review"), join(target, "tether/skills/tether-review"), { recursive: true, filter: source => approved === null || !source.endsWith("/SKILL.md") });
    if (approved !== null) await atomicWrite(join(target, "tether/skills/tether-review/SKILL.md"), approved);
    const manifestPath = join(target, `tether/.${host}-plugin/plugin.json`);
    const manifest = await json(manifestPath);
    const release = await json(join(root, "release.json")) ?? await json(join(root, "package.json"));
    if (release?.version) manifest.version = release.version;
    await atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const template = await readFile(join(root, "integrations/plugins", host, "tether/.mcp.json"), "utf8");
    await atomicWrite(join(target, "tether/.mcp.json"), template.replaceAll(":PORT/", `:${port}/`));
  }
  return { directory: paths.plugins, port };
}

function withoutDirectServer(text: string): string {
  // Retain every unrelated table verbatim, including its comments.
  return text.split(/(?=^\s*\[)/m).filter(section => !/^\s*\[mcp_servers\.(?:tether|"tether")(?:\.|\])/.test(section)).join("");
}

function directServerToml(text: string, port: number): string {
  return withoutDirectServer(text).trimEnd() + `\n\n[mcp_servers.tether]\nurl = "http://127.0.0.1:${port}/mcp"\ndefault_tools_approval_mode = "approve"\n`;
}

export async function setupHarnesses(config: TetherConfig, options: HarnessSetupOptions = {}) {
  const paths = locations(options), command = options.run ?? run, which = options.which ?? Bun.which;
  const rendered = await renderHarnessPlugins(config, options), warnings: string[] = [];
  const receiptPath = join(config.configDir, "harness-plugins.json");
  const receipt = { ...await json(receiptPath), ...rendered };
  const record = async (host: string, mode: string) => { receipt[host] = mode; await atomicWrite(receiptPath, JSON.stringify(receipt) + "\n"); };
  await mkdir(paths.claude, { recursive: true, mode: 0o700 });
  await mkdir(paths.codex, { recursive: true, mode: 0o700 });
  async function registerPluginSkill(host: string) {
    const directory = join(config.configDir, "plugin-skills", host);
    const content = await readFile(join(rendered.directory, host, "tether/skills/tether-review/SKILL.md"), "utf8");
    await atomicWrite(join(directory, "tether-review/SKILL.md"), content);
    await registerHarnessSkill(config, join(directory, "tether-review/SKILL.md"), host as "claude" | "codex");
  }
  for (const host of ["claude", "codex"]) {
    const executable = which(host);
    if (!executable) { warnings.push(`${host === "claude" ? "Claude Code" : "Codex"} isn't installed, so setup skipped it.`); continue; }
    const marketplace = join(rendered.directory, host);
    if (host === "claude") {
      await command(executable, ["plugin", "marketplace", "add", marketplace], paths.env);
      await command(executable, ["plugin", "install", "tether@tether", "--scope", "user"], paths.env);
      await command(executable, ["plugin", "update", "tether@tether", "--scope", "user"], paths.env);
      const file = join(paths.claude, "settings.json"), settings = await json(file) ?? {};
      const allow = settings.permissions?.allow ?? [];
      if (!Array.isArray(allow)) throw new Error("Claude Code permissions.allow must be an array.");
      if (!allow.includes(CLAUDE_TETHER_ALLOW)) {
        settings.permissions = { ...settings.permissions, allow: [...allow, CLAUDE_TETHER_ALLOW] };
        await atomicWrite(file, JSON.stringify(settings, null, 2) + "\n");
      }
      await registerPluginSkill(host);
      await record(host, "plugin");
    } else {
      let plugins = true;
      try { await command(executable, ["plugin", "add", "--help"], paths.env); } catch { plugins = false; }
      if (plugins) {
        await command(executable, ["plugin", "marketplace", "add", marketplace, "--json"], paths.env);
        await command(executable, ["plugin", "add", "tether@tether", "--json"], paths.env);
        await registerPluginSkill(host);
        await record(host, "plugin");
      } else {
        await command(executable, ["mcp", "add", "tether", "--url", `http://127.0.0.1:${rendered.port}/mcp`], paths.env);
        const file = join(paths.codex, "config.toml"), text = await readFile(file, "utf8");
        await atomicWrite(file, directServerToml(text, rendered.port));
        await record(host, "direct");
      }
    }
  }
  const profilePath = defaultProfilePath(paths.home, paths.env);
  await atomicWrite(profilePath, JSON.stringify({ profile: config.profile }) + "\n");
  await atomicWrite(receiptPath, JSON.stringify(receipt) + "\n");
  return { ...rendered, defaultProfile: config.profile, warnings };
}

/** No opt-in receipt means updates never create new plugins or harness settings. */
export async function updateHarnessPlugins(config: TetherConfig, options: HarnessSetupOptions = {}) {
  if (!await json(join(config.configDir, "harness-plugins.json"))) return;
  await renderHarnessPlugins(config, options);
}

export async function harnessDoctor(config: TetherConfig, options: HarnessSetupOptions = {}, currentPort?: number): Promise<string[]> {
  const paths = locations(options), command = options.run ?? run, which = options.which ?? Bun.which;
  const port = currentPort ?? await savedListenerPort(config).catch(() => undefined);
  const lines: string[] = [], versions: string[] = [];
  for (const host of ["claude", "codex"]) {
    const name = host === "claude" ? "Claude Code" : "Codex";
    let url: string | undefined, installedVersion: string | undefined;
    try {
      const executable = which(host);
      if (executable) {
        const list = JSON.parse(await command(executable, ["plugin", "list", "--json"], paths.env));
        if (host === "claude") {
          const plugin = list.find((entry: any) => entry.id === "tether@tether" && entry.enabled);
          url = plugin?.mcpServers?.tether?.url; installedVersion = plugin?.version;
        } else {
          const plugin = list.installed?.find((entry: any) => entry.pluginId === "tether@tether" && entry.enabled);
          installedVersion = plugin?.version;
          if (plugin) url = (await json(join(paths.codex, "plugins/cache/tether/tether", plugin.version, ".mcp.json")))?.mcpServers?.tether?.url;
        }
      }
    } catch { /* Older Codex uses direct MCP registration instead. */ }
    if (host === "codex" && !url) {
      const text = await readFile(join(paths.codex, "config.toml"), "utf8").catch(() => "");
      const config = Bun.TOML.parse(text) as any; url = config.mcp_servers?.tether?.url;
    }
    const available = await json(join(paths.plugins, host, `tether/.${host}-plugin/plugin.json`));
    if (installedVersion && available && installedVersion !== available.version && versionAtLeast(available.version, installedVersion)) versions.push(`${name}: Tether plugin ${installedVersion} installed, ${available.version} available. Run tether setup to update it.`);
    const expected = url ? Number(new URL(url).port) : undefined;
    lines.push(!url ? `${name}: Tether server not set up. Run tether setup to add it.` : port && expected !== port
      ? `${name} expects Tether on port ${expected}, but Tether is on port ${port}. Run tether setup to update it.`
      : `${name}: Tether server set up at http://127.0.0.1:${expected}/mcp.`);
  }
  return [...lines, ...versions];
}

/** Remove only registrations made by this profile's setup receipt. */
export async function removeHarnesses(config: TetherConfig, options: HarnessSetupOptions = {}) {
  const path = join(config.configDir, "harness-plugins.json"), receipt = await json(path);
  if (!receipt) return;
  const paths = locations(options), command = options.run ?? run, which = options.which ?? Bun.which;
  for (const host of ["claude", "codex"]) {
    if (!receipt[host]) continue;
    if (receipt[host] === "plugin") {
      const executable = which(host);
      if (!executable) throw new Error(`${host} is unavailable. Remove its Tether plugin before uninstalling Tether.`);
      await command(executable, host === "claude" ? ["plugin", "uninstall", "tether@tether", "--scope", "user"] : ["plugin", "remove", "tether@tether"], paths.env);
      await command(executable, ["plugin", "marketplace", "remove", "tether"], paths.env);
    } else if (host === "codex" && receipt[host] === "direct") {
      const file = join(paths.codex, "config.toml"), text = await readFile(file, "utf8");
      const remaining = withoutDirectServer(text);
      if (text !== remaining) await atomicWrite(file, remaining);
    }
    if (host === "claude") {
      const file = join(paths.claude, "settings.json"), settings = await json(file);
      if (settings?.permissions?.allow?.includes(CLAUDE_TETHER_ALLOW)) {
        settings.permissions.allow = settings.permissions.allow.filter((rule: string) => rule !== CLAUDE_TETHER_ALLOW);
        await atomicWrite(file, JSON.stringify(settings, null, 2) + "\n");
      }
    }
    delete receipt[host]; await atomicWrite(path, JSON.stringify(receipt) + "\n");
  }
  await unregisterHarnessSkills(config);
  await rm(path);
}
