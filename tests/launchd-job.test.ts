import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { prepareConfig, resolveConfig, type TetherConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { restartDaemon, startService, statusDaemon } from "../src/server/lifecycle";
import { currentLaunchdLabel, launchdJob, recordLaunchdJob } from "../src/server/launchd-job";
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

test("a service started by launchd records its job; one started otherwise records nothing", async () => {
  const { config, label } = await scratch();
  expect(currentLaunchdLabel({ XPC_SERVICE_NAME: label })).toBe(label);
  for (const other of ["0", "application.com.apple.Terminal.12345", undefined]) expect(currentLaunchdLabel({ XPC_SERVICE_NAME: other })).toBeUndefined();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: "0" });
  expect(await readFile(join(config.configDir, "launchd-job.json"), "utf8").catch(() => null)).toBeNull();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  expect(JSON.parse(await readFile(join(config.configDir, "launchd-job.json"), "utf8"))).toEqual({ label });
});

test("start goes through launchd for a recorded job, so launchd owns the service it starts", async () => {
  const { config, label } = await scratch();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const fake = launchctl(config, new Set([label]));
  const started = await startService(config, { launchd: { command: fake.command, uid: 501 } });
  expect(fake.calls).toEqual([["print", `gui/501/${label}`], ["kickstart", `gui/501/${label}`]]);
  // The service came from the job (here, this process), not from a detached start.
  expect(started.pid).toBe(process.pid);
  expect(await statusDaemon(config)).toMatchObject({ running: true, quit: false });
});

test("restart stops the service and has launchd start the job again, ending any process it still runs", async () => {
  const { config, label } = await scratch();
  const first = await serve(config);
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const fake = launchctl(config, new Set([label]));
  const restarted = await restartDaemon(config, { launchd: { command: fake.command, uid: 501 } });
  expect(fake.calls.filter(call => call[0] === "kickstart")).toEqual([["kickstart", "-k", `gui/501/${label}`]]);
  expect(restarted.instanceId).not.toBe(first.instanceId);
  expect(restarted.pid).toBe(process.pid);
});

test("a job launchd no longer knows is bootstrapped from its plist, else dropped, so a start is a plain one", async () => {
  const { config, label, home } = await scratch();
  await recordLaunchdJob(config, { XPC_SERVICE_NAME: label });
  const calls: string[][] = [];
  const bootstraps: ServiceCommand = async args => { calls.push(args.slice(1)); return { code: args[1] === "bootstrap" ? 0 : 113, stdout: "", stderr: "" }; };
  expect(await launchdJob(config, { command: bootstraps, uid: 501, home })).toEqual({ label, target: `gui/501/${label}` });
  expect(calls[1]).toEqual(["bootstrap", "gui/501", join(home, "Library/LaunchAgents", `${label}.plist`)]);
  const unknown = launchctl(config, new Set());
  expect(await launchdJob(config, { command: unknown.command, uid: 501, home })).toBeUndefined();
  expect(await readFile(join(config.configDir, "launchd-job.json"), "utf8").catch(() => null)).toBeNull();
});

test("status always says whether Tether is quit", async () => {
  const { config } = await scratch();
  expect(await statusDaemon(config)).toEqual({ running: false, quit: false });
  await serve(config);
  expect(await statusDaemon(config)).toMatchObject({ running: true, quit: false });
});
