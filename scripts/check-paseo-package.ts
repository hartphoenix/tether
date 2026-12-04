import "./no-system-browser";
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { setupPaseo, removeManagedPaseo } from "../src/cli/paseo-setup";
import { reportedVersion } from "../src/cli/host-discovery";
import { waitForDaemonStop } from "./wait-for-daemon-stop";

// An expected version guards a fetched CLI against a registry quietly resolving a different release.
const candidate = resolve(process.argv[2] ?? ""), executable = process.argv[3], expected = process.argv[4];
if (!process.argv[2] || !executable) throw new Error("Usage: bun scripts/check-paseo-package.ts <candidate-directory> <paseo-cli> [expected-version]");
const base = await mkdtemp(join(tmpdir(), "paseo-pkg-")), home = join(base, "paseo"), root = join(base, "installation/releases/one");
const env = { HOME: join(base, "user"), PATH: `${root}:/usr/bin:/bin:/usr/sbin:/sbin`, TMPDIR: base, PASEO_HOME: home, TETHER_SETUP_SKIP: "login_item,paseo_plugin", TETHER_PROFILE: "paseo-package-check", TETHER_CONFIG_DIR: join(base, "tether-config"), TETHER_RUNTIME_DIR: join(base, "tether-runtime"), TETHER_SUPPRESS_BROWSER: "1" };
const configPath = join(home, "config.json");
async function run(exe: string, args: string[]) {
  const child = Bun.spawn([exe, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 45_000);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`Isolated command failed (${args.slice(0, 2).join(" ")}): ${out} ${err}`);
    return out;
  } finally { clearTimeout(timer); }
}
const daemon = (...args: string[]) => run(executable, ["daemon", ...args, "--home", home]);
let started = false;
let checkFailed = false;
try {
  await mkdir(home, { recursive: true });
  await mkdir(join(base, "user"));
  await cp(candidate, root, { recursive: true });
  await symlink(root, join(base, "installation/current"));
  await writeFile(configPath, JSON.stringify({ daemon: { listen: join(home, "daemon.sock") }, pluginsEnabled: false }));
  const version = reportedVersion(await run(executable, ["--version"]));
  assert.ok(version, "The Paseo CLI reported no version.");
  if (expected) assert.equal(version, expected);
  const host = { id: "paseo" as const, installed: true, cli: executable, version, active: false, connected: false };
  started = true;
  await daemon("start", "--timeout", "30");
  const first = await setupPaseo(host, { root, home, run });
  assert.equal(first.status, "disabled");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.pluginsEnabled, false);
  assert.equal(config.plugins.tether.path, join(base, "installation/current/integrations/paseo"));
  await daemon("stop");
  config.pluginsEnabled = true;
  await writeFile(configPath, JSON.stringify(config));
  await daemon("start", "--timeout", "30");
  const loaded = await setupPaseo(host, { root, home, run });
  assert.notEqual(loaded.status, "failed");
  assert.notEqual(loaded.status, "disabled");
  const next = join(base, "installation/releases/two");
  await cp(root, next, { recursive: true });
  await symlink(next, join(base, "installation/next"));
  await rename(join(base, "installation/next"), join(base, "installation/current"));
  const upgraded = await setupPaseo(host, { root: next, home, run });
  assert.equal(upgraded.path, first.path);
  assert.notEqual(upgraded.status, "failed");
  await run(executable, ["plugin", "disable", "tether", "--home", home, "--json"]);
  assert.equal((await setupPaseo(host, { root: next, home, run })).enabled, false);
  assert.deepEqual(await removeManagedPaseo(host, { root: next, home, run }), { removed: true });
  console.log(`Paseo ${version}: packaged directory install, disabled-state preservation, runtime compilation/loading, current-pointer upgrade/reload, and removal passed.`);
} catch (error) {
  checkFailed = true;
  throw error;
} finally {
  const failures: unknown[] = [];
  const recordFailure = (error: unknown) => { failures.push(error); };
  if (started) {
    const tether = join(root, "tether");
    await daemon("stop").catch(recordFailure);
    await run(tether, ["daemon", "stop"]).catch(recordFailure);
    await waitForDaemonStop([tether], { env }).catch(recordFailure);
  }
  await rm(base, { recursive: true, force: true }).catch(recordFailure);
  if (failures.length) {
    const cleanupError = new AggregateError(failures, "Could not clean up the isolated Paseo package check");
    if (!checkFailed) throw cleanupError;
    console.error(cleanupError);
  }
}
