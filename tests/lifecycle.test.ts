import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireStartupLock, prepareConfig, readDiscovery, removeStaleRuntime, resolveConfig, validateProfile } from "../src/server/config";
import { cancelLaunch, controlLaunch, controlRequest, discoverDaemon, ensureDaemon, statusDaemon, stopDaemon } from "../src/server/lifecycle";
import { createDaemon } from "../src/server/server";
import { runCli } from "../src/cli/main";
import { macAccountCheck } from "./mac-account";

const directories: string[] = [];
const daemonPids = new Set<number>();
const repository = join(import.meta.dir, "..");

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for process state.");
    await Bun.sleep(50);
  }
}

function cleanEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"];
  const base = Object.fromEntries(names.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
  return { ...base, ...overrides };
}

async function command(args: string[], env: NodeJS.ProcessEnv, input?: string) {
  const child = Bun.spawn([process.execPath, ...args], { cwd: repository, env, stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined && child.stdin) {
    child.stdin.write(input);
    child.stdin.end();
  }
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

afterEach(async () => {
  for (const pid of daemonPids) {
    if (alive(pid)) process.kill(pid, "SIGTERM");
  }
  daemonPids.clear();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

test("validates private profile configuration and non-secret discovery", async () => {
  expect(() => validateProfile("../unsafe")).toThrow();
  expect(validateProfile("preview_1")).toBe("preview_1");
  const directory = await mkdtemp(join("/tmp", "tether-config-"));
  directories.push(directory);
  const config = resolveConfig({ profile: "preview", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await prepareConfig(config);
  expect((await stat(config.runtimeDir)).mode & 0o077).toBe(0);
  expect((await stat(config.configDir)).mode & 0o077).toBe(0);
  await writeFile(config.discoveryPath, JSON.stringify({ protocol: 1, instanceId: "old", pid: 999_999_999, origin: "http://127.0.0.1:9", startedAt: new Date(0).toISOString() }), { mode: 0o600 });
  const discovery = await readDiscovery(config);
  expect(discovery).toMatchObject({ protocol: 1, instanceId: "old", pid: 999_999_999 });
  expect(JSON.stringify(discovery)).not.toContain("token");
});

test("startup locks exclude peers on empty and legacy files without replacing the inode", async () => {
  const directory = await mkdtemp("/tmp/tether-startup-lock-");
  directories.push(directory);
  const config = resolveConfig({ runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await prepareConfig(config);
  for (const contents of ["", JSON.stringify({ pid: 999_999_999 })]) {
    await writeFile(config.lockPath, contents, { mode: 0o600 });
    const inode = (await stat(config.lockPath)).ino;
    const first = await acquireStartupLock(config);
    try {
      await expect(acquireStartupLock(config)).rejects.toMatchObject({ code: "writer_busy" });
      await expect(removeStaleRuntime(config)).rejects.toMatchObject({ code: "writer_busy" });
    } finally { await first.release(); }
    const next = await acquireStartupLock(config);
    await next.release();
    await removeStaleRuntime(config);
    expect((await stat(config.lockPath)).ino).toBe(inode);
  }
});

test("startup filesystem failures retain their code in CLI responses", async () => {
  const directory = await mkdtemp("/tmp/tether-startup-error-");
  directories.push(directory);
  const config = resolveConfig({ runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await prepareConfig(config);
  const target = join(directory, "lock-target");
  await writeFile(target, "", { mode: 0o600 });
  await symlink(target, config.lockPath);
  const result = await runCli(["add", join(directory, "document.md")], { config, env: {} });
  expect(result.exitCode).toBe(1);
  expect(result.response).toMatchObject({ ok: false, error: { code: "ELOOP" } });
});

test("startup contention still waits for a peer without spawning another daemon", async () => {
  const directory = await mkdtemp("/tmp/tether-startup-peer-");
  directories.push(directory);
  const config = resolveConfig({ runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const lock = await acquireStartupLock(config);
  let spawned = false;
  try {
    await expect(ensureDaemon({ config, waitAttempts: 1, spawn: () => { spawned = true; } }))
      .rejects.toThrow("Another Tether daemon appears to be starting");
    expect(spawned).toBe(false);
  } finally { await lock.release(); }
});

test("startup lock ownership releases when a launcher crashes", async () => {
  const directory = await mkdtemp("/tmp/tether-startup-crash-");
  directories.push(directory);
  const config = resolveConfig({ runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const module = new URL("../src/server/config.ts", import.meta.url).pathname;
  const script = `import { acquireStartupLock } from ${JSON.stringify(module)};
    // Held in a global: Bun closes an unreachable FileHandle at garbage collection, which would release the lock.
    // The collection is forced, so a handle held only in an unused binding fails here every time.
    globalThis.lock = await acquireStartupLock(${JSON.stringify(config)});
    Bun.gc(true); console.log('locked'); setInterval(() => {}, 1000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
    reader.releaseLock();
    await expect(acquireStartupLock(config)).rejects.toMatchObject({ code: "writer_busy" });
    child.kill(9);
    await child.exited;
    const lock = await acquireStartupLock(config);
    await lock.release();
  } finally { child.kill(); await child.exited; }
});

test("simultaneous source-checkout launchers recover stale state, reuse one daemon, and stop it cleanly", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-process-"));
  directories.push(directory);
  const path = join(directory, "copied-file.md");
  await writeFile(path, "# Process fixture\n");
  const config = resolveConfig({ profile: "process", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await mkdir(config.runtimeDir, { recursive: true, mode: 0o700 });
  await writeFile(config.discoveryPath, JSON.stringify({ protocol: 1, instanceId: "stale", pid: 999_999_999, origin: "http://127.0.0.1:9", startedAt: new Date(0).toISOString() }), { mode: 0o600 });
  await writeFile(config.lockPath, JSON.stringify({ pid: 999_999_999 }), { mode: 0o600 });
  const env = cleanEnvironment({
    TETHER_PROFILE: "process",
    TETHER_RUNTIME_DIR: config.runtimeDir,
    TETHER_CONFIG_DIR: config.configDir,
    TETHER_SUPPRESS_BROWSER: "1",
  });

  // Observe each cold launcher's own discovery result, before later CLI calls
  // could hide a split startup by both reading the final discovery file.
  const module = new URL("../src/server/lifecycle.ts", import.meta.url).pathname;
  const script = `import { ensureDaemon } from ${JSON.stringify(module)};
    const daemon = await ensureDaemon();
    console.log(JSON.stringify({ instanceId: daemon.instanceId, pid: daemon.pid }));`;
  const launches = await Promise.all([
    command(["-e", script], env), command(["-e", script], env),
  ]);
  const instances = launches.map(result => {
    expect(result.exitCode, result.stderr).toBe(0);
    const instance = JSON.parse(result.stdout) as { instanceId: string; pid: number };
    daemonPids.add(instance.pid);
    return instance;
  });
  expect(instances[0]).toEqual(instances[1]);

  const [first, second] = await Promise.all([
    command(["mdreview", "open", path], env),
    command(["mdreview", "open", path], env),
  ]);
  for (const result of [first, second]) {
    expect(result.exitCode, result.stderr || JSON.stringify(JSON.parse(result.stdout).error)).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ protocol: 1, ok: true, command: "open", data: { opened: false } });
  }
  const discovery = await discoverDaemon(config);
  expect(discovery).not.toBeNull();
  daemonPids.add(discovery!.pid);
  expect(discovery!.instanceId).not.toBe("stale");
  expect((await stat(config.discoveryPath)).mode & 0o077).toBe(0);
  // Only Linux has a control token; it stays private and out of discovery.
  if (process.platform === "darwin") expect(await Bun.file(config.controlPath).exists()).toBe(false);
  else {
    expect((await stat(config.controlPath)).mode & 0o077).toBe(0);
    expect(await readFile(config.discoveryPath, "utf8")).not.toContain(await readFile(config.controlPath, "utf8"));
  }

  const agentRead = await command(["mdreview", "review", path, "--json"], env);
  expect(agentRead.stderr).toBe("");
  expect(agentRead.stdout.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(agentRead.stdout)).toMatchObject({ protocol: 1, ok: true, command: "review", data: { threads: [] } });
  expect((await discoverDaemon(config))?.instanceId).toBe(discovery!.instanceId);

  const recentOne = join(directory, "recent-one.md");
  const recentTwo = join(directory, "recent-two.md");
  await writeFile(recentOne, "One\n");
  await writeFile(recentTwo, "Two\n");
  const recentAdds = await Promise.all([
    command(["mdreview", "add", recentOne], env),
    command(["mdreview", "add", recentTwo], env),
  ]);
  expect(recentAdds.every((result) => result.exitCode === 0)).toBe(true);
  const recentList = await command(["mdreview", "folio", "list"], env);
  expect(recentList.exitCode).toBe(0);
  expect(recentList.stderr).toBe("");
  const recentPayload = JSON.parse(recentList.stdout) as { ok: boolean; data?: { files?: Array<{ path: string }> } };
  expect(recentPayload.ok).toBe(true);
  const recentPaths = recentPayload.data?.files?.map((file) => file.path) ?? [];
  expect(recentPaths).toContain(await realpath(recentOne));
  expect(recentPaths).toContain(await realpath(recentTwo));

  const launch = await controlLaunch(config, path);
  const editor = await fetch(launch.url);
  expect(editor.status).toBe(200);
  expect(await editor.text()).toContain("<title>Tether</title>");

  const status = await command(["mdreview", "daemon", "status"], env);
  expect(JSON.parse(status.stdout)).toMatchObject({ protocol: 1, ok: true, command: "daemon.status", data: { running: true, instanceId: discovery!.instanceId } });
  const stopped = await command(["mdreview", "daemon", "stop"], env);
  const backup = await command(["mdreview", "backup", "--output", join(directory, "backup")], env);
  expect(backup.exitCode, backup.stdout + backup.stderr).toBe(0);
  expect(JSON.parse(stopped.stdout)).toMatchObject({ protocol: 1, ok: true, command: "daemon.stop", data: { running: false, stopping: false } });
  await waitUntil(() => !alive(discovery!.pid));
  daemonPids.delete(discovery!.pid);
  expect(await discoverDaemon(config)).toBeNull();
  // A quit says so; start ends it, and restart replaces the running service.
  expect(JSON.parse((await command(["mdreview", "daemon", "status"], env)).stdout).data).toEqual({ running: false, quit: true });
  const started = JSON.parse((await command(["mdreview", "daemon", "start"], env)).stdout).data;
  expect(started).toMatchObject({ running: true });
  daemonPids.add(started.pid);
  const restarted = JSON.parse((await command(["mdreview", "daemon", "restart"], env)).stdout).data;
  daemonPids.add(restarted.pid);
  expect(restarted).toMatchObject({ running: true });
  expect(restarted.instanceId).not.toBe(started.instanceId);
  await command(["mdreview", "daemon", "stop"], env);
}, 60_000);

test("an immediate backup succeeds after a stop whose shutdown takes time", async () => {
  const directory = await mkdtemp("/tmp/tether-slow-stop-");
  directories.push(directory);
  const config = resolveConfig({ profile: "slow-stop", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const daemon = createDaemon({ config, quit: async () => {
    await Bun.sleep(750);
    await daemon.stop();
  } });
  try {
    await daemon.ready;
    const stopped = await runCli(["daemon", "stop"], { config });
    const backup = await runCli(["backup", "--output", join(directory, "backup")], { config });
    expect(backup.exitCode, JSON.stringify(backup.response)).toBe(0);
    expect(stopped.response).toMatchObject({ ok: true, data: { running: false, stopping: false } });
  } finally { await daemon.stop(); }
});

test("a real idle daemon stays resident until explicitly stopped", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-idle-process-"));
  directories.push(directory);
  const config = resolveConfig({ profile: "idle", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const env = cleanEnvironment({
    TETHER_PROFILE: "idle",
    TETHER_RUNTIME_DIR: config.runtimeDir,
    TETHER_CONFIG_DIR: config.configDir,
    TETHER_STARTUP_GRACE_MS: "0",
    TETHER_IDLE_MS: "0",
  });
  const child = Bun.spawn([process.execPath, "src/server/daemon.ts"], { cwd: repository, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  daemonPids.add(child.pid);
  await waitUntil(async () => !!await discoverDaemon(config));
  await Bun.sleep(1100);
  expect(child.exitCode).toBeNull();
  const { stopDaemon } = await import("../src/server/lifecycle");
  await stopDaemon(config, { deliberate: true });
  expect(await child.exited).toBe(0);
  daemonPids.delete(child.pid);
  expect(await discoverDaemon(config)).toBeNull();
});


test("on macOS every lifecycle control path works with no control token", async () => {
  const directory = await mkdtemp("/tmp/tether-tokenless-lifecycle-");
  directories.push(directory);
  const config = resolveConfig({ runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const path = join(directory, "document.md");
  await writeFile(path, "# Tokenless\n");
  const daemon = createDaemon({ config, ...macAccountCheck });
  try {
    await daemon.ready;
    expect(await Bun.file(config.controlPath).exists()).toBe(false);
    const clientConfig = config;
    expect(await statusDaemon(clientConfig)).toMatchObject({ running: true, instanceId: daemon.instanceId });
    expect(await controlRequest(clientConfig, "/control/review", { doc: path })).toMatchObject({ threads: [] });
    const launch = await controlLaunch(clientConfig, path);
    await cancelLaunch(clientConfig, launch.url);
    expect((await fetch(new URL("api/bootstrap", launch.url))).status).toBe(401);
    expect(await stopDaemon(clientConfig)).toEqual({ running: true, stopping: true });
  } finally { await daemon.stop(); }
});

test("restart ends a service that runs but doesn't answer, then starts a working one", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-hung-"));
  directories.push(directory);
  const config = resolveConfig({ profile: "hung", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const env = cleanEnvironment({ TETHER_PROFILE: "hung", TETHER_RUNTIME_DIR: config.runtimeDir, TETHER_CONFIG_DIR: config.configDir });
  await prepareConfig(config);
  // A stand-in for a hung service: its process lives, and nothing answers at its recorded address.
  const hung = Bun.spawn(["sleep", "60"]);
  daemonPids.add(hung.pid);
  const { writeDiscovery } = await import("../src/server/config");
  await writeDiscovery(config, { protocol: 1, instanceId: "hung", pid: hung.pid, origin: "http://127.0.0.1:9", startedAt: new Date().toISOString() });
  const status = await command(["mdreview", "daemon", "status"], env);
  expect(JSON.parse(status.stdout).error.code).toBe("daemon_unreachable");
  const restarted = JSON.parse((await command(["mdreview", "daemon", "restart"], env)).stdout);
  expect(restarted.data).toMatchObject({ running: true });
  daemonPids.add(restarted.data.pid);
  expect(alive(hung.pid)).toBe(false);
  await command(["mdreview", "daemon", "stop"], env);
}, 60_000);
