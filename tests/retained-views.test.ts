import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { ViewStore } from "../src/server/view-store";
import { LocalFileAccess } from "../src/documents/file-access";
import { controlRequest } from "../src/server/lifecycle";

const directories: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture() {
  const directory = await realpath(await mkdtemp("/tmp/tether-retained-")); directories.push(directory);
  const path = join(directory, "doc.md"); await writeFile(path, "# Retained\n");
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const start = async (extra = {}) => { const daemon = await startDaemon({ config, keepAlive: true, web: () => new Response("reader"), ...extra }); daemons.push(daemon); return daemon; };
  return { path, config, start };
}
async function launch(daemon: TetherDaemon, path: string) {
  const response = await fetch(daemon.mintTicket(await daemon.service.open(path)).url, { redirect: "manual" });
  const route = response.headers.get("location")!, cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  return { route, cookie, id: route.split("/")[2]! };
}

test("100000 retained views start without restoration and resolve only requested IDs", async () => {
  const f = await fixture(); let daemon = await f.start();
  const reader = await launch(daemon, f.path), db = daemon.service.store.db;
  const insert = db.query("INSERT INTO reader_views(id,kind,path,verifier,created_at) VALUES(?,?,?,?,?)");
  db.transaction(() => { for (let n = 1; n < 100000; n++) insert.run(`history-${n}`, n % 2 ? "document" : "folio", n % 2 ? `/missing/${n}.md` : null, "a".repeat(64), 1); })();
  await daemon.stop();
  const list = ViewStore.prototype.list, get = ViewStore.prototype.get, inspect = LocalFileAccess.prototype.inspect;
  let lookups = 0, inspections = 0;
  ViewStore.prototype.list = () => { throw new Error("Global enumeration is forbidden"); };
  ViewStore.prototype.get = function(id) { lookups++; return get.call(this, id); };
  LocalFileAccess.prototype.inspect = function(path) { inspections++; return inspect.call(this, path); };
  const heapBefore = process.memoryUsage().heapUsed, started = performance.now();
  try {
    daemon = await f.start();
    const startupMs = performance.now() - started;
    expect(daemon.sessions.size).toBe(0); expect(inspections).toBe(0); expect(lookups).toBe(0);
    const lookupStart = performance.now();
    const result = await controlRequest<any>(f.config, "/control/recovery/views", { keys: [{ id: reader.id, kind: "document" }, { id: "history-2", kind: "folio" }] }, { start: false });
    const lookupMs = performance.now() - lookupStart;
    expect(result.views).toHaveLength(2); expect(lookups).toBe(2); expect(inspections).toBe(0);
    expect((await fetch(daemon.origin + reader.route)).status).toBe(200);
    expect((await fetch(daemon.origin + reader.route + "api/bootstrap")).status).toBe(401); expect(inspections).toBe(0);
    expect((await fetch(daemon.origin + reader.route + "api/bootstrap", { headers: { cookie: reader.cookie } })).status).toBe(200);
    expect(daemon.sessions.size).toBe(1); expect(inspections).toBe(2);
    console.log(JSON.stringify({ records: 100000, startupMs, lookupMs, lookupRows: 2, startupRestorations: 0, authorizedRestorations: 1, heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore }));
    await expect(controlRequest(f.config, "/control/recovery/views", { keys: Array.from({ length: 101 }, () => ({ id: reader.id, kind: "document" })) }, { start: false })).rejects.toThrow();
  } finally { ViewStore.prototype.list = list; ViewStore.prototype.get = get; LocalFileAccess.prototype.inspect = inspect; }
});

test("eviction releases grants and bindings, preserves durable state, and leaves another view valid", async () => {
  const f = await fixture(); let clock = 1000;
  const daemon = await f.start({ now: () => clock, sessionIdleMs: 60_000 });
  const first = await launch(daemon, f.path), second = await launch(daemon, f.path);
  const store = new ViewStore(daemon.service.store.db);
  const draft = { body: "unsaved", baseRevision: "original-conflict-base", scroll: 12, updatedAt: clock };
  store.saveDraft(first.id, draft); store.savePosition(first.id, 123, 150);
  clock += 45_000;
  await fetch(daemon.origin + second.route + "api/bootstrap", { headers: { cookie: second.cookie } });
  clock += 30_000; await Bun.sleep(550);
  expect(daemon.sessions.has(first.id)).toBe(false); expect(daemon.sessions.has(second.id)).toBe(true);
  expect(store.draft(first.id)).toEqual(draft); expect(store.position(first.id)).toBe(123); expect(store.zoom(first.id)).toBe(150);
  expect((await fetch(daemon.origin + second.route + "api/bootstrap", { headers: { cookie: second.cookie } })).status).toBe(200);
  clock += 100_000; await Bun.sleep(550);
  expect(daemon.sessions.size).toBe(0);
  expect((daemon.service as any).sessions.size).toBe(0);
  expect((daemon.service.fileAccess(daemon.service.store.localMachineId) as any).bindings.size).toBe(0);
  expect((await fetch(daemon.origin + first.route + "api/bootstrap", { headers: { cookie: first.cookie } })).status).toBe(200);
  expect(store.draft(first.id)).toEqual(draft);
});

test("concurrent reconstruction coalesces and revocation fences an in-flight restoration", async () => {
  const f = await fixture(); let daemon = await f.start();
  const reader = await launch(daemon, f.path); await daemon.stop(); daemon = await f.start();
  const open = daemon.service.open.bind(daemon.service);
  let opens = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  daemon.service.open = async (...args) => { opens++; await gate; return open(...args); };
  const requests = Array.from({ length: 4 }, () => fetch(daemon.origin + reader.route + "api/bootstrap", { headers: { cookie: reader.cookie } }));
  for (let n = 0; !opens && n < 100; n++) await Bun.sleep(5);
  expect(opens).toBe(1); daemon.revokeSession(reader.id); release();
  expect((await Promise.all(requests)).map(r => r.status)).toEqual([401, 401, 401, 401]);
  expect(daemon.sessions.size).toBe(0); expect(new ViewStore(daemon.service.store.db).get(reader.id)).toBeNull();
  expect((daemon.service as any).sessions.size).toBe(0);
});

test("concurrent authorized requests share successful restoration and uncached revoke stays revoked", async () => {
  const f = await fixture(); let daemon = await f.start();
  const reader = await launch(daemon, f.path), revoked = await launch(daemon, f.path);
  await daemon.stop(); daemon = await f.start(); daemon.revokeSession(revoked.id);
  const open = daemon.service.open.bind(daemon.service); let opens = 0;
  daemon.service.open = async (...args) => { opens++; await Bun.sleep(20); return open(...args); };
  const results = await Promise.all(Array.from({ length: 8 }, () => fetch(daemon.origin + reader.route + "api/bootstrap", { headers: { cookie: reader.cookie } })));
  expect(results.every(response => response.status === 200)).toBe(true); expect(opens).toBe(1);
  expect((await fetch(daemon.origin + revoked.route + "api/bootstrap", { headers: { cookie: revoked.cookie } })).status).toBe(401);
  expect(opens).toBe(1);
});

test("ongoing reader requests pin runtime grants across maintenance", async () => {
  const f = await fixture(); let clock = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reading = false;
  const daemon = await f.start({ now: () => clock, sessionIdleMs: 1000, web: async () => { reading = true; await gate; return new Response("reader"); } });
  const reader = await launch(daemon, f.path);
  const pending = fetch(daemon.origin + reader.route + "pin-fixture", { headers: { cookie: reader.cookie } });
  for (let n = 0; !reading && n < 100; n++) await Bun.sleep(5);
  expect(reading).toBe(true); clock = 60_000; await Bun.sleep(550);
  expect(daemon.sessions.has(reader.id)).toBe(true); release(); expect((await pending).status).toBe(200);
  clock = 120_000; await Bun.sleep(550); expect(daemon.sessions.has(reader.id)).toBe(false);
});
