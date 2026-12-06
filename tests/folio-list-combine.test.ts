import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RecentsRegistry, RecentsService } from "../src/recents/index";
import type { HostAdapter } from "../src/hosts/host-adapter";
import { PrivateStore } from "../src/storage/private-store";
import { createDaemon, startDaemon as startLegacyDaemon, type TetherDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";

const startDaemon = (options: Parameters<typeof createDaemon>[0]) => startLegacyDaemon({ accountCheck: { status: "not_applicable" }, ...options });
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const DOCUMENTS = 3;

/**
 * A real registry over three documents. `visits` counts documents walked: the registry asks for a
 * document's agents once per document per walk. Until `release`, a walk waits on its first document.
 */
async function fixture() {
  const directory = await mkdtemp(join("/tmp", "tether-folio-list-"));
  const store = new PrivateStore(join(directory, "tether.sqlite"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }), () => store.close());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let gated = false;
  const counts = { visits: 0 };
  const registry = new RecentsRegistry({
    path: join(directory, "recent-files.json"), database: store.db,
    agents: () => { counts.visits++; return []; },
    readBody: async row => { if (gated) await gate; return `# ${row.path}`; },
  });
  for (let index = 0; index < DOCUMENTS; index++) {
    const path = join(directory, `document-${index}.md`);
    await writeFile(path, `# Document ${index}\n`);
    await registry.add(path);
  }
  // Titles are read only when a file changes; forget them so the next walk reads each body again.
  (registry as unknown as { titles: Map<string, unknown> }).titles.clear();
  const service = new RecentsService(registry, {} as HostAdapter);
  return { registry, service, counts, hold: () => { gated = true; }, release };
}

test("ten identical list requests at once walk the documents once", async () => {
  const f = await fixture();
  const lists = await Promise.all(Array.from({ length: 10 }, () => f.service.folioSnapshot({ view: "all" }, { signal: new AbortController().signal, expire: true })));
  expect(f.counts.visits).toBe(DOCUMENTS);
  expect(new Set(lists.map(list => list.sequence)).size).toBe(1);
  expect(lists[0]!.files).toHaveLength(DOCUMENTS);
});

test("a request whose caller leaves before its work runs walks nothing", async () => {
  const f = await fixture();
  f.hold();
  const running = f.service.folioSnapshot({ view: "all" });
  const caller = new AbortController();
  const abandoned = f.service.folioSnapshot({ view: "active", sort: "name" }, { signal: caller.signal });
  caller.abort();
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
  f.release();
  await running;
  await Bun.sleep(5);
  expect(f.counts.visits).toBe(DOCUMENTS);
});

test("one list request, expiry included, makes one pass over the documents", async () => {
  const f = await fixture();
  await f.registry.setRetention({ mode: "days", days: 30 });
  const [first] = await f.registry.listFolio({ view: "active" });
  await f.registry.archive([{ documentId: first!.id }]);
  f.counts.visits = 0;
  expect((await f.service.expire()).deleted).toEqual([]);
  expect(f.counts.visits).toBe(0);
  expect((await f.service.folioSnapshot({ view: "all" }, { expire: true })).files).toHaveLength(DOCUMENTS);
  expect(f.counts.visits).toBe(DOCUMENTS);
});

test("one caller leaving does not stop the others; all leaving stops the walk, and abandoned work never delays later requests", async () => {
  const f = await fixture();
  f.hold();
  const callers = [new AbortController(), new AbortController(), new AbortController()];
  const asks = callers.map(caller => f.service.folioSnapshot({ view: "all" }, { signal: caller.signal }));
  // Abandoned requests queued behind the slow one.
  for (let index = 0; index < 5; index++) {
    const caller = new AbortController();
    const ask = f.service.folioSnapshot({ view: "all", query: `abandoned ${index}` }, { signal: caller.signal });
    caller.abort();
    await expect(ask).rejects.toMatchObject({ name: "AbortError" });
  }
  await Bun.sleep(1);
  expect(f.counts.visits).toBe(1);
  callers[0]!.abort();
  await expect(asks[0]).rejects.toMatchObject({ name: "AbortError" });
  f.release();
  expect((await asks[1])!.files).toHaveLength(DOCUMENTS);
  expect((await asks[2])!.files).toHaveLength(DOCUMENTS);
  expect(f.counts.visits).toBe(DOCUMENTS);

  // Now every caller of a slow walk leaves: it stops after the document it was reading.
  const second = await fixture();
  second.hold();
  const leaving = [new AbortController(), new AbortController()];
  const left = leaving.map(caller => second.service.folioSnapshot({ view: "all" }, { signal: caller.signal }));
  await Bun.sleep(1);
  expect(second.counts.visits).toBe(1);
  for (const caller of leaving) caller.abort();
  for (const ask of left) await expect(ask).rejects.toMatchObject({ name: "AbortError" });
  second.release();
  const started = performance.now();
  const later = await second.service.folioSnapshot({ view: "all" });
  expect(later.files).toHaveLength(DOCUMENTS);
  expect(second.counts.visits).toBe(1 + DOCUMENTS);
  expect(performance.now() - started).toBeLessThan(1_000);
});

test("the control route combines identical lists, walks once per list, and drops a list whose caller disconnected", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-folio-route-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon: TetherDaemon = await startDaemon({ config, web: () => new Response("reader") });
  cleanup.push(() => daemon.stop());
  for (let index = 0; index < DOCUMENTS; index++) {
    const path = join(directory, `document-${index}.md`);
    await writeFile(path, `# Document ${index}\n`);
    await daemon.service.open(path);
  }
  // Each step waits on what the service did, never on time: concurrent requests reach it in no fixed order.
  let changed = () => {};
  const until = (done: () => boolean) => new Promise<void>(resolve => {
    const check = () => { if (done()) { changed = () => {}; resolve(); } };
    changed = check; check();
  });
  const original = RecentsRegistry.prototype.listFolio;
  let walks = 0, gate: Promise<void> | undefined;
  const spy = spyOn(RecentsRegistry.prototype, "listFolio").mockImplementation(async function (this: RecentsRegistry, ...args) {
    walks++; changed();
    await gate;
    return original.apply(this, args);
  });
  cleanup.push(() => spy.mockRestore());
  /** The list requests the service received: their view, the caller's signal, and the service's answer. */
  const received: { view?: string; signal?: AbortSignal; answer: Promise<unknown> }[] = [];
  const snapshot = RecentsService.prototype.folioSnapshot;
  const service = spyOn(RecentsService.prototype, "folioSnapshot").mockImplementation(function (this: RecentsService, ...args) {
    const answer = snapshot.apply(this, args);
    received.push({ view: args[0]?.view, signal: args[1]?.signal, answer: answer.catch(() => {}) });
    changed();
    return answer;
  });
  cleanup.push(() => service.mockRestore());
  const list = (body: Record<string, unknown>, signal?: AbortSignal) => controlRequest<{ files: unknown[] }>(config, "/control/folio/list", body, { signal });

  expect((await list({ view: "all" })).files).toHaveLength(DOCUMENTS);
  expect(walks).toBe(1);

  walks = 0;
  let release!: () => void;
  gate = new Promise(resolve => { release = resolve; });
  received.length = 0;
  const ten = Array.from({ length: 10 }, () => list({ view: "all" }));
  // All ten have joined before the shared walk may finish.
  await until(() => received.length === 10);
  release();
  for (const result of await Promise.all(ten)) expect(result.files).toHaveLength(DOCUMENTS);
  expect(walks).toBe(1);

  walks = 0;
  gate = new Promise(resolve => { release = resolve; });
  received.length = 0;
  const running = list({ view: "all" });
  // The list ahead is walking, held, before the one whose caller will leave is sent, so that one waits in the queue.
  await until(() => walks === 1);
  const caller = new AbortController();
  const abandoned = list({ view: "active" }, caller.signal);
  await until(() => received.some(request => request.view === "active"));
  const queued = received.find(request => request.view === "active")!;
  caller.abort();
  await expect(abandoned).rejects.toBeDefined();
  // The service has seen its caller go.
  if (!queued.signal!.aborted) await new Promise(resolve => queued.signal!.addEventListener("abort", resolve, { once: true }));
  release();
  await running;
  await queued.answer;
  expect(walks).toBe(1);
});
