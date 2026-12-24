import { pastableCommand, tetherCommand } from "../src/server/command";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, writeFile, symlink, rm, chmod } from "node:fs/promises";
import { join } from "node:path";
import { discoverHosts, type HostInventory } from "../src/cli/host-discovery";
import { setupPaseo, reloadManagedPaseo, reloadForUpdate, reloadAfterUpdate, paseoPluginStatus, removeManagedPaseo } from "../src/cli/paseo-setup";
import type { TetherConfig } from "../src/server/config";
import { resolveConfig } from "../src/server/config";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function temporary() { const path = await mkdtemp("/tmp/tether-installer-test-"); directories.push(path); return path; }

test("host inventory distinguishes installed applications from active connections without opening them", async () => {
  const base = await temporary();
  await mkdir(join(base, "Paseo.app"));
  const calls: string[][] = [];
  const inventory = await discoverHosts({ home: base, applicationRoots: [base], which: () => null, env: {}, run: async (exe, args) => { calls.push([exe, ...args]); return "0.11.2"; } });
  expect(inventory.find(host => host.id === "paseo")).toMatchObject({ installed: true, active: false, connected: false, version: "0.11.2" });
  expect(inventory.filter(host => !host.installed).map(host => host.id)).toEqual(["cmux"]);
  expect(calls).toHaveLength(1); expect(calls[0]![0]).toBe("/usr/bin/plutil");
});

test("managed Paseo setup retains stable paths and disabled state, refuses unmanaged installs, and removes only its own plugin", async () => {
  const base = await temporary(), root = join(base, "releases/one"), path = join(base, "current/integrations/paseo");
  await mkdir(join(root, "integrations/paseo"), { recursive: true }); await symlink(root, join(base, "current"));
  const host: HostInventory = { id: "paseo", cli: "/fake/paseo", version: "0.18.2", installed: true, active: false, connected: false };
  let plugins: Array<{ id: string; path: string; enabled: boolean; status: string }> = [];
  const calls: string[][] = [];
  const options = { root, home: join(base, "paseo"), run: async (_exe: string, args: string[]) => {
    calls.push(args);
    if (args[1] === "ls") return JSON.stringify(plugins);
    if (args[1] === "install") { plugins = [{ id: "tether", path: args[2]!, enabled: true, status: "disabled" }]; return JSON.stringify(plugins[0]); }
    if (args[1] === "remove") { plugins = []; return "{}"; }
    throw new Error("Unexpected mutation");
  } };
  expect(await setupPaseo(host, options)).toMatchObject({ installed: true, path, status: "disabled" });
  expect((await setupPaseo(host, options)).installed).toBe(false);
  expect(calls.some(args => args.includes("reload") || args.includes("enable"))).toBe(false);
  expect(calls.every(args => args.includes(options.home))).toBe(true);
  plugins[0]!.path = "/personal/plugin";
  await expect(setupPaseo(host, options)).rejects.toThrow("unmanaged");
  expect(await removeManagedPaseo(host, options)).toEqual({ removed: false });
  plugins[0]!.path = path;
  expect(await removeManagedPaseo(host, options)).toEqual({ removed: true });
  expect((await Bun.file(join(import.meta.dir, "../integrations/paseo/paseo-plugin.json")).json()).requirements.paseo).not.toContain("<");
  // Every version from the minimum installs with a note unless it is a tested one; only a known older version is refused.
  for (const version of ["0.16.0", "0.18.1", "0.19.0", "1.0.0-beta.1", null]) {
    plugins = [];
    expect(await setupPaseo({ ...host, version }, options)).toMatchObject({ installed: true, note: expect.stringContaining("Tested with Paseo 0.18.2, 0.19.1, 0.20.2, 0.22.2 and 0.22.4") });
  }
  for (const version of ["0.18.2", "0.19.1", "0.20.2", "0.22.2", "0.22.4"]) {
    plugins = [];
    expect(await setupPaseo({ ...host, version }, options)).not.toHaveProperty("note");
  }
  plugins = [];
  // Plugin subscriptions arrived in 0.16.0: an older Paseo is refused, naming the fix.
  for (const version of ["0.15.9", "0.15.0"]) {
    await expect(setupPaseo({ ...host, version }, options)).rejects.toThrow(`The Tether plugin requires Paseo 0.16.0 or later; detected ${version}. Update Paseo, then run`);
  }
  expect(plugins).toEqual([]);
});

test("after converting an older store, Paseo's copy of this installation's plugin is reloaded only when Paseo runs and the plugin is on", async () => {
  const base = await temporary(), root = join(base, "releases/one"), path = join(base, "current/integrations/paseo");
  await mkdir(join(root, "integrations/paseo"), { recursive: true }); await symlink(root, join(base, "current"));
  const host: HostInventory = { id: "paseo", cli: "/fake/paseo", version: "0.11.2", installed: true, active: false, connected: false };
  let plugins: Array<{ id: string; path: string; enabled: boolean; status: string }> | null = null;
  const calls: string[][] = [];
  const options = { root, home: join(base, "paseo"), run: async (_exe: string, args: string[]) => {
    calls.push(args);
    if (args[1] === "ls") { if (!plugins) throw new Error("Host command failed"); return JSON.stringify(plugins); }
    if (args[1] === "reload") return JSON.stringify(plugins![0]);
    throw new Error("Unexpected mutation");
  } };
  expect(await reloadManagedPaseo(undefined, options)).toBe("Paseo: not installed, so there was no plugin to reload.");
  expect(await reloadManagedPaseo({ ...host, cli: null }, options)).toBe("Paseo: not installed, so there was no plugin to reload.");
  // Paseo's daemon isn't running: its plugin list fails.
  expect(await reloadManagedPaseo(host, options)).toBe("Paseo: not running. Tether's plugin loads the new code when Paseo next starts.");
  plugins = [];
  expect(await reloadManagedPaseo(host, options)).toBe(`Paseo: Tether's plugin isn't in Paseo. Run ${tetherCommand("setup")} to add it.`);
  plugins = [{ id: "tether", path: "/personal/plugin", enabled: true, status: "running" }];
  expect(await reloadManagedPaseo(host, options)).toBe(`Paseo: Tether's plugin isn't in Paseo. Run ${tetherCommand("setup")} to add it.`);
  plugins = [{ id: "tether", path, enabled: false, status: "disabled" }];
  expect(await reloadManagedPaseo(host, options)).toBe("Paseo: Tether's plugin is turned off; left as it is.");
  expect(calls.some(args => args[1] === "reload")).toBe(false);
  plugins = [{ id: "tether", path, enabled: true, status: "running" }];
  expect(await reloadManagedPaseo(host, options)).toBe("Paseo: reloaded Tether's plugin.");
  expect(calls.at(-1)).toEqual(["plugin", "reload", "tether", "--home", options.home, "--json"]);
});

test("every update reloads the plugin Tether added to a running Paseo, records it for doctor, and leaves a turned-off plugin alone", async () => {
  const base = await temporary(), root = join(base, "releases/two"), path = join(base, "current/integrations/paseo"), paseoHome = join(base, "paseo");
  await mkdir(join(root, "integrations/paseo"), { recursive: true }); await symlink(root, join(base, "current"));
  await writeFile(join(root, "release.json"), '{"version":"0.2.1"}');
  const config = { configDir: join(base, "config") } as TetherConfig;
  await mkdir(config.configDir);
  // A stand-in Paseo CLI: its plugin list fails while "Paseo" isn't running, as the real one's does, and it logs each call.
  const cli = join(base, "paseo-cli"), plugins = join(base, "plugins.json"), log = join(base, "calls.log");
  await writeFile(cli, `#!/bin/sh\necho "$*" >> '${log}'\n[ -f '${plugins}' ] || exit 1\ncase "$2" in ls) cat '${plugins}';; reload) echo '{"id":"tether","enabled":true,"status":"running"}';; *) exit 3;; esac\n`);
  await chmod(cli, 0o755);
  const discover = async () => [{ id: "paseo" as const, cli, version: "0.18.2", installed: true, active: false, connected: false }];
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  const recorded = async () => JSON.parse(await readFile(join(config.configDir, "updates.json"), "utf8")).paseoReload;

  // Tether never added the plugin: nothing is asked of Paseo.
  expect(await reloadForUpdate(config, { root, discover })).toBeNull();
  await writeFile(join(base, "paseo-installation.json"), JSON.stringify({ path, home: paseoHome }));
  // Paseo not running: the update still succeeds and says nothing more is needed.
  expect(await reloadForUpdate(config, { root, discover })).toBe("Paseo: not running. Tether's plugin loads the new code when Paseo next starts.");
  // Turned off: listed, never reloaded or turned on.
  await writeFile(plugins, JSON.stringify([{ id: "tether", path, enabled: false, status: "disabled" }]));
  expect(await reloadForUpdate(config, { root, discover })).toBe("Paseo: Tether's plugin is turned off; left as it is.");
  expect((await calls()).filter(call => !call.startsWith("plugin ls"))).toEqual([]);
  // Running and on: reloaded in the Paseo home setup recorded, and the result kept for doctor.
  await writeFile(plugins, JSON.stringify([{ id: "tether", path, enabled: true, status: "running" }]));
  expect(await reloadForUpdate(config, { root, discover })).toBe("Paseo: reloaded Tether's plugin.");
  expect((await calls()).at(-1)).toBe(`plugin reload tether --home ${paseoHome} --json`);
  expect(await recorded()).toMatchObject({ version: "0.2.1", line: "Paseo: reloaded Tether's plugin." });
  // TETHER_SETUP_SKIP stops the reload; a failed reload is reported, not thrown.
  const before = (await calls()).length;
  expect(await reloadForUpdate(config, { root, discover, skip: ["paseo_plugin"] })).toBe("Paseo: skipped, as TETHER_SETUP_SKIP asks.");
  expect((await calls()).length).toBe(before);
  expect(await reloadForUpdate(config, { root, discover: async () => { throw new Error("discovery broke"); } })).toBe("Paseo: couldn't reload Tether's plugin. discovery broke Reload it in Paseo's Settings → Plugins.");
});

test("the first start's reload and doctor's Paseo check use the Paseo home setup recorded, whatever PASEO_HOME is now", async () => {
  const base = await temporary(), root = join(base, "releases/two"), path = join(base, "current/integrations/paseo"), recorded = join(base, "recorded-paseo");
  await mkdir(join(root, "integrations/paseo"), { recursive: true }); await symlink(root, join(base, "current"));
  await writeFile(join(base, "paseo-installation.json"), JSON.stringify({ path, home: recorded }));
  const host: HostInventory = { id: "paseo", cli: "/fake/paseo", version: "0.18.2", installed: true, active: false, connected: false };
  const calls: string[][] = [];
  const run = async (_exe: string, args: string[]) => {
    calls.push(args);
    // Tether's plugin lives only in the recorded home.
    const listed = args[args.indexOf("--home") + 1] === recorded ? [{ id: "tether", path, enabled: true, status: "running" }] : [];
    if (args[1] === "ls") return JSON.stringify(listed);
    if (args[1] === "reload") return JSON.stringify(listed[0]);
    throw new Error("Unexpected mutation");
  };
  const saved = { home: process.env.PASEO_HOME, root: process.env.TETHER_INSTALL_ROOT };
  delete process.env.PASEO_HOME;
  process.env.TETHER_INSTALL_ROOT = root;
  try {
    // As the first start after converting calls it: no root and no home.
    expect(await reloadAfterUpdate({ run, discover: async () => [host] })).toEqual({ line: "Paseo: reloaded Tether's plugin." });
    expect(calls.at(-1)).toEqual(["plugin", "reload", "tether", "--home", recorded, "--json"]);
    expect(await paseoPluginStatus(host, { root, run })).toBe(true);
    expect(calls.at(-1)).toEqual(["plugin", "ls", "--home", recorded, "--json"]);
  } finally {
    if (saved.home === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = saved.home;
    if (saved.root === undefined) delete process.env.TETHER_INSTALL_ROOT; else process.env.TETHER_INSTALL_ROOT = saved.root;
  }
});

test("a source checkout's update never reloads Paseo's plugin", async () => {
  const previous = process.env.TETHER_INSTALL_ROOT;
  delete process.env.TETHER_INSTALL_ROOT;
  try {
    let discovered = false;
    expect(await reloadForUpdate({ configDir: await temporary() } as TetherConfig, { discover: async () => { discovered = true; return []; } })).toBeNull();
    expect(discovered).toBe(false);
  } finally { if (previous !== undefined) process.env.TETHER_INSTALL_ROOT = previous; }
});

test("bare CLI reads the saved default profile, with explicit and environment overrides", async () => {
  const home = await temporary();
  const root = process.platform === "darwin" ? join(home, "Library/Application Support/tether/config") : join(home, ".config/tether");
  await mkdir(root, { recursive: true }); await writeFile(join(root, "default-profile.json"), '{"profile":"main"}');
  const child = Bun.spawn([process.execPath, "-e", `import { resolveConfig } from './src/server/config'; console.log(JSON.stringify([resolveConfig().profile, resolveConfig({profile:'chosen'}).profile])); process.env.TETHER_PROFILE='environment'; console.log(resolveConfig().profile);`], { cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TETHER_PROFILE: undefined }, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(child.stdout).text()).toBe('["main","chosen"]\nenvironment\n'); expect(await child.exited).toBe(0);
});

test("a fresh agent reaches the saved default profile with bare tether pending, and agent prompts omit only that profile", async () => {
  const home = await temporary(), file = join(home, "review.md");
  const root = process.platform === "darwin" ? join(home, "Library/Application Support/tether/config") : join(home, ".config/tether");
  await mkdir(root, { recursive: true }); await writeFile(join(root, "default-profile.json"), '{"profile":"saved"}'); await writeFile(file, "Review\n");
  // The daemon resolves its profile the same way, so the CLI must find it without any profile or directory override.
  const script = `import { chmod, writeFile } from 'node:fs/promises'; import { join } from 'node:path';
    import { resolveConfig, profileCommandPrefix, defaultProfilePath } from './src/server/config'; import { createDaemon } from './src/server/server'; import { runCli } from './src/cli/main';
    import { controlRecentsLaunch } from './src/server/lifecycle'; import { macAccountCheck } from './tests/mac-account';
    const home = process.env.HOME, config = resolveConfig(), daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600000, web: () => new Response('web') }); await daemon.ready;
    try {
      await runCli(['add', ${JSON.stringify(file)}], { env: {} });
      const pending = await runCli(['review', ${JSON.stringify(file)}, '--name', 'assistant'], { env: {} }), status = await runCli(['daemon', 'status']);
      const documentId = (await runCli(['folio', 'list'])).response.data.files[0].id;
      const launch = await controlRecentsLaunch(config);
      const prompt = async () => (await (await fetch(new URL('api/turn-prompt?documentId=' + documentId + '&add=1', launch.url))).json()).prompt;
      const bare = { prompt: await prompt() };
      const otherDirectories = [profileCommandPrefix(resolveConfig({ configDir: join(home, 'elsewhere') })), profileCommandPrefix(resolveConfig({ runtimeDir: join(home, 'elsewhere') }))], explicit = profileCommandPrefix(config);
      await writeFile(defaultProfilePath(), '{');
      const malformed = { prefix: profileCommandPrefix(config), prompt: await prompt() };
      await writeFile(defaultProfilePath(), '{"profile":"saved"}'); await chmod(defaultProfilePath(), 0);
      const unreadable = profileCommandPrefix(config); await chmod(defaultProfilePath(), 0o600);
      console.log(JSON.stringify({ pending: pending.response, profile: config.profile, reached: status.response.data.pid === process.pid, bare, otherDirectories, explicit, malformed, unreadable, home }));
    } finally { await daemon.stop(); }`;
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TETHER_PROFILE: undefined, TETHER_CONFIG_DIR: undefined, TETHER_RUNTIME_DIR: undefined };
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });
  const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, errors).toBe(0);
  const result = JSON.parse(output.trim().split("\n").at(-1)!);
  expect(result.pending).toMatchObject({ ok: true, command: "review" });
  expect([result.profile, result.reached]).toEqual(["saved", true]);
  expect(result.bare.prompt).toMatch(/\n\n'[^']+\/tether' join 'handoff:/);
  expect(JSON.stringify(result.bare)).not.toContain("TETHER_");
  expect(result.explicit).toBe("");
  // Anything bare tether might not reach gets the profile and both directories, in every agent prompt.
  const [configElsewhere, runtimeElsewhere] = result.otherDirectories as string[];
  expect(configElsewhere).toStartWith(`env TETHER_PROFILE='saved' TETHER_CONFIG_DIR='${join(result.home, "elsewhere")}' TETHER_RUNTIME_DIR='`);
  expect(runtimeElsewhere).toContain(` TETHER_RUNTIME_DIR='${join(result.home, "elsewhere")}' `);
  // Root reads the file whatever its permissions, as when the suite runs in a container.
  if (process.getuid!() !== 0) expect(result.unreadable).toBe(result.malformed.prefix);
  expect(result.malformed.prefix).toMatch(/^env TETHER_PROFILE='saved' TETHER_CONFIG_DIR='[^']+' TETHER_RUNTIME_DIR='[^']+' $/);
  expect(result.malformed.prompt).toContain(`\n\n${result.malformed.prefix}'`);
});

test("saved-port collision reports the same notice to status and Folio", async () => {
  const { createDaemon } = await import("../src/server/server");
  const { readControlToken } = await import("../src/server/config");
  const home = await temporary(), config = resolveConfig({ profile: "collision", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  const daemon = createDaemon({ config, port: 0, listenerCollisionPort: 45000, web: () => new Response("test") });
  await daemon.ready;
  try {
    const headers = { authorization: `Bearer ${await readControlToken(config)}`, "content-type": "application/json" };
    const notice = `Port 45000 was in use, so Tether started on port ${daemon.port}. Agents can't reach Tether until you run ${pastableCommand("setup")}.`;
    const status = await fetch(`${daemon.origin}/control/status`, { headers }).then(r => r.json());
    expect(status.listenerCollision.message).toBe(notice);
    const folio = await fetch(`${daemon.origin}/control/folio/list`, { method: "POST", headers, body: "{}" }).then(r => r.json());
    expect(folio.listenerCollision).toBe(notice);
  } finally { await daemon.stop(); }
});

test("malformed saved defaults name the file on normal commands and remain diagnosable by doctor", async () => {
  const home = await temporary(), root = process.platform === "darwin" ? join(home, "Library/Application Support/tether/config") : join(home, ".config/tether");
  await mkdir(root, { recursive: true }); const path = join(root, "default-profile.json");
  for (const content of ["{", '{"profile":"../bad"}', '{}']) {
    await writeFile(path, content);
    const child = Bun.spawn([process.execPath, "-e", `import {runCli} from './src/cli/main'; console.log(JSON.stringify(await runCli(['daemon','status']))); console.log(JSON.stringify(await runCli(['doctor'], {harnessSetup:{which:()=>null}})));`], { cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: home, TETHER_PROFILE: undefined, XDG_CONFIG_HOME: join(home, ".config"), TETHER_CONFIG_DIR: join(home, "profile"), TETHER_RUNTIME_DIR: join(home, "runtime") }, stdout: "pipe", stderr: "pipe" });
    const [normal, doctor] = (await new Response(child.stdout).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(await child.exited).toBe(0); expect(normal.exitCode).toBe(1); expect(normal.response.error.message).toContain(path);
    expect(doctor.exitCode).toBe(0); expect(doctor.response.data.defaultProfile.path).toBe(path); expect(doctor.response.data.defaultProfile.error).toContain(path);
  }
});

