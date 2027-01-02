import { afterEach, expect, mock, test } from "bun:test";
import { acceptBatch, hasOpener, lendOpener, runOrHold, sourceKey, type Delivery } from "../integrations/paseo/client/state";
import type { PumpBatch } from "../integrations/paseo/shared/contracts";
// Reader panels open only on desktop; this test stands in for it.
mock.module("../integrations/paseo/client/web", () => ({ isDesktop: () => true }));
// Keep React Native globals out of the root DOM typecheck; the plugin has its own tsc check.
const readerModule = "../integrations/paseo/client/reader-panels";
type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void };
type ReaderParams = { path: string; documentId?: string };
type ReaderPanels = {
  READER_PANEL: string;
  readerParamsSchema: { safeParse(value: unknown): { success: boolean; data?: ReaderParams } };
  readerIdentity(params: Readonly<ReaderParams>): string;
  fileName(path: string): string;
  startReaderPanels(client: unknown, component: unknown, storage: Storage): () => void;
  takeLaunch(identity: string, workspaceId: string): string | undefined;
  relaunch(identity: string, workspaceId: string, request: () => Promise<unknown>): Promise<string>;
  mountReader(identity: string, workspaceId: string, reopen: (url: string) => void): () => void;
  savedSession(cacheKey: string): string | undefined;
  saveSession(cacheKey: string, url: string | undefined): void;
};
const readers = await import(readerModule) as ReaderPanels;

type Registration = {
  id: string;
  title: string;
  icon: string;
  locations?: readonly string[];
  params?: unknown;
  identity?: (params: ReaderParams) => string;
  Component?: unknown;
  removed: boolean;
};
type OpenedTab = { workspaceId: string; panelId: string; params?: ReaderParams };
const batch = (readerPanels: boolean, folio: PumpBatch["folio"] = []): PumpBatch => ({
  connection: { generation: "g1", tetherPath: "", profile: "preview" }, revision: 0, folio, notices: {}, intents: [], buttons: true, readerPanels,
  // Its own daemon identity, so opened-intent deduplication can't collide with other state tests.
  status: { connected: true, tether: "reader-panels-daemon", error: null },
});
const delivery = (id: string, path?: string, url = `http://127.0.0.1:1/s/view-${id}/`): Delivery => ({ generation: "g1", source: sourceKey(), id, url, workspaceId: "w1", ...(path ? { path } : {}) });

function memoryStorage(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, read: (key: string) => JSON.parse(values.get(key) ?? "null") };
}

function fakeClient() {
  const panels: Registration[] = [];
  const opened: OpenedTab[] = [];
  const acked: string[][] = [];
  const client = {
    addWorkspacePanel: (contribution: any) => {
      const registration: Registration = {
        id: contribution.id,
        title: contribution.title,
        icon: contribution.icon,
        locations: contribution.locations,
        params: contribution.params,
        identity: contribution.identity,
        Component: contribution.Component,
        removed: false,
      };
      panels.push(registration);
      return () => { registration.removed = true; };
    },
    workspaceLayout: (workspaceId: string) => ({
      open: (target: { panelId: string; params?: ReaderParams }) => {
        opened.push({ workspaceId, panelId: target.panelId, params: target.params });
        return { tabId: "tab-1", paneId: "pane-1" };
      },
    }),
    rpc: async (_contract: unknown, input: any) => { acked.push(input.ids); return { acknowledged: input.ids.length }; },
  };
  return { client, panels, opened, acked };
}

const component = () => null;
let stop = () => {};
afterEach(() => { stop(); acceptBatch(batch(false)); });

test("reader identity, params schema, and fallback file name", () => {
  expect(readers.readerIdentity({ path: "/Users/me/notes/Plan.md" })).toBe("/Users/me/notes/Plan.md");
  expect(readers.readerIdentity({ path: "/Users/me/notes/plan.md" })).not.toBe("/Users/me/notes/Plan.md");
  expect(readers.readerIdentity({ path: "/notes.md", documentId: "doc-1" })).toBe("id:doc-1");
  expect(readers.readerParamsSchema.safeParse({}).success).toBe(false);
  expect(readers.readerParamsSchema.safeParse({ path: "/w/doc.md" }).success).toBe(true);
  expect(readers.readerParamsSchema.safeParse({ path: "/w/doc.md", documentId: "doc-1" }).success).toBe(true);
  expect(readers.fileName("/a/b/Weekly review.markdown")).toBe("Weekly review");
});

test("startReaderPanels registers one parameterized reader panel and opens documents via workspaceLayout", () => {
  const { client, panels, opened, acked } = fakeClient();
  const storage = memoryStorage();
  stop = readers.startReaderPanels(client, component, storage);
  expect(panels).toHaveLength(1);
  expect(panels[0]).toMatchObject({
    id: readers.READER_PANEL,
    title: "Reader",
    icon: "Dna",
    locations: ["workspace"],
    Component: component,
    removed: false,
  });
  expect(panels[0]!.params).toBe(readers.readerParamsSchema);
  expect(panels[0]!.identity?.({ path: "/w/doc.md" })).toBe("/w/doc.md");
  expect(hasOpener()).toBe(false);

  acceptBatch(batch(true, [{ path: "/w/doc.md", name: "Doc title", directory: "/w", repository: null, pinned: false, missing: false, attentionCount: 0, openedAt: 1 }]));
  expect(hasOpener()).toBe(true);

  expect(runOrHold(delivery("a", "/w/doc.md"), () => {})).toBe(true);
  const identity = readers.readerIdentity({ path: "/w/doc.md" });
  expect(panels).toHaveLength(1);
  expect(opened).toEqual([{ workspaceId: "w1", panelId: "reader", params: { path: "/w/doc.md" } }]);
  expect(readers.takeLaunch(identity, "w1")).toBe("http://127.0.0.1:1/s/view-a/");
  expect(readers.takeLaunch(identity, "w1")).toBeUndefined();

  // A second open of the same document reuses the single panel registration.
  runOrHold(delivery("b", "/w/doc.md"), () => {});
  expect(panels).toHaveLength(1);
  expect(opened).toHaveLength(2);
  expect(acked).toEqual([]);

  stop();
  expect(panels[0]!.removed).toBe(true);
  stop = () => {};
});

test("intents without a path, or with the setting off, use the Folio's browser opener", () => {
  const { client, opened } = fakeClient();
  stop = readers.startReaderPanels(client, component, memoryStorage());
  const browser: string[] = [];
  const release = lendOpener(intent => { browser.push(intent.id); }, () => {});
  acceptBatch(batch(true));
  runOrHold(delivery("no-path"), () => {});
  acceptBatch(batch(false));
  runOrHold(delivery("off", "/w/doc.md"), () => {});
  expect(browser).toEqual(["no-path", "off"]);
  expect(opened).toEqual([]);
  release();
});

test("a requested relaunch reaches the mounted panel without moving focus", async () => {
  const { client, opened } = fakeClient();
  stop = readers.startReaderPanels(client, component, memoryStorage());
  acceptBatch(batch(true));
  const identity = readers.readerIdentity({ path: "/w/doc.md" });
  const release = readers.mountReader(identity, "w1", () => { throw new Error("not a heading link"); });
  let requested = 0;
  const launch = readers.relaunch(identity, "w1", async () => { requested++; });
  runOrHold(delivery("fresh", "/w/doc.md"), () => {});
  expect(await launch).toBe("http://127.0.0.1:1/s/view-fresh/");
  expect(requested).toBe(1);
  expect(opened).toEqual([]);

  // A user's open of a mounted reader reveals it and keeps its session.
  runOrHold(delivery("again", "/w/doc.md"), () => {});
  expect(opened).toEqual([{ workspaceId: "w1", panelId: "reader", params: { path: "/w/doc.md" } }]);
  expect(readers.takeLaunch(identity, "w1")).toBeUndefined();

  // A link to a heading reopens it.
  const reopened: string[] = [];
  release();
  const releaseAgain = readers.mountReader(identity, "w1", url => { reopened.push(url); });
  runOrHold(delivery("heading", "/w/doc.md", "http://127.0.0.1:1/s/view-heading/#plan"), () => {});
  expect(reopened).toEqual(["http://127.0.0.1:1/s/view-heading/#plan"]);
  runOrHold(delivery("threads", "/w/doc.md", "http://127.0.0.1:1/s/view-threads/#tether-threads"), () => {});
  expect(reopened.at(-1)).toBe("http://127.0.0.1:1/s/view-threads/#tether-threads");
  expect(opened.at(-1)).toEqual({ workspaceId: "w1", panelId: "reader", params: { path: "/w/doc.md" } });
  releaseAgain();
});

test("a failed relaunch request rejects and leaves later opens revealing", async () => {
  const { client, opened } = fakeClient();
  stop = readers.startReaderPanels(client, component, memoryStorage());
  acceptBatch(batch(true));
  const identity = readers.readerIdentity({ path: "/w/doc.md" });
  await expect(readers.relaunch(identity, "w1", async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  runOrHold(delivery("user", "/w/doc.md"), () => {});
  expect(opened).toEqual([{ workspaceId: "w1", panelId: "reader", params: { path: "/w/doc.md" } }]);
});

test("reader sessions persist by key and are discarded on failure", () => {
  const legacy = { k1: "http://127.0.0.1:1/s/legacy/" };
  const storage = memoryStorage({ "tether.reader-sessions.v2": legacy });
  const { client } = fakeClient();
  stop = readers.startReaderPanels(client, component, storage);
  expect(readers.savedSession("k1")).toBeUndefined(); // Renew the launch to bind its Paseo server.
  expect(storage.read("tether.reader-sessions.v2")).toEqual(legacy);
  readers.saveSession("k1", "http://127.0.0.1:1/s/view/");
  expect(readers.savedSession("k1")).toBe("http://127.0.0.1:1/s/view/");
  readers.saveSession("k1", undefined);
  expect(readers.savedSession("k1")).toBeUndefined();
});

test("same paths on different machines get distinct identities and documentId params", () => {
  const { client, panels, opened } = fakeClient(), storage = memoryStorage();
  stop = readers.startReaderPanels(client, component, storage);
  const ids = [crypto.randomUUID(), crypto.randomUUID()], path = "/notes.md";
  acceptBatch(batch(true, ids.map((documentId, i) => ({ documentId, path, name: `Machine ${i}`, directory: "/", repository: null, pinned: false, missing: false, attentionCount: 0, openedAt: 1 }))));
  for (const documentId of ids) runOrHold({ ...delivery(documentId, path), documentId }, () => {});
  expect(panels).toHaveLength(1);
  expect(opened).toEqual([
    { workspaceId: "w1", panelId: "reader", params: { path, documentId: ids[0] } },
    { workspaceId: "w1", panelId: "reader", params: { path, documentId: ids[1] } },
  ]);
  const identity = panels[0]!.identity!;
  expect(identity(opened[0]!.params!)).toBe(`id:${ids[0]}`);
  expect(identity(opened[1]!.params!)).toBe(`id:${ids[1]}`);
  expect(identity(opened[0]!.params!)).not.toBe(identity(opened[1]!.params!));
});

test("an unavailable workspace does not throw or leak a pending launch", () => {
  const { client, opened } = fakeClient();
  const baseLayout = client.workspaceLayout;
  client.workspaceLayout = (workspaceId: string) => ({
    open: (target: { panelId: string; params?: ReaderParams }) => {
      if (workspaceId === "w-missing") {
        const error = new Error("The workspace is not available on this client.");
        error.name = "PluginWorkspaceUnavailableError";
        throw error;
      }
      return baseLayout(workspaceId).open(target);
    },
  });
  stop = readers.startReaderPanels(client, component, memoryStorage());
  acceptBatch(batch(true));

  const missingIntent: Delivery = { ...delivery("missing", "/w/missing.md"), workspaceId: "w-missing" };
  expect(() => runOrHold(missingIntent, () => {})).not.toThrow();
  expect(readers.takeLaunch(readers.readerIdentity({ path: "/w/missing.md" }), "w-missing")).toBeUndefined();

  // Subsequent intents in the same batch still open normally.
  expect(runOrHold(delivery("ok", "/w/ok.md"), () => {})).toBe(true);
  expect(opened).toEqual([{ workspaceId: "w1", panelId: "reader", params: { path: "/w/ok.md" } }]);
  expect(readers.takeLaunch(readers.readerIdentity({ path: "/w/ok.md" }), "w1")).toBe("http://127.0.0.1:1/s/view-ok/");
});
