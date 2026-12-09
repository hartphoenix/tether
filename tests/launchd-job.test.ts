import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { prepareConfig, resolveConfig, type TetherConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { discoverDaemon, ensureDaemon, restartDaemon, startService, statusDaemon } from "../src/server/lifecycle";
import { currentLaunchdLabel, launchdJob, recordLaunchdJob, relaunch, sourceServiceLabel } from "../src/server/launchd-job";
import { managedStartupLabel, startupLabel } from "../src/server/startup-assets";
import type { ServiceCommand } from "../src/server/macos-service";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** A scratch profile with a made-up job label; nothing here reaches the real launchd. */
async function scratch() {
  const directory = await mkdtemp("/tmp/tether-launchd-");
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const config = resolveConfig({ profile: "launchd-test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await prepareConfig(config);
  const label = `org.tether.test.${crypto.randomUUID().slice(0, 8)}.agent`;
  return { directory, config, label, home: join(directory, "home") };
}
/** Stands in for the service launchd runs: a real service, in this process. */
async function serve(config: TetherConfig): Promise<TetherDaemon> {
  const daemon = createDaemon({ config, accountCheck: { status: "not_applicable" }, startupGraceMs: 600_000 });
  cleanup.push(() => daemon.stop());
  await daemon.ready;
  return daemon;
}
/** A stand-in launchctl: it knows `loaded` labels, and kickstart starts the service as launchd would. */
function launchctl(config: TetherConfig, loaded: Set<string>) {
  const calls: string[][] = [];
  const command: ServiceCommand = async args => {
    calls.push(args.slice(1));
    const [verb, ...rest] = args.slice(1);
    const label = rest.at(-1)!.split("/").at(-1)!;
    if (verb === "print") return { code: loaded.has(label) ? 0 : 113, stdout: "", stderr: "" };
    if (verb === "bootstrap") return { code: 5, stdout: "", stderr: "Bootstrap failed" };
    if (verb === "kickstart") { await serve(config); return { code: 0, stdout: "", stderr: "" }; }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  return { command, calls };
}

/** Tests that need a recorded launchd job, which only macOS records (`recordLaunchdJob` is a no-op elsewhere). */
const launchdOnly = test.skipIf(process.platform !== "darwin");

launchdOnly("a service started by launchd records its job; one started otherwise records nothing", async () => {
  const { config, label } = await scratch();
  expect(currentLaunchdLabel({ XPC_SERVICE_NAME: label })).toBe(label);
  for (const other of ["0", "application.com.apple.Terminal.12345", undefined]) expect(currentLaunchdLabel({ XPC_SERVICE_NAME: other })).toBeUndefined();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: "0" });
  expect(await readFile(join(config.configDir, "launchd-job.json"), "utf8").catch(() => null)).toBeNull();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  expect(JSON.parse(await readFile(join(config.configDir, "launchd-job.json"), "utf8"))).toEqual({ label });
});

launchdOnly("start goes through launchd for a recorded job, so launchd owns the service it starts", async () => {
  const { config, label } = await scratch();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const fake = launchctl(config, new Set([label]));
  const started = await startService(config, { launchd: { command: fake.command, uid: 501 } });
  expect(fake.calls).toEqual([["print", `gui/501/${label}`], ["kickstart", `gui/501/${label}`]]);
  // The service came from the job (here, this process), not from a detached start.
  expect(started.pid).toBe(process.pid);
  expect(await statusDaemon(config)).toMatchObject({ running: true, quit: false });
});

launchdOnly("restart stops the service and has launchd start the job again, ending any process it still runs", async () => {
  const { config, label } = await scratch();
  const first = await serve(config);
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const fake = launchctl(config, new Set([label]));
  const restarted = await restartDaemon(config, { launchd: { command: fake.command, uid: 501 } });
  expect(fake.calls.filter(call => call[0] === "kickstart")).toEqual([["kickstart", "-k", `gui/501/${label}`]]);
  expect(restarted.instanceId).not.toBe(first.instanceId);
  expect(restarted.pid).toBe(process.pid);
});

launchdOnly("a job launchd no longer knows is bootstrapped from its plist, else dropped, so a start is a plain one", async () => {
  const { config, label, home } = await scratch();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const calls: string[][] = [];
  const bootstraps: ServiceCommand = async args => { calls.push(args.slice(1)); return { code: args[1] === "bootstrap" ? 0 : 113, stdout: "", stderr: "" }; };
  await mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await writeFile(join(home, "Library/LaunchAgents", `${label}.plist`), "<plist/>");
  expect(await launchdJob(config, { command: bootstraps, uid: 501, home })).toEqual({ label, target: `gui/501/${label}` });
  expect(calls[1]).toEqual(["bootstrap", "gui/501", join(home, "Library/LaunchAgents", `${label}.plist`)]);
  const unknown = launchctl(config, new Set());
  await rm(join(home, "Library/LaunchAgents", `${label}.plist`));
  expect(await launchdJob(config, { command: unknown.command, uid: 501, home })).toBeUndefined();
  expect(await readFile(join(config.configDir, "launchd-job.json"), "utf8").catch(() => null)).toBeNull();
});

test("status always says whether Tether is quit", async () => {
  const { config } = await scratch();
  expect(await statusDaemon(config)).toEqual({ running: false, quit: false });
  await serve(config);
  expect(await statusDaemon(config)).toMatchObject({ running: true, quit: false });
});

test("without a record, a service started before it recorded one is found by the login item setup made, else the legacy plist", async () => {
  const { config, home } = await scratch();
  const loaded = (labels: string[]) => { const calls: string[][] = []; const command: ServiceCommand = async args => { calls.push(args.slice(1)); return { code: args[1] === "print" && labels.some(label => args.at(-1)!.endsWith(`/${label}`)) ? 0 : 113, stdout: "", stderr: "" }; }; return { command, calls }; };
  const managed = loaded([managedStartupLabel(config)]);
  expect((await launchdJob(config, { command: managed.command, uid: 501, home }))?.label).toBe(managedStartupLabel(config));
  // No job loaded and no plist: nothing is bootstrapped, and the start is a plain one.
  const none = loaded([]);
  expect(await launchdJob(config, { command: none.command, uid: 501, home })).toBeUndefined();
  expect(none.calls.some(call => call[0] === "bootstrap")).toBe(false);
  // A legacy login plist that isn't loaded is bootstrapped.
  await mkdir(join(home, "Library/LaunchAgents"), { recursive: true });
  await writeFile(join(home, "Library/LaunchAgents", `${startupLabel(config)}.plist`), "<plist/>");
  const legacy: string[][] = [];
  const bootstraps: ServiceCommand = async args => { legacy.push(args.slice(1)); return { code: args[1] === "bootstrap" ? 0 : 113, stdout: "", stderr: "" }; };
  expect((await launchdJob(config, { command: bootstraps, uid: 501, home }))?.label).toBe(startupLabel(config));
  expect(legacy.filter(call => call[0] === "bootstrap")).toEqual([["bootstrap", "gui/501", join(home, "Library/LaunchAgents", `${startupLabel(config)}.plist`)]]);
});

test("a source-checkout service is taken by its profile's label only for that profile's default folder", async () => {
  const { config } = await scratch();
  const source = (wanted: TetherConfig): ServiceCommand => async args => ({ code: args[1] === "print" && args.at(-1)!.endsWith(`/${sourceServiceLabel(wanted)}`) ? 0 : 113, stdout: "", stderr: "" });
  // A scratch profile in its own folder never matches a service by profile name alone.
  expect(await launchdJob(config, { command: source(config), uid: 501 })).toBeUndefined();
  const usual = resolveConfig({ profile: `launchd-source-${crypto.randomUUID().slice(0, 8)}` });
  expect((await launchdJob(usual, { command: source(usual), uid: 501 }))?.label).toBe(sourceServiceLabel(usual));
});

launchdOnly("the service's own Restart and an update's relaunch go through launchd when it is a job, detached only without one", async () => {
  const { config, label } = await scratch();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const calls: string[][] = [];
  let kick = 0;
  const command: ServiceCommand = async args => { calls.push(args.slice(1)); return { code: args[1] === "kickstart" ? kick : 0, stdout: "", stderr: "" }; };
  let detached = 0;
  await relaunch(config, async () => { detached++; }, { command, uid: 501 });
  expect(calls.at(-1)).toEqual(["kickstart", "-k", `gui/501/${label}`]);
  expect(detached).toBe(0);
  // launchd refuses: the service starts on its own rather than not at all.
  kick = 1;
  await relaunch(config, async () => { detached++; }, { command, uid: 501 });
  expect(detached).toBe(1);
  // No job at all.
  const fresh = await scratch();
  await relaunch(fresh.config, async () => { detached++; }, { command: async () => ({ code: 113, stdout: "", stderr: "" }), uid: 501, home: fresh.home });
  expect(detached).toBe(2);
});

launchdOnly("a client that finds the service down during a restart joins launchd's start: one instance, nothing detached", async () => {
  const { config, label } = await scratch();
  let current: TetherDaemon | undefined;
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  current = await serve(config);
  const calls: string[][] = [];
  // launchd runs one instance of a job: kickstart starts it if it isn't running, and -k replaces it.
  const command: ServiceCommand = async args => {
    calls.push(args.slice(1));
    if (args[1] === "print") return { code: 0, stdout: "", stderr: "" };
    if (args[1] === "kickstart") {
      const restart = args.includes("-k"), running = current && await discoverDaemon(config).catch(() => null);
      if (!running || restart) { if (running) await current!.stop(); current = await serve(config); }
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const launchd = { command, uid: 501 };
  const [restarted, joined] = await Promise.all([
    restartDaemon(config, { launchd }),
    // Paseo's plugin, asking while the restart is under way.
    (async () => { while (await discoverDaemon(config).catch(() => null)) await Bun.sleep(5); return ensureDaemon({ config, automatic: true, launchd }); })(),
  ]);
  // The plugin's start was the restart: launchd started the job once, and the restart took that instance.
  expect(joined.instanceId).toBe(restarted.instanceId);
  expect(calls.filter(call => call[0] === "kickstart")).toEqual([["kickstart", `gui/501/${label}`]]);
  expect((await discoverDaemon(config))!.instanceId).toBe(restarted.instanceId);
});

launchdOnly("restarting launchd's own process is launchd's kickstart -k alone, with no gap for another start", async () => {
  const { config, label } = await scratch();
  const first = await serve(config);
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const calls: string[][] = [];
  const command: ServiceCommand = async args => {
    calls.push(args.slice(1));
    if (args[1] === "print") return { code: 0, stdout: `\tstate = running\n\tpid = ${process.pid}\n`, stderr: "" };
    await first.stop(); await serve(config);
    return { code: 0, stdout: "", stderr: "" };
  };
  const restarted = await restartDaemon(config, { launchd: { command, uid: 501 } });
  expect(calls.map(call => call[0])).toEqual(["print", "kickstart"]);
  expect(calls[1]).toEqual(["kickstart", "-k", `gui/501/${label}`]);
  expect(restarted.instanceId).not.toBe(first.instanceId);
});
