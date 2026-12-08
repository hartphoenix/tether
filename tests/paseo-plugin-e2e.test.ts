import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { controlLaunch } from "../src/server/lifecycle";
import { runCli } from "../src/cli/main";
import { resolveConfig, type TetherConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { Hub } from "../integrations/paseo/server/hub";
import { createTetherRunner } from "../integrations/paseo/server/tether-cli";
import { TetherConnection } from "../integrations/paseo/server/connection";
import { readPaseoHostId } from "../integrations/paseo/server/turn-sdk";
import type { DocumentIntent, PumpBatch } from "../integrations/paseo/shared/contracts";
import { macAccountCheck } from "./mac-account";

// The plugin hub against a real daemon through its real connection (found by the real CLI); only Paseo is simulated.
let root: string;
let config: TetherConfig;
let daemon: TetherDaemon;
let hub: Hub;
let connection: TetherConnection | undefined;
const lifetime = new AbortController();
let project: string;
const profile = "paseo-e2e";
const pending = new Set<Promise<unknown>>();
let closing = false;
const savedWorkspace = process.env.TETHER_PASEO_WORKSPACE_ID;
const savedPaseoHome = process.env.PASEO_HOME;

async function whileRunning<T>(operation: () => Promise<T>): Promise<T> {
  if (closing) throw new Error("Paseo test fixture is closing.");
  const result = operation();
  pending.add(result);
  try { return await result; }
  finally { pending.delete(result); }
}

function fixtureCli(args: string[]) {
  return whileRunning(() => runCli(args, { config }));
}

function fixturePids(pattern: string): number[] {
  const matches = Bun.spawnSync(["pgrep", "-f", pattern]);
  if (matches.exitCode === 1) return [];
  if (matches.exitCode !== 0) throw new Error("Could not inspect Paseo fixture processes.");
  return matches.stdout.toString().trim().split("\n").map(Number).filter(pid => {
    const processInfo = Bun.spawnSync(["ps", "eww", "-p", String(pid), "-o", "command="]);
    if (processInfo.exitCode === 1) return false; // Exited after pgrep.
    if (processInfo.exitCode !== 0) throw new Error(`Could not inspect fixture candidate ${pid}.`);
    const fields = processInfo.stdout.toString().trim().split(/\s+/);
    return fields.includes(`TETHER_CONFIG_DIR=${config.configDir}`) &&
      fields.includes(`TETHER_RUNTIME_DIR=${config.runtimeDir}`);
  });
}

async function stopFixtureProcesses(pattern: string): Promise<void> {
  for (const pid of fixturePids(pattern)) {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    if (fixturePids(pattern).length === 0) return;
    await Bun.sleep(20);
  }
}

/** Watch the hub as a client's subscription does, until it reaches a state; the watch then ends. */
async function until(executor: boolean, check: (batch: PumpBatch) => boolean, timeoutMs = 45_000): Promise<PumpBatch> {
  const controller = new AbortController();
  let last: PumpBatch | undefined;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let reached: PumpBatch | undefined;
    await hub.watch(executor, false, controller.signal, batch => {
      last = batch;
      if (!reached && check(batch)) { reached = batch; controller.abort(); }
    });
    if (reached) return reached;
  } finally { clearTimeout(timer); }
  throw new Error(`condition not reached: ${JSON.stringify(last?.status)}`);
}

beforeAll(() => whileRunning(async () => {
  root = await realpath(await mkdtemp("/tmp/tether-paseo-e2e-"));
  const dirs = { TETHER_RUNTIME_DIR: join(root, "runtime"), TETHER_CONFIG_DIR: join(root, "config") };
  if (closing) return;
  const paseoHome = join(root, "paseo-home");
  await mkdir(paseoHome);
  await writeFile(join(paseoHome, "server-id"), `tether-e2e-${crypto.randomUUID().replaceAll("-", "")}\n`);
  process.env.PASEO_HOME = paseoHome;
  config = resolveConfig({ profile, runtimeDir: dirs.TETHER_RUNTIME_DIR, configDir: dirs.TETHER_CONFIG_DIR });
  daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600_000, web: () => new Response("test") });
  await daemon.ready;
  project = join(root, "project");
  await mkdir(project);
  await writeFile(join(project, "plan.md"), "# Plan\n\n[[notes]]\n");
  await writeFile(join(project, "notes.md"), "# Notes\n");
  await writeFile(join(project, "agent.md"), "# Agent draft\n");
  await writeFile(join(project, "research.md"), "# Research\n");
  if (closing) return;
  const run = createTetherRunner({ binary: () => resolve("tether"), profile: () => profile, env: { ...dirs, HOME: root } });
  connection = new TetherConnection((...args) => whileRunning(() => run(...args)), lifetime.signal, { hostId: () => readPaseoHostId() });
  hub = new Hub({ tether: connection });
  hub.attach({ terminalWorkspace: async () => null });
  hub.start();
  await until(false, batch => batch.status.connected && batch.folio !== null);
}), 60_000);

afterAll(async () => {
  closing = true;
  hub?.stop();
  lifetime.abort();
  await connection?.done;
  // A CLI call already launched by the hub can start a detached replacement
  // if it reaches discovery after the in-process daemon has stopped.
  await Promise.allSettled(pending);
  try {
    await daemon?.stop();
  } finally {
    try {
      if (config) {
        // A timed-out runner can reject before its launcher exits. Stop those
        // launchers first so even an unpublished daemon cannot escape cleanup.
        const cli = "/tether ";
        const service = "/(src/server/daemon[.]ts|lib/daemon[.]js) serve$";
        const survivors = { launchers: fixturePids(cli), services: fixturePids(service) };
        await stopFixtureProcesses(cli);
        await stopFixtureProcesses(service);
        expect(fixturePids(service)).toEqual([]);
        expect(fixturePids(cli)).toEqual([]);
        // Fallback cleanup must not hide a failure to drain the fixture.
        expect(survivors).toEqual({ launchers: [], services: [] });
      }
    } finally {
      if (savedWorkspace === undefined) delete process.env.TETHER_PASEO_WORKSPACE_ID;
      else process.env.TETHER_PASEO_WORKSPACE_ID = savedWorkspace;
      if (savedPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = savedPaseoHome;
      if (root) await rm(root, { recursive: true, force: true });
    }
  }
}, 60_000);

test("a Folio click becomes one reader tab for an executor", async () => {
  await hub.open(join(project, "plan.md"), "ws-project");
  const batch = await until(true, candidate => candidate.intents.length > 0);
  expect(batch.intents).toHaveLength(1);
  expect(batch.intents[0]!.workspaceId).toBe("ws-project");
  const exchange = await fetch((batch.intents[0]! as DocumentIntent).url, { redirect: "manual" });
  expect(exchange.status).toBe(200);
  await hub.ack([batch.intents[0]!.id]);

  // A wikilink clicked in that reader opens beside it through the same path.
  const location = new URL((batch.intents[0]! as DocumentIntent).url).pathname;
  const cookie = (exchange.headers.get("set-cookie")?.split(";")[0] ?? "");
  const clicked = await fetch(new URL("api/open", `${daemon.origin}${location}`), {
    method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ target: "notes" }),
  });
  expect(clicked.status).toBe(200);
  const linked = await until(true, candidate => candidate.intents.length > 0);
  expect(linked.intents[0]!.workspaceId).toBe("ws-project");
  expect((await fetch((linked.intents[0]! as DocumentIntent).url, { redirect: "manual" })).status).toBe(200);
  await hub.ack(linked.intents.map(intent => intent.id));
}, 60_000);

test("an agent's open and an agent's add each light only its own workspace's button", async () => {
  process.env.TETHER_PASEO_WORKSPACE_ID = "ws-agent";
  try {
    const opened = await fixtureCli(["open", join(project, "agent.md")]);
    expect(opened.response).toMatchObject({ ok: true, data: { notified: true, opened: false } });
    // Notices can arrive before Folio has refreshed their document titles.
    const noticed = await until(true, batch => batch.notices["ws-agent"]?.name === "Agent draft");
    expect(noticed.notices).toEqual({ "ws-agent": { path: join(project, "agent.md"), name: "Agent draft", documentId: expect.any(String), machineId: expect.any(String) } });
    expect(noticed.notices["ws-agent"]!.documentId).toBe(noticed.folio?.find(entry => entry.path === join(project,"agent.md"))?.documentId);
    expect(noticed.intents).toEqual([]);

    process.env.TETHER_PASEO_WORKSPACE_ID = "ws-other";
    const added = await fixtureCli(["add", join(project, "research.md")]);
    expect(added.response).toMatchObject({ ok: true });
    const both = await until(false, batch => batch.notices["ws-other"]?.name === "Research");
    expect(both.notices["ws-other"]).toEqual({ path: join(project, "research.md"), name: "Research" });
  } finally { delete process.env.TETHER_PASEO_WORKSPACE_ID; }

  // A user's own opens (here, a document reached by a reader link) never announce anything.
  expect(Object.values(hub.batch(false).notices).map(notice => notice.path)).not.toContain(join(project, "notes.md"));
}, 60_000);

test("pinning round-trips through Folio", async () => {
  await hub.pin(join(project, "plan.md"), true);
  const pinned = await until(false, batch => batch.folio?.find(entry => entry.path === join(project, "plan.md"))?.pinned === true);
  expect(pinned.folio?.[0]?.path).toBe(join(project, "plan.md"));
}, 60_000);

test("embedded Folios mint directly and route row opens to their own workspace", async () => {
  // Folio only opens registered paths; it does not grant arbitrary filesystem access.
  await fixtureCli(["add", join(project, "plan.md"), join(project, "notes.md")]);
  for (const workspaceId of ["ws-embed-a", "ws-embed-b"]) {
    process.env.TETHER_PASEO_WORKSPACE_ID = workspaceId;
    try {
      await fixtureCli(["add", join(project, "notes.md")]);
      await until(false, batch => batch.notices[workspaceId]?.path === join(project, "notes.md"));
    } finally { delete process.env.TETHER_PASEO_WORKSPACE_ID; }
    const launch = await hub.folioView(workspaceId);
    expect(hub.batch(true).intents).toEqual([]);
    const exchange = await fetch(launch.url, { redirect: "manual" });
    expect(exchange.status).toBe(200);
    const location = new URL(launch.url);
    expect(location.pathname).toMatch(/^\/r\/[^/]+\/$/);
    const cookie = (exchange.headers.get("set-cookie")?.split(";")[0] ?? "");
    expect((await fetch(location)).status).toBe(200);
    expect((await fetch(new URL("api/snapshot", location))).status).toBe(200);
    const page = await fetch(location, { headers: { cookie } });
    expect(page.status).toBe(200);
    const openUrl = new URL("api/open", location);
    const options = { method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ path: join(project, "notes.md") }) };
    expect((await fetch(openUrl, { ...options, headers: { ...options.headers, origin: "http://untrusted.invalid" } })).status).toBe(403);
    expect((await fetch(openUrl, options)).status).toBe(200);
    const batch = await until(true, candidate => candidate.intents.length > 0);
    expect(batch.intents).toHaveLength(1);
    expect(batch.intents[0]!.workspaceId).toBe(workspaceId);
    expect(batch.notices[workspaceId]).toBeUndefined();
    expect((await fetch((batch.intents[0]! as DocumentIntent).url, { redirect: "manual" })).status).toBe(200);
    await hub.ack(batch.intents.map(intent => intent.id));
    await until(false, candidate => candidate.notices[workspaceId] === undefined);
  }
}, 60_000);


test("Paseo theme inheritance is cookie-scoped, live, and unavailable in other hosts", async () => {
  const clientId = crypto.randomUUID();
  await hub.theme(clientId, "paseo-midnight");
  const launch = await whileRunning(() => controlLaunch(config, join(project, "notes.md"), { host: "paseo" }));
  const url = new URL(launch.url); url.searchParams.set("themeClient", clientId);
  const exchange = await fetch(url, { redirect: "manual" });
  const cookie = exchange.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  expect(cookie).toContain("tether_paseo_theme=");
  const root = new URL(exchange.headers.get("location")!, daemon.origin);
  const get = async (path: string) => (await fetch(new URL(path, root), { headers: { cookie } })).json() as Promise<any>;
  expect((await get('api/bootstrap')).preferences.paseoTheme).toBe('separate');
  const choose = async (body: unknown) => fetch(new URL('api/preferences', root), { method: 'PUT', headers: { cookie, origin: daemon.origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect((await (await choose({ paseoTheme: 'inherit' })).json()).theme).toBe('paseo-midnight');
  expect((await get('api/preferences')).theme).toBe('paseo-midnight');
  const resized = await (await choose({ railWidth: 500, uiScale: 1.25 })).json() as any;
  expect(resized).toMatchObject({ theme: 'paseo-midnight', paseoTheme: 'inherit', railWidth: 500, uiScale: 1.25 });
  expect(await get('api/preferences')).toMatchObject({ theme: 'paseo-midnight', paseoTheme: 'inherit', uiScale: 1.25 });
  await hub.theme(clientId, 'paseo-ghostty');
  expect((await get('api/preferences')).theme).toBe('paseo-ghostty');
  await hub.theme(clientId, null);
  expect((await get('api/bootstrap')).preferences.theme).toBe('paseo-ghostty');
  const normal = await whileRunning(() => controlLaunch(config, join(project, 'notes.md'), { host: 'browser' }));
  const normalUrl = new URL(normal.url); normalUrl.searchParams.set('themeClient', clientId);
  const normalExchange = await fetch(normalUrl, { redirect: 'manual' });
  expect(normalExchange.headers.getSetCookie()).toHaveLength(0);
  const normalRoot = new URL(normalExchange.headers.get('location')!, daemon.origin);
  const normalCookie = 'tether_paseo_theme=' + clientId;
  const bootstrap = await (await fetch(new URL('api/bootstrap', normalRoot), { headers: { cookie: normalCookie } })).json() as any;
  expect(bootstrap.preferences.paseoTheme).toBeUndefined();
  expect(bootstrap.preferences.theme).not.toBe('paseo-ghostty');
  const rejected = await fetch(new URL('api/preferences', normalRoot), { method: 'PUT', headers: { cookie: normalCookie, origin: daemon.origin, 'content-type': 'application/json' }, body: JSON.stringify({ paseoTheme: 'inherit' }) });
  expect(rejected.status).toBe(400);
}, 15000);
