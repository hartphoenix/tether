import { tetherCommand } from "../src/server/command";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, chmod, lstat, stat, readlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { defaultProfilePath, resolveConfig } from "../src/server/config";
import { bundleDoctor, bundleReport, reconcileBundle, removeBundle, CLAUDE_TETHER_ALLOW, CODEX_PLUGIN_VERSION, type BundleOptions } from "../src/cli/bundle";
import { welcomeGuide } from "../src/onboarding";
import { handleMcp } from "../src/server/mcp";
import { hostContactRecorder, readHostContacts } from "../src/server/host-contacts";
import { fakeAgentHosts } from "./fake-agent-hosts";
import { version as packageVersion } from "../package.json";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });

async function fakeHome(port = 45300) {
  const home = await mkdtemp("/tmp/tether-bundle-test-"); directories.push(home);
  const config = resolveConfig({ profile: "bundle", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true });
  await writeFile(join(config.runtimeDir, "listener.json"), JSON.stringify({ port }));
  const hosts = fakeAgentHosts(join(home, ".codex"));
  const options: BundleOptions = { home, installRoot: null, which: name => name, run: hosts.run, hosts: async () => [] };
  const plugins = join(home, "Library/Application Support/tether/plugins");
  const settings = join(home, ".claude/settings.json");
  return { home, config, hosts, options, plugins, settings, doctor: () => bundleDoctor(config, options) };
}
const states = (outcomes: Array<{ part: string; state: string }>) => Object.fromEntries(outcomes.map(outcome => [outcome.part, outcome.state]));

test("one setup run installs the bundle into every host found, asks nothing, and leaves doctor with no difference", async () => {
  const f = await fakeHome();
  await mkdir(join(f.home, ".claude"));
  await writeFile(f.settings, JSON.stringify({ permissions: { deny: ["Bash(rm *)"], allow: ["Read"] }, unrelated: true }));
  const { outcomes, defaultProfile } = await reconcileBundle(f.config, "setup", f.options);
  expect(states(outcomes)).toEqual({ claude_plugin_files: "changed", claude_plugin: "changed", claude_permission: "changed", codex_plugin_files: "changed", codex_plugin: "changed", guide: "changed" });
  expect(f.hosts.state.claude).toMatchObject({ installed: true, enabled: true });
  expect(f.hosts.state.codex).toMatchObject({ installed: true, enabled: true });
  expect(await Bun.file(f.settings).json()).toEqual({ permissions: { deny: ["Bash(rm *)"], allow: ["Read", CLAUDE_TETHER_ALLOW] }, unrelated: true });
  // Both skills ride in each plugin; the plugin names its host so the service can record who reached it.
  for (const host of ["claude", "codex"]) for (const skill of ["tether-review", "tetherball"]) expect(await Bun.file(join(f.plugins, host, `tether/skills/${skill}/SKILL.md`)).exists()).toBe(true);
  expect((await Bun.file(join(f.plugins, "codex/tether/.mcp.json")).json()).mcpServers.tether).toMatchObject({ url: "http://127.0.0.1:45300/mcp?host=codex", env_http_headers: { "Tether-Paseo-Agent-Id": "PASEO_AGENT_ID" } });
  expect(await readFile(join(f.plugins, "claude/tether/.mcp.json"), "utf8")).toContain("http://127.0.0.1:45300/mcp?host=claude&callerAgentId=${PASEO_AGENT_ID:-}");
  expect(await Bun.file(join(f.config.configDir, "harness-plugins.json")).json()).toEqual({ claude: "plugin", codex: "plugin" });
  expect(defaultProfile).toBe("bundle");
  const report = bundleReport(outcomes);
  expect(report).toContain("  Installed the Tether plugin in Claude Code.");
  expect(report).toContain("Changed outside Tether's folders:");
  expect(report).toContain("  ~/.claude/settings.json: one rule that lets Tether's tools run without asking");
  expect(report.some(line => line.startsWith("Not done"))).toBe(false);
  expect((await f.doctor()).differences).toEqual([]);
  // A second run changes nothing, and leaves an unchanged settings file untouched.
  const before = await stat(f.settings);
  expect(bundleReport((await reconcileBundle(f.config, "setup", f.options)).outcomes)).toEqual(["Nothing needed changing."]);
  expect((await stat(f.settings)).mtimeMs).toBe(before.mtimeMs);
});

test("setup limited to one agent host touches only that host's parts: no other host, no Paseo, login item or guide, and no default profile", async () => {
  const f = await fakeHome();
  let discovered = false;
  const options: BundleOptions = { ...f.options, hosts: async () => { discovered = true; return []; } };
  const profile = defaultProfilePath(f.home, { HOME: f.home });
  const { outcomes, defaultProfile } = await reconcileBundle(f.config, "setup", { ...options, agentHost: "codex" });
  expect(states(outcomes)).toEqual({ codex_plugin_files: "changed", codex_plugin: "changed" });
  expect(defaultProfile).toBeUndefined();
  expect(discovered).toBe(false);
  expect(f.hosts.state.claude.installed).toBe(false);
  expect(f.hosts.state.codex.installed).toBe(true);
  expect(await Bun.file(f.settings).exists()).toBe(false);
  expect(await Bun.file((await welcomeGuide(f.config)).path).exists()).toBe(false);
  expect(await Bun.file(profile).exists()).toBe(false);
  // The same run without the limit does all of them, so the checks above can tell.
  expect((await reconcileBundle(f.config, "setup", options)).defaultProfile).toBe("bundle");
  expect(await Bun.file(profile).exists()).toBe(true);
  expect(await Bun.file((await welcomeGuide(f.config)).path).exists()).toBe(true);
  expect(discovered).toBe(true);
});

test("setup adds Paseo's plugin only while Paseo runs, names the fix when it doesn't, and notes an untested version", async () => {
  const f = await fakeHome();
  const base = join(f.home, "install"), installRoot = join(base, "releases/one"), bin = join(f.home, "paseo-bin");
  await mkdir(join(installRoot, "integrations/paseo"), { recursive: true }); await symlink(installRoot, join(base, "current"));
  // A stand-in Paseo CLI whose plugin commands work only while `running` exists, as the real one needs its daemon.
  await mkdir(bin);
  const cli = join(bin, "paseo");
  await writeFile(cli, `#!/bin/sh\ndir="$(dirname "$0")"\n[ -f "$dir/running" ] || exit 1\ncase "$2" in\n  ls) cat "$dir/plugins.json" 2>/dev/null || echo '[]';;\n  install) entry="{\\"id\\":\\"tether\\",\\"path\\":\\"$3\\",\\"enabled\\":true,\\"status\\":\\"running\\"}"; echo "[$entry]" > "$dir/plugins.json"; echo "$entry";;\n  *) exit 1;;\nesac\n`);
  await chmod(cli, 0o755);
  const paseoHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = join(f.home, ".paseo");
  try {
    const options: BundleOptions = { ...f.options, installRoot, skip: ["login_item"], hosts: async () => [{ id: "paseo", cli, version: "0.19.0", installed: true, active: false, connected: false }] };
    const paseo = async () => (await reconcileBundle(f.config, "setup", options)).outcomes.find(outcome => outcome.part === "paseo_plugin");
    expect(await paseo()).toEqual({ part: "paseo_plugin", state: "failed", message: `Paseo: Couldn't reach Paseo; it may not be running. Open Paseo, then run ${tetherCommand("setup")} again.` });
    await writeFile(join(bin, "running"), "");
    expect(await paseo()).toMatchObject({ state: "changed", message: "Added the Tether plugin to Paseo. Tested with Paseo 0.18.2, 0.19.1, 0.20.2, 0.22.2 and 0.22.4; detected 0.19.0. If a Paseo change breaks panels, turn off custom Tether panels in Settings → Tether." });
    expect(await paseo()).toMatchObject({ state: "ok" });
  } finally {
    if (paseoHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = paseoHome;
  }
});

test("setup repairs each thing doctor names", async () => {
  const f = await fakeHome();
  await reconcileBundle(f.config, "setup", f.options);
  const breakages: Array<[string, string, () => Promise<unknown>]> = [
    ["claude_plugin_files", "differs", () => writeFile(join(f.config.runtimeDir, "listener.json"), '{"port":45301}')],
    ["claude_plugin", "disabled", async () => { f.hosts.state.claude.enabled = false; }],
    ["claude_plugin", "missing", async () => { f.hosts.state.claude.installed = false; }],
    ["claude_permission", "missing", async () => writeFile(f.settings, "{}")],
    ["codex_plugin", "disabled", async () => { f.hosts.state.codex.enabled = false; }],
    ["codex_plugin", "differs", () => writeFile(join(f.home, `.codex/plugins/cache/tether/tether/${packageVersion}/.mcp.json`), "{}")],
    ["codex_plugin", "missing", async () => { f.hosts.state.codex.installed = false; }],
    ["guide", "differs", async () => { const guide = await welcomeGuide(f.config); await writeFile(guide.path, "old guide"); await writeFile(join(f.config.configDir, "guide.json"), JSON.stringify({ sha256: new Bun.CryptoHasher("sha256").update("old guide").digest("hex") })); }],
    ["guide", "missing", async () => rm((await welcomeGuide(f.config)).path)],
  ];
  for (const [part, state, breakIt] of breakages) {
    await breakIt();
    const { differences } = await f.doctor();
    expect(differences.find(item => item.part === part), `${part} ${state}`).toMatchObject({ state, message: expect.stringContaining(`Run ${tetherCommand("setup")}`) });
    await reconcileBundle(f.config, "setup", f.options);
    expect((await f.doctor()).differences, `${part} ${state} after setup`).toEqual([]);
  }
});

test("doctor reports a host it could not check as its own state, never as not set up", async () => {
  const f = await fakeHome();
  await reconcileBundle(f.config, "setup", f.options);
  f.hosts.state.codex.listFails = true;
  expect((await f.doctor()).differences).toEqual([{ part: "codex_plugin", state: "could_not_check", message: "Codex: could not check. codex plugin list failed: timed out" }]);
  // Without a recorded port, the plugin files cannot be checked either.
  f.hosts.state.codex.listFails = false;
  await rm(join(f.config.runtimeDir, "listener.json"));
  expect((await f.doctor()).differences.map(item => [item.part, item.state])).toEqual([["claude_plugin_files", "could_not_check"], ["codex_plugin_files", "could_not_check"], ["codex_plugin", "could_not_check"]]);
});

test("doctor reports available, set up, connected and differing host states", async () => {
  const f = await fakeHome();
  const hostStates = async () => Object.fromEntries((await f.doctor()).hosts.map(item => [item.host, item.state]));
  expect(await hostStates()).toEqual({ claude: "available", codex: "available" });
  // A host doctor could not check is never offered as available, even when Tether was never installed into it.
  await mkdir(join(f.home, ".codex"));
  f.hosts.state.codex.listFails = true;
  expect(await hostStates()).toEqual({ claude: "available", codex: "differs" });
  f.hosts.state.codex.listFails = false;
  await reconcileBundle(f.config, "setup", f.options);
  expect(await hostStates()).toEqual({ claude: "set_up", codex: "set_up" });
  await writeFile(join(f.config.configDir, "host-contacts.json"), JSON.stringify({ claude: "2026-11-18T12:00:00.000Z" }));
  expect(await hostStates()).toEqual({ claude: "connected", codex: "set_up" });
  f.hosts.state.claude.enabled = false;
  expect((await f.doctor()).hosts.find(item => item.host === "claude")).toMatchObject({ state: "differs", differences: [`Claude Code: The Tether plugin is turned off. Run ${tetherCommand("setup")} to fix it.`] });
});

test("doctor and uninstall read a signed-in Codex's plugin without waiting on its remote catalog", async () => {
  const f = await fakeHome();
  await reconcileBundle(f.config, "setup", f.options);
  f.hosts.state.codex.signedIn = true;
  expect((await f.doctor()).differences).toEqual([]);
  f.hosts.state.codex.enabled = false;
  expect((await f.doctor()).differences.map(item => [item.part, item.state])).toEqual([["codex_plugin", "disabled"]]);
  expect((await removeBundle(f.config, f.options)).removed).toContain("The Tether plugin in Codex");
  expect(f.hosts.state.codex).toMatchObject({ marketplace: null, installed: false });
});

test("an update restores only what Tether owns and never connects or re-enables anything", async () => {
  const f = await fakeHome();
  // An install that never set up the agent hosts stays that way.
  await reconcileBundle(f.config, "update", f.options);
  expect(f.hosts.state.calls).toEqual([]);
  expect(await Bun.file(f.plugins).exists()).toBe(false);
  await reconcileBundle(f.config, "setup", f.options);
  // The person turns things off and removes the rule; then a new release arrives on a new port.
  f.hosts.state.claude.enabled = false; f.hosts.state.codex.enabled = false;
  await writeFile(f.settings, JSON.stringify({ permissions: { allow: [] } }));
  await writeFile(join(f.config.runtimeDir, "listener.json"), '{"port":45302}');
  f.hosts.state.calls.length = 0;
  const { outcomes } = await reconcileBundle(f.config, "update", f.options);
  expect(states(outcomes)).toMatchObject({ claude_plugin_files: "changed", codex_plugin_files: "changed", claude_plugin: "disabled", claude_permission: "missing", codex_plugin: "disabled" });
  expect(f.hosts.state.calls.filter(call => !call.includes("list"))).toEqual([]);
  expect(f.hosts.state.claude.enabled || f.hosts.state.codex.enabled).toBe(false);
  expect((await Bun.file(f.settings).json()).permissions.allow).toEqual([]);
  expect((await Bun.file(join(f.plugins, "claude/tether/.mcp.json")).json()).mcpServers.tether.url).toContain(":45302/");
  // An enabled Codex holds its own copy, so an update refreshes it.
  f.hosts.state.codex.enabled = true;
  expect(states((await reconcileBundle(f.config, "update", f.options)).outcomes).codex_plugin).toBe("changed");
  expect((await Bun.file(join(f.home, `.codex/plugins/cache/tether/tether/${packageVersion}/.mcp.json`)).json()).mcpServers.tether.url).toContain(":45302/");
});

test("plugin skills update without review, and an edited guide stays the person's", async () => {
  const f = await fakeHome();
  await reconcileBundle(f.config, "setup", f.options);
  const skill = join(f.plugins, "claude/tether/skills/tether-review/SKILL.md");
  await writeFile(skill, "edited");
  await reconcileBundle(f.config, "update", f.options);
  expect(await readFile(skill, "utf8")).toBe(await readFile(join(import.meta.dir, "../integrations/agents/tether-review/SKILL.md"), "utf8"));
  const guide = await welcomeGuide(f.config);
  await writeFile(guide.path, "My practice notes");
  expect(states((await reconcileBundle(f.config, "setup", f.options)).outcomes).guide).toBe("ok");
  expect(await readFile(guide.path, "utf8")).toBe("My practice notes");
  // An update never recreates a guide the person deleted.
  await rm(guide.path);
  await reconcileBundle(f.config, "update", f.options);
  expect(await Bun.file(guide.path).exists()).toBe(false);
});

test("a part that fails does not stop the others, and the receipt already names it", async () => {
  const f = await fakeHome();
  f.hosts.state.failOn = "claude plugin install";
  const { outcomes } = await reconcileBundle(f.config, "setup", f.options);
  expect(states(outcomes)).toMatchObject({ claude_plugin: "failed", claude_permission: "changed", codex_plugin: "changed", guide: "changed" });
  expect(bundleReport(outcomes)).toContain("  Claude Code: claude plugin install tether@tether failed: simulated");
  expect(await Bun.file(join(f.config.configDir, "harness-plugins.json")).json()).toEqual({ claude: "plugin", codex: "plugin" });
});

test("uninstall after an install that stopped halfway removes what was installed and preserves the rest", async () => {
  const f = await fakeHome();
  await mkdir(join(f.home, ".claude"));
  await writeFile(f.settings, JSON.stringify({ permissions: { allow: ["Read", "mcp__other__*"] }, enabledPlugins: { "other@other": true } }));
  // The run stops after Codex's marketplace was added, before its plugin.
  f.hosts.state.failOn = "codex plugin add tether@tether";
  await reconcileBundle(f.config, "setup", f.options);
  expect(f.hosts.state.codex).toMatchObject({ marketplace: expect.any(String), installed: false });
  f.hosts.state.failOn = null;
  const { removed } = await removeBundle(f.config, f.options);
  expect(removed).toEqual(["The Tether plugin in Claude Code", "Claude Code's permission rule for Tether", "The Tether plugin in Codex"]);
  expect(f.hosts.state.claude).toMatchObject({ marketplace: null, installed: false });
  expect(f.hosts.state.codex).toMatchObject({ marketplace: null, installed: false });
  expect(await Bun.file(f.settings).json()).toEqual({ permissions: { allow: ["Read", "mcp__other__*"] }, enabledPlugins: { "other@other": true } });
  expect(await Bun.file(join(f.config.configDir, "harness-plugins.json")).exists()).toBe(false);
  // A second uninstall has nothing to do.
  const count = f.hosts.state.calls.length;
  expect(await removeBundle(f.config, f.options)).toEqual({ removed: [], kept: [] });
  expect(f.hosts.state.calls).toHaveLength(count);
});

test("a Codex connected the older way moves to the plugin, and one without plugins fails alone", async () => {
  const f = await fakeHome();
  const toml = join(f.home, ".codex/config.toml");
  await mkdir(join(f.home, ".codex"), { recursive: true });
  await writeFile(toml, 'model = "test"\n[mcp_servers.tether]\nurl = "http://127.0.0.1:1/mcp"\n[mcp_servers.other]\nurl = "https://example.com"\n');
  await mkdir(f.config.configDir, { recursive: true });
  await writeFile(join(f.config.configDir, "harness-plugins.json"), '{"codex":"direct"}');
  expect((await f.doctor()).differences.find(item => item.part === "codex_plugin")?.message).toBe(`Codex: Tether is connected the older way, without its plugin. Run ${tetherCommand("setup")} to fix it.`);
  // An update leaves an older connection alone.
  await reconcileBundle(f.config, "update", f.options);
  expect(f.hosts.state.codex.installed).toBe(false);
  await reconcileBundle(f.config, "setup", f.options);
  expect(f.hosts.state.codex.installed).toBe(true);
  expect(Bun.TOML.parse(await readFile(toml, "utf8"))).toEqual({ model: "test", mcp_servers: { other: { url: "https://example.com" } } });
  expect((await Bun.file(join(f.config.configDir, "harness-plugins.json")).json()).codex).toBe("plugin");

  const g = await fakeHome();
  g.hosts.state.codex.plugins = false; g.hosts.state.codex.cliVersion = "0.150.0";
  const { outcomes } = await reconcileBundle(g.config, "setup", g.options);
  expect(outcomes.find(outcome => outcome.part === "codex_plugin")).toMatchObject({ state: "failed", message: `Codex: This Codex can't install plugins. Update Codex to ${CODEX_PLUGIN_VERSION} or later, then run ${tetherCommand("setup")}.` });
  expect(g.hosts.state.claude.installed).toBe(true);
  expect(await Bun.file(join(g.config.configDir, "harness-plugins.json")).json()).toEqual({ claude: "plugin" });

  // Only an older Codex is called too old: a Codex that can't run, or a current one whose command fails, gives the real cause.
  const h = await fakeHome();
  h.hosts.state.failOn = "codex";
  expect((await reconcileBundle(h.config, "setup", h.options)).outcomes.find(outcome => outcome.part === "codex_plugin")).toMatchObject({ state: "failed", message: "Codex: codex plugin add --help failed: simulated" });
  h.hosts.state.failOn = "codex plugin add --help";
  expect((await reconcileBundle(h.config, "setup", h.options)).outcomes.find(outcome => outcome.part === "codex_plugin")).toMatchObject({ state: "failed", message: "Codex: codex plugin add --help failed: simulated" });
});

test("uninstall removes a recorded older Codex entry only when the receipt names it", async () => {
  const f = await fakeHome();
  const toml = join(f.home, ".codex/config.toml"), content = 'model = "test"\n[mcp_servers.tether]\nurl = "http://127.0.0.1:45202/mcp"\n[mcp_servers.other]\nurl = "https://example.com"\n';
  await mkdir(join(f.home, ".codex"), { recursive: true }); await writeFile(toml, content);
  await removeBundle(f.config, f.options); expect(await readFile(toml, "utf8")).toBe(content);
  await mkdir(f.config.configDir, { recursive: true });
  await writeFile(join(f.config.configDir, "harness-plugins.json"), '{"codex":"direct"}');
  await removeBundle(f.config, { ...f.options, run: async () => { throw new Error("No native removal for a direct entry"); } });
  expect(Bun.TOML.parse(await readFile(toml, "utf8"))).toEqual({ model: "test", mcp_servers: { other: { url: "https://example.com" } } });
});

test("hosts that are absent are skipped by name, and Claude Code's settings keep their link and mode", async () => {
  const f = await fakeHome();
  await mkdir(join(f.home, ".claude"));
  const target = join(f.home, "dotfiles-settings.json");
  await writeFile(target, '{"permissions":{"allow":["Read"]},"other":42}'); await chmod(target, 0o640); await symlink(target, f.settings);
  const { outcomes } = await reconcileBundle(f.config, "setup", { ...f.options, which: name => name === "claude" ? name : null });
  expect(outcomes.find(outcome => outcome.part === "codex_plugin")).toEqual({ part: "codex_plugin", state: "not_found", message: "Codex wasn't found on PATH, so it was skipped." });
  expect((await lstat(f.settings)).isSymbolicLink()).toBe(true); expect(await readlink(f.settings)).toBe(target);
  expect((await stat(target)).mode & 0o777).toBe(0o640);
  expect(await Bun.file(target).json()).toEqual({ permissions: { allow: ["Read", CLAUDE_TETHER_ALLOW] }, other: 42 });
});

test("the service records when each agent host reaches it, and doctor reports it", async () => {
  const f = await fakeHome();
  let clock = new Date("2026-11-18T12:00:00Z");
  const record = hostContactRecorder(f.config, () => clock);
  const initialize = (query: string) => handleMcp(new Request(`http://127.0.0.1/mcp${query}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) }), async () => ({}), "test", () => ({ error: { code: "x", message: "x" } }), record);
  expect((await f.doctor()).hosts.map(item => item.message)).toEqual(["Claude Code hasn't reached Tether yet.", "Codex hasn't reached Tether yet."]);
  await initialize("?host=claude&callerAgentId=");
  await initialize("?host=elsewhere");
  clock = new Date("2026-11-18T12:00:30Z"); await initialize("?host=claude");
  await Bun.sleep(50);
  expect(await readHostContacts(f.config)).toEqual({ claude: "2026-11-18T12:00:00.000Z" });
  clock = new Date("2026-11-18T12:05:00Z"); await initialize("?host=codex"); await initialize("?host=claude");
  await Bun.sleep(50);
  expect(await readHostContacts(f.config)).toEqual({ claude: "2026-11-18T12:05:00.000Z", codex: "2026-11-18T12:05:00.000Z" });
  expect((await f.doctor()).hosts[0]).toMatchObject({ host: "claude", lastReached: "2026-11-18T12:05:00.000Z", message: "Claude Code last reached Tether at 2026-11-18T12:05:00.000Z." });
});

async function homeSnapshot(home: string, directory = ""): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  for (const entry of await readdir(join(home, directory), { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stat = await lstat(join(home, path), { bigint: true });
    snapshot.set(path, `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    if (entry.isDirectory()) for (const [child, fingerprint] of await homeSnapshot(home, path)) snapshot.set(child, fingerprint);
  }
  return snapshot;
}

test("tether setup asks nothing, opens nothing, reports what it did and registers the guide", async () => {
  const { runCli } = await import("../src/cli/main");
  const { createDaemon } = await import("../src/server/server");
  const f = await fakeHome();
  const daemon = createDaemon({ config: f.config, web: () => new Response("test") }); await daemon.ready;
  try {
    let opened = 0;
    const host = { id: "browser" as const, detect: async () => true, capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: false }), openView: async () => { opened++; throw new Error("Setup must not open a view"); }, openExternal: async () => { opened++; } };
    const dependencies = { config: f.config, host, harnessSetup: f.options, env: { TETHER_SETUP_SKIP: "login_item,paseo_plugin" } };
    const before = await homeSnapshot(f.home);
    const result = await runCli(["setup"], dependencies);
    const after = await homeSnapshot(f.home);
    const written = [...after.keys()].filter(path => before.get(path) !== after.get(path)).sort();
    console.log(`Setup writes in fake home (relative paths):\n${written.join("\n")}`);
    const pluginRoots = [
      "Library/Application Support/tether/plugins/claude/tether",
      "Library/Application Support/tether/plugins/codex/tether",
      `.codex/plugins/cache/tether/tether/${packageVersion}`,
    ];
    const skills = written.filter(path => path.split("/").includes("skills"));
    expect(skills.filter(path => !pluginRoots.some(root => path.startsWith(`${root}/skills/`) || path === `${root}/skills`))).toEqual([]);
    for (const root of pluginRoots) {
      for (const skill of ["tether-review", "tetherball"]) expect(skills).toContain(`${root}/skills/${skill}/SKILL.md`);
    }
    expect(result.exitCode).toBe(0);
    if (!result.response.ok) throw new Error("setup failed");
    const data = result.response.data as { path: string; report: string[]; next: string; defaultProfile: string };
    expect(opened).toBe(0);
    expect(data.report).toContain("Done:");
    expect(data.report).toContain("  Installed the Tether plugin in Claude Code.");
    const repeated = await runCli(["setup"], dependencies);
    expect(repeated.response).toMatchObject({ ok: true, data: { report: ["Nothing needed changing."] } });
    expect(data.next).toContain("start a new one");
    expect(data.defaultProfile).toBe("bundle");
    // Agents reach the running service's port.
    expect((await Bun.file(join(f.plugins, "codex/tether/.mcp.json")).json()).mcpServers.tether.url).toBe(`http://127.0.0.1:${daemon.port}/mcp?host=codex`);
    const folio = await runCli(["folio", "list"], { config: f.config });
    expect(JSON.stringify(folio.response)).toContain(data.path);
    const doctor = await runCli(["doctor"], { config: f.config, harnessSetup: f.options });
    expect(doctor.response.ok && (doctor.response.data as { report: string[] }).report[0]).toBe("Everything Tether installs is in place.");
  } finally { await daemon.stop(); }
});

test("setup removes obsolete records, preserves existing skills, and restores a missing guide", async () => {
  const { runCli } = await import("../src/cli/main");
  const { createDaemon } = await import("../src/server/server");
  const f = await fakeHome();
  const daemon = createDaemon({ config: f.config, web: () => new Response("test") });
  await daemon.ready;
  try {
    const dependencies = { config: f.config, harnessSetup: f.options, env: { TETHER_SETUP_SKIP: "login_item,paseo_plugin" } };
    const skills = join(f.home, "skills");
    expect((await runCli(["setup"], dependencies)).exitCode).toBe(0);
    const path = join(skills, "tether-review", "SKILL.md");
    const edited = Buffer.from("---\nname: tether-review\n---\n\nMy local instructions.\n");
    await mkdir(join(skills, "tether-review"), { recursive: true });
    await writeFile(path, edited);
    const guide = (await welcomeGuide(f.config)).path;
    const originalGuide = await readFile(guide);
    await rm(guide);
    const records = ["agent-skills.json", "tetherball-offer.json"].map(name => join(f.config.configDir, name));
    await writeFile(records[0]!, JSON.stringify([{ path }]));
    await symlink(path, records[1]!);

    expect((await runCli(["setup"], dependencies)).exitCode).toBe(0);
    for (const record of records) await expect(lstat(record)).rejects.toHaveProperty("code", "ENOENT");
    expect(await readFile(path)).toEqual(edited);
    expect(await readFile(guide)).toEqual(originalGuide);
  } finally { await daemon.stop(); }
});

test("doctor labels a missing guide", async () => {
  const { runCli } = await import("../src/cli/main");
  const f = await fakeHome();
  const result = await runCli(["doctor"], { config: f.config, harnessSetup: f.options });
  if (!result.response.ok) throw new Error(JSON.stringify(result.response.error));
  const { report } = result.response.data as { report: string[] };
  expect(report.some(line => line.startsWith("Guide: "))).toBe(true);
  expect(report.some(line => line.includes("undefined"))).toBe(false);
});

test("doctor ends with what the last update's Paseo reload did, dated as history", async () => {
  const { runCli } = await import("../src/cli/main");
  const { writeUpdateState } = await import("../src/server/updates");
  const f = await fakeHome();
  await mkdir(f.config.configDir, { recursive: true });
  // Early on 4 December in UTC is still 3 December in the user's time zone: the date is the user's own.
  await writeUpdateState(f.config, { paseoReload: { at: "2026-12-04T02:00:00.000Z", version: "0.2.1", line: "Paseo: reloaded Tether's plugin." } });
  const zone = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  try {
    const result = await runCli(["doctor"], { config: f.config, harnessSetup: f.options });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response.error));
    const { report } = result.response.data as { report: string[] };
    expect(report.slice(-2)).toEqual(["On 2026-12-03, the update to 0.2.1 did this (history, not the current state):", "  Paseo: reloaded Tether's plugin."]);
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
});

test("doctor reports a missing host without reporting its last contact", async () => {
  const { runCli } = await import("../src/cli/main");
  const f = await fakeHome();
  const harnessSetup = { ...f.options, which: (name: string) => name === "claude" ? null : name };
  const result = await runCli(["doctor"], { config: f.config, harnessSetup });
  if (!result.response.ok) throw new Error(JSON.stringify(result.response.error));
  const { report } = result.response.data as { report: string[] };
  expect(report).toContain("Claude Code wasn't found on PATH, so it was skipped.");
  expect(report).not.toContain("Claude Code hasn't reached Tether yet.");
});

test("uninstall removes what it can reach when one host is missing from PATH, and names how to remove that host's plugin", async () => {
  const f = await fakeHome();
  await reconcileBundle(f.config, "setup", f.options);
  const withoutClaude = { ...f.options, which: (name: string) => name === "claude" ? null : name };
  expect(await removeBundle(f.config, withoutClaude)).toEqual({
    removed: ["Claude Code's permission rule for Tether", "The Tether plugin in Codex"],
    kept: ["Claude Code wasn't found on PATH, so its Tether plugin wasn't removed. Where Claude Code is installed, run `claude plugin uninstall tether@tether --scope user; claude plugin marketplace remove tether`."],
  });
  expect((await Bun.file(f.settings).json()).permissions.allow).toEqual([]);
  expect(f.hosts.state.codex).toMatchObject({ installed: false, marketplace: null });
  expect(await Bun.file(join(f.config.configDir, "harness-plugins.json")).json()).toEqual({ claude: "plugin" });
  expect(await removeBundle(f.config, f.options)).toEqual({ removed: ["The Tether plugin in Claude Code"], kept: [] });
  expect(f.hosts.state.claude.installed).toBe(false);
});

test("uninstall with both hosts missing from PATH names each plugin it left", async () => {
  const f = await fakeHome();
  await reconcileBundle(f.config, "setup", f.options);
  const { removed, kept } = await removeBundle(f.config, { ...f.options, which: () => null });
  expect(removed).toEqual(["Claude Code's permission rule for Tether"]);
  expect(kept).toEqual([
    "Claude Code wasn't found on PATH, so its Tether plugin wasn't removed. Where Claude Code is installed, run `claude plugin uninstall tether@tether --scope user; claude plugin marketplace remove tether`.",
    "Codex wasn't found on PATH, so its Tether plugin wasn't removed. Where Codex is installed, run `codex plugin remove tether@tether; codex plugin marketplace remove tether`.",
  ]);
  expect(await Bun.file(join(f.config.configDir, "harness-plugins.json")).json()).toEqual({ claude: "plugin", codex: "plugin" });
});

test("a guide seeded by the reader's help is recorded as Tether's, so later runs can refresh it", async () => {
  const { seedWelcome } = await import("../src/onboarding");
  const f = await fakeHome();
  const path = await seedWelcome(f.config);
  const recorded = (await Bun.file(join(f.config.configDir, "guide.json")).json()).sha256;
  expect(recorded).toBe(new Bun.CryptoHasher("sha256").update(await readFile(path, "utf8")).digest("hex"));
  // An edit makes it the person's; seeding again leaves it alone.
  await writeFile(path, "My notes");
  expect(await seedWelcome(f.config)).toBe(path);
  expect(await readFile(path, "utf8")).toBe("My notes");
});
