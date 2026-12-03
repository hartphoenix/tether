import "./no-system-browser";
/** Isolated source-style supervision; never touches an installed profile/job. */
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readDiscovery, resolveConfig } from "../src/server/config";
import { discoverDaemon, ensureDaemon, stopDaemon } from "../src/server/lifecycle";
import { deliberatelyStopped } from "../src/server/start-policy";
import { headlessAssets } from "./install-headless";
assert.equal(process.platform, "darwin");
const root = await realpath(await mkdtemp("/tmp/tether-launchd-policy-"));
const profile = `lifecycle-${process.pid}`;
const config = resolveConfig({ profile, configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
const assets = headlessAssets({ role: "service", platform: "darwin", profile, directory: root, checkout: resolve("."), bun: process.execPath });
const keepAlive = /<key>KeepAlive<\/key>(<dict>.*?<\/dict>)/.exec(assets.unit)![1];
const label = `local.tether.lifecycle-test.${process.pid}`;
const target = `gui/${process.getuid!()}/${label}`;
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const plist = join(root, "test.plist");
await writeFile(plist, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>--no-env-file</string><string>${xml(resolve("src/server/login.ts"))}</string></array><key>EnvironmentVariables</key><dict><key>TETHER_PROFILE</key><string>${profile}</string><key>TETHER_CONFIG_DIR</key><string>${xml(config.configDir)}</string><key>TETHER_RUNTIME_DIR</key><string>${xml(config.runtimeDir)}</string><key>PATH</key><string>/usr/bin:/bin:/opt/homebrew/bin</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key>${keepAlive}<key>ThrottleInterval</key><integer>10</integer><key>StandardErrorPath</key><string>${xml(join(root, "errors.log"))}</string></dict></plist>`);
async function launchctl(args: string[], required = true) {
  const child = Bun.spawn(["/bin/launchctl", ...args], { stdout: "ignore", stderr: "pipe" });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (required) assert.equal(code, 0, `isolated launchctl ${args[0]}: ${error}`);
}
async function ready(previous?: string) {
  for (let n = 0; n < 250; n++) {
    const daemon = await discoverDaemon(config).catch(() => null);
    if (daemon && daemon.instanceId !== previous) return daemon;
    await Bun.sleep(100);
  }
  throw new Error("Isolated launchd service did not become ready");
}
try {
  await launchctl(["bootstrap", `gui/${process.getuid!()}`, plist]);
  const first = await ready(); process.kill(first.pid, "SIGKILL");
  const recovered = await ready(first.instanceId);
  assert.notEqual(recovered.pid, first.pid);
  await stopDaemon(config, { deliberate: true });
  for (let n = 0; n < 100 && await readDiscovery(config); n++) await Bun.sleep(100);
  for (let n = 0; n < 600; n++) { await Bun.sleep(100); assert.equal(await discoverDaemon(config), null, "deliberate stop must not respawn"); }
  assert(await deliberatelyStopped(config));
  const explicit = await ensureDaemon({ config }); assert(explicit.instanceId); assert(!await deliberatelyStopped(config));
  await stopDaemon(config, { deliberate: true });
  for (let n = 0; n < 100 && await readDiscovery(config); n++) await Bun.sleep(100);
  await launchctl(["bootout", target]);
  await launchctl(["bootstrap", `gui/${process.getuid!()}`, plist]);
  await ready(); assert(!await deliberatelyStopped(config));
  console.log(JSON.stringify({ isolatedLaunchd: true, crashRecovery: true, deliberateStopObservationMs: 60000, explicitStart: true, loginRegistrationClearsStop: true, keepAlive }));
} finally {
  await launchctl(["bootout", target], false);
  await stopDaemon(config, { deliberate: true }).catch(() => {});
  await rm(root, { recursive: true, force: true });
}
