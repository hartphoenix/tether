import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { ViewStore } from "../src/server/view-store";
import { LocalFileAccess } from "../src/documents/file-access";
import { controlLaunch, controlRequest } from "../src/server/lifecycle";
import { macAccountCheck } from "./mac-account";

const directories: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function fixture() {
  const directory = await realpath(await mkdtemp("/tmp/tether-retained-")); directories.push(directory);
  const path = join(directory, "doc.md"); await writeFile(path, "# Retained\n");
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const start = async (extra = {}) => { const daemon = await startDaemon({ ...macAccountCheck, config, keepAlive: true, web: () => new Response("reader"), ...extra }); daemons.push(daemon); return daemon; };
  return { path, config, start };
}
async function launch(daemon: TetherDaemon, path: string) {
  const launch = await controlLaunch(daemon.config, path);
  const route = new URL(launch.url).pathname;
  return { route, cookie: "", id: route.split("/")[2]! };
}

test("100000 retained views start without enumeration and resolve only requested IDs", async () => {
  const f = await fixture(); let daemon = await f.start();
  const reader = await launch(daemon, f.path), db = daemon.service.store.db;
  const insert = db.query("INSERT INTO reader_views(id,kind,document_id,verifier,created_at) VALUES(?,?,?,?,?)");
  const documentId = daemon.service.store.documentForPath(await realpath(f.path))!.id;
  db.transaction(() => { for (let n = 1; n < 100000; n++) insert.run(`history-${n}`, n % 2 ? "document" : "folio", n % 2 ? documentId : null, "a".repeat(64), 1); })();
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
    expect(inspections).toBe(0); expect(lookups).toBe(0);
    const lookupStart = performance.now();
    const result = await controlRequest<any>(f.config, "/control/recovery/views", { keys: [{ id: reader.id, kind: "document" }, { id: "history-2", kind: "folio" }] }, { start: false });
    const lookupMs = performance.now() - lookupStart;
    expect(result.views).toHaveLength(2); expect(lookups).toBe(2); expect(inspections).toBe(0);
    expect((await fetch(daemon.origin + reader.route)).status).toBe(200);
    // A view's request reads its document's record and the file; nothing is restored or remembered.
    expect((await fetch(daemon.origin + reader.route + "api/bootstrap")).status).toBe(200);
    expect((await fetch(daemon.origin + reader.route + "api/bootstrap")).status).toBe(200);
    expect(inspections).toBe(0);
    console.log(JSON.stringify({ records: 100000, startupMs, lookupMs, lookupRows: 2, heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore }));
    await expect(controlRequest(f.config, "/control/recovery/views", { keys: Array.from({ length: 101 }, () => ({ id: reader.id, kind: "document" })) }, { start: false })).rejects.toThrow();
  } finally { ViewStore.prototype.list = list; ViewStore.prototype.get = get; LocalFileAccess.prototype.inspect = inspect; }
});

test("a view keeps its saved state across restarts and a revoked view stays refused", async () => {
  const f = await fixture(); let daemon = await f.start();
  const first = await launch(daemon, f.path), second = await launch(daemon, f.path);
  const draft = { body: "unsaved", baseRevision: "original-conflict-base", locationVersion: 1, scroll: 12, updatedAt: 1000 };
  let store = new ViewStore(daemon.service.store.db);
  store.saveDraft(first.id, draft); store.savePosition(first.id, 123, 150);
  daemon.revokeView(second.id);
  await daemon.stop(); daemon = await f.start(); store = new ViewStore(daemon.service.store.db);
  const bootstrap = await fetch(daemon.origin + first.route + "api/bootstrap");
  expect(bootstrap.status).toBe(200);
  expect((await bootstrap.json()).draft).toEqual(draft);
  expect(store.position(first.id)).toBe(123); expect(store.zoom(first.id)).toBe(150);
  expect((await fetch(daemon.origin + second.route + "api/bootstrap")).status).toBe(401);
  expect(store.get(second.id)).toBeNull();
});
