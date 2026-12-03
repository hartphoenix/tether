import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { version } from "../package.json";
import { defaultProfilePath, resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { controlLaunch, ensureDaemon, stopDaemon } from "../src/server/lifecycle";
import { bundleDoctor, reconcileBundle, type BundleOptions } from "../src/cli/bundle";
import { fakeAgentHosts } from "./fake-agent-hosts";
import { macAccountCheck } from "./mac-account";
import { enterView } from "./reader-launch";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** A fake home with both hosts on PATH and a running service; `api` calls the reader view's routes. */
async function panel() {
  const home = await mkdtemp("/tmp/tether-agent-hosts-test-");
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const config = resolveConfig({ profile: "panel", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  const hosts = fakeAgentHosts(join(home, ".codex"));
  const options: BundleOptions = { home, installRoot: null, which: name => name, run: hosts.run, hosts: async () => [] };
  const daemon: TetherDaemon = createDaemon({ ...macAccountCheck, config, web: () => new Response("test"), agentHosts: options });
  cleanup.push(() => daemon.stop());
  await daemon.ready;
  await mkdir(join(home, "documents"));
  await writeFile(join(home, "documents/a.md"), "# A\n");
  const { documentId } = await daemon.service.open(join(home, "documents/a.md"));
  const view = new URL((await daemon.launchView(documentId)).url).pathname;
  const api = (method: "GET" | "POST", body?: unknown, origin = daemon.origin) => fetch(`${daemon.origin}${view}api/agent-hosts`, {
    method, headers: { origin, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const states = async () => Object.fromEntries(((await (await api("GET")).json()) as { hosts: Array<{ host: string; state: string }> }).hosts.map(item => [item.host, item.state]));
  const initialize = (host: string) => fetch(`${daemon.origin}/mcp?host=${host}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  return { home, config, hosts, options, daemon, api, states, initialize, doctor: () => bundleDoctor(config, { ...options, port: daemon.port }) };
}

test("connecting one host runs setup for that host alone; it is set up, then connected after one initialize", async () => {
  const p = await panel();
  expect(await p.states()).toEqual({ claude: "available", codex: "available" });
  p.hosts.state.calls.length = 0;
  const response = await p.api("POST", { host: "claude" });
  expect(response.status).toBe(200);
  const result = await response.json() as { hosts: Array<{ host: string; state: string }>; failed: string[] };
  expect(result.failed).toEqual([]);
  expect(result.hosts.map(item => [item.host, item.state])).toEqual([["claude", "set_up"], ["codex", "available"]]);
  // Nothing touched Codex beyond listing it, and nothing else in the bundle ran.
  expect(p.hosts.state.calls.filter(call => call[0] === "codex" && !call.includes("list"))).toEqual([]);
  expect(p.hosts.state.codex.installed).toBe(false);
  expect(await Bun.file(join(p.config.configDir, "harness-plugins.json")).json()).toEqual({ claude: "plugin" });
  expect(await Bun.file(defaultProfilePath(p.home, { HOME: p.home })).exists()).toBe(false);
  // Doctor reads the same comparison and finds nothing to repair in Claude Code.
  expect((await p.doctor()).differences.filter(item => item.part.startsWith("claude_"))).toEqual([]);
  expect((await p.initialize("claude")).ok).toBe(true);
  await Bun.sleep(100);
  expect(await p.states()).toEqual({ claude: "connected", codex: "available" });
});

test("a request from another origin cannot connect a host", async () => {
  const p = await panel();
  const response = await p.api("POST", { host: "codex" }, "https://elsewhere.example");
  expect(response.status).toBe(403);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("origin_mismatch");
  // Without Origin or a same-origin Referer, a state change is refused too.
  const bare = await fetch(`${p.daemon.origin}${new URL((await p.daemon.launchView((await p.daemon.service.open(join(p.home, "documents/a.md"))).documentId)).url).pathname}api/agent-hosts`, { method: "POST", body: JSON.stringify({ host: "codex" }) });
  expect(bare.status).toBe(403);
  expect(p.hosts.state.codex.installed).toBe(false);
  expect(await Bun.file(join(p.config.configDir, "harness-plugins.json")).exists()).toBe(false);
});

test("the reader never repairs a host Tether was installed into: a plugin the user turned off stays off", async () => {
  const p = await panel();
  await reconcileBundle(p.config, "setup", { ...p.options, port: p.daemon.port });
  p.hosts.state.claude.enabled = false;
  expect(await p.states()).toEqual({ claude: "differs", codex: "set_up" });
  expect((await p.doctor()).hosts.find(item => item.host === "claude")).toMatchObject({ state: "differs", differences: ["Claude Code: The Tether plugin is turned off. Run tether setup to fix it."] });
  const refused = await p.api("POST", { host: "claude" });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: { message: string } }).error.message).toBe("Only an agent host Tether was never installed into can be connected here. Run tether setup instead.");
  expect(p.hosts.state.claude.enabled).toBe(false);
  expect((await p.api("POST", { host: "elsewhere" })).status).toBe(400);
});

test("a host doctor could not check shows doctor's reason and offers nothing, even when Tether was never installed into it", async () => {
  const p = await panel();
  await mkdir(join(p.home, ".codex"));
  p.hosts.state.codex.listFails = true;
  expect(await p.states()).toEqual({ claude: "available", codex: "differs" });
  expect((await p.doctor()).hosts.find(item => item.host === "codex")!.differences).toContain("Codex: could not check. codex plugin list failed: timed out");
  expect((await p.api("POST", { host: "codex" })).status).toBe(400);
  expect(p.hosts.state.codex.installed).toBe(false);
});

test("a service started the way the installer starts it compares the same home as doctor run from that shell", async () => {
  // The panel's other tests hand the service a home; a real service has only the environment its launcher passes it.
  const home = await realpath(await mkdtemp("/tmp/tether-agent-hosts-service-"));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  await mkdir(bin);
  // Each host's plugin list after setup, as the stand-ins answer it; nothing else runs during a check.
  await writeFile(join(bin, "claude"), `#!/bin/sh\necho '[{"id":"tether@tether","enabled":true}]'\n`, { mode: 0o755 });
  await writeFile(join(bin, "codex"), `#!/bin/sh\necho '{"installed":[{"pluginId":"tether@tether","version":"${version}","enabled":true}]}'\n`, { mode: 0o755 });
  const config = resolveConfig({ profile: "panel-service", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR, LANG: "en_US.UTF-8",
    TETHER_PROFILE: config.profile, TETHER_CONFIG_DIR: config.configDir, TETHER_RUNTIME_DIR: config.runtimeDir, TETHER_SUPPRESS_BROWSER: "1" };
  const service = await ensureDaemon({ config, env });
  cleanup.push(() => stopDaemon(config).catch(() => {}));
  const hosts = fakeAgentHosts(join(home, ".codex"));
  await reconcileBundle(config, "setup", { home, installRoot: null, which: name => name, run: hosts.run, hosts: async () => [], port: Number(new URL(service.origin).port) });

  const cli = Bun.spawn([process.execPath, "mdreview", "doctor"], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });
  const [output, errors] = await Promise.all([new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited]);
  if (!output) throw new Error(`doctor printed nothing: ${errors}`);
  const doctor = (JSON.parse(output) as { data: { bundle: { differences: unknown[]; hosts: unknown[] } } }).data.bundle;
  expect(doctor.differences, errors).toEqual([]);
  await writeFile(join(home, "a.md"), "# A\n");
  const view = await enterView((await controlLaunch(config, join(home, "a.md"))).url);
  const panel = await (await fetch(`${view.base}api/agent-hosts?fresh`, { headers: view.cookie ? { cookie: view.cookie } : {} })).json() as { hosts: unknown[] };
  expect(panel.hosts).toEqual(doctor.hosts);
}, 30_000);
