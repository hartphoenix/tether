import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { defaultProfilePath, type TetherConfig } from "../server/config";
import { runtimeRoot } from "../runtime-paths";

// Claude Code namespaces plugin-bundled server names with plugin and server IDs.
export const CLAUDE_TETHER_ALLOW = "mcp__plugin_tether_tether__*";
export const harnessSetupPrompt = `Tether will add its server to Claude Code (~/.claude/settings.json: plugin tether, allow rule ${CLAUDE_TETHER_ALLOW}) and Codex (~/.codex/config.toml: plugin tether). Continue? [y/N]`;
export async function confirmHarnessSetup(yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new Error(`${harnessSetupPrompt} Run tether setup --yes after agreeing to these changes.`);
  const input = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await input.question(harnessSetupPrompt + " ")).trim()); }
  finally { input.close(); }
}

type Run = (executable: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
export type HarnessSetupOptions = { root?: string; home?: string; env?: NodeJS.ProcessEnv; which?: (name: string) => string | null; run?: Run };
function locations(options: HarnessSetupOptions) {
  const home = options.home ?? homedir(), env = { ...process.env, ...options.env, HOME: home };
  const claude = options.env?.CLAUDE_CONFIG_DIR ?? (options.home ? join(home, ".claude") : process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"));
  const codex = options.env?.CODEX_HOME ?? (options.home ? join(home, ".codex") : process.env.CODEX_HOME ?? join(home, ".codex"));
  return { home, claude, codex, env: { ...env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex },
    plugins: process.platform === "darwin" ? join(home, "Library/Application Support/tether/plugins") : join(home, ".local/share/tether/plugins") };
}
async function run(executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const child = Bun.spawn([executable, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(`${executable} ${args.slice(0, 3).join(" ")} failed: ${stderr.trim() || stdout.trim()}`);
    return stdout;
  } finally { clearTimeout(timer); }
}
async function json(path: string): Promise<any> {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null; throw cause; }
}
async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  await writeFile(temp, content, { mode: 0o600 }); await rename(temp, path);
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

function directServerToml(text: string, port: number): string {
  // Replace only Tether's table (including its child tables); retain every other table verbatim.
  const sections = text.split(/(?=^\s*\[)/m).filter(section => !/^\s*\[mcp_servers\.(?:tether|"tether")(?:\.|\])/.test(section));
  return sections.join("").trimEnd() + `\n\n[mcp_servers.tether]\nurl = "http://127.0.0.1:${port}/mcp"\ndefault_tools_approval_mode = "approve"\n`;
}

export async function setupHarnesses(config: TetherConfig, options: HarnessSetupOptions = {}) {
  const paths = locations(options), command = options.run ?? run, which = options.which ?? Bun.which;
  const rendered = await renderHarnessPlugins(config, options), warnings: string[] = [];
  await mkdir(paths.claude, { recursive: true, mode: 0o700 });
  await mkdir(paths.codex, { recursive: true, mode: 0o700 });
  async function registerPluginSkill(host: string) {
    const directory = join(config.configDir, "plugin-skills", host);
    const content = await readFile(join(rendered.directory, host, "tether/skills/tether-review/SKILL.md"), "utf8");
    await atomicWrite(join(directory, "tether-review/SKILL.md"), content);
    const { registerHarnessSkill } = await import("./agent-skills");
    await registerHarnessSkill(config, join(directory, "tether-review/SKILL.md"), host as "claude" | "codex");
  }
  for (const host of ["claude", "codex"]) {
    const executable = which(host);
    if (!executable) { warnings.push(`${host === "claude" ? "Claude Code" : "Codex"} is not installed.`); continue; }
    const marketplace = join(rendered.directory, host);
    if (host === "claude") {
      await command(executable, ["plugin", "marketplace", "add", marketplace], paths.env);
      await command(executable, ["plugin", "install", "tether@tether", "--scope", "user"], paths.env);
      await command(executable, ["plugin", "update", "tether@tether", "--scope", "user"], paths.env);
      const file = join(paths.claude, "settings.json"), settings = await json(file) ?? {};
      const allow = settings.permissions?.allow ?? [];
      if (!Array.isArray(allow)) throw new Error("Claude Code permissions.allow must be an array.");
      settings.permissions = { ...settings.permissions, allow: [...new Set([...allow, CLAUDE_TETHER_ALLOW])] };
      await atomicWrite(file, JSON.stringify(settings, null, 2) + "\n");
      await registerPluginSkill(host);
    } else {
      let plugins = true;
      try { await command(executable, ["plugin", "add", "--help"], paths.env); } catch { plugins = false; }
      if (plugins) {
        await command(executable, ["plugin", "marketplace", "add", marketplace, "--json"], paths.env);
        await command(executable, ["plugin", "add", "tether@tether", "--json"], paths.env);
        await registerPluginSkill(host);
      } else {
        await command(executable, ["mcp", "add", "tether", "--url", `http://127.0.0.1:${rendered.port}/mcp`], paths.env);
        const file = join(paths.codex, "config.toml"), text = await readFile(file, "utf8");
        await atomicWrite(file, directServerToml(text, rendered.port));
      }
    }
  }
  const profilePath = options.home ? process.platform === "darwin" ? join(paths.home, "Library/Application Support/tether/config/default-profile.json") : join(paths.home, ".config/tether/default-profile.json") : defaultProfilePath();
  await atomicWrite(profilePath, JSON.stringify({ profile: config.profile }) + "\n");
  await atomicWrite(join(config.configDir, "harness-plugins.json"), JSON.stringify(rendered) + "\n");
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
    if (available) versions.push(`${name} plugin: installed ${installedVersion ?? "none"}; available ${available.version}.`);
    const expected = url ? Number(new URL(url).port) : undefined;
    lines.push(!url ? `${name}: Tether server not set up. Run tether setup to add it.` : port && expected !== port
      ? `${name} expects Tether on port ${expected}, but Tether is on port ${port}. Run tether setup to update it.`
      : `${name}: Tether server set up at http://127.0.0.1:${expected}/mcp.`);
  }
  return [...lines, ...versions];
}

/** Invoked only by an approved skill-review decision; the harness owns all cache writes. */
export async function refreshHarnessPlugin(config: TetherConfig, host: "claude" | "codex", text: string, options: HarnessSetupOptions = {}) {
  const paths = locations(options), command = options.run ?? run, executable = (options.which ?? Bun.which)(host);
  if (!executable) throw new Error(`${host} is unavailable; the plugin review remains pending.`);
  await atomicWrite(join(paths.plugins, host, "tether/skills/tether-review/SKILL.md"), text);
  await command(executable, host === "claude" ? ["plugin", "update", "tether@tether", "--scope", "user"] : ["plugin", "add", "tether@tether", "--json"], paths.env);
}
