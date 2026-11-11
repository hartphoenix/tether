import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon, startDaemon, type TetherDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlLaunch, controlRecentsLaunch, controlRequest } from "../src/server/lifecycle";
import { ViewStore } from "../src/server/view-store";
import { startSharedProfile } from "../src/server/shared-profile";

const directories: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function fixture() {
  const directory = await realpath(await mkdtemp("/tmp/tether-plain-views-")); directories.push(directory);
  const path = join(directory, "doc.md"), other = join(directory, "other.md");
  await writeFile(path, "# Original\n"); await writeFile(other, "# Other\n");
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const options = { config, accountCheck: { status: "checked" as const }, connectionOwnerReader: { owner: () => process.getuid!() }, keepAlive: true, web: () => new Response("reader") };
  const start = async () => { const daemon = await startDaemon(options); daemons.push(daemon); return daemon; };
  return { path, other, config, options, start };
}

test("cookie-free reader and Folio URLs survive restart, preserving scoped state and presentation", async () => {
  const f = await fixture(); let daemon = await f.start();
  const launch = await controlLaunch(f.config, f.path, { host: "paseo", workspaceId: "workspace" });
  expect(launch.expiresAt).toBe(Number.MAX_SAFE_INTEGER);
  expect(new URL(launch.url).pathname).toMatch(/^\/s\/[^/]+\/$/);
  expect(new URL(launch.url).search).toBe("");
  const id = new URL(launch.url).pathname.split("/")[2]!;
  const store = new ViewStore(daemon.service.store.db);
  expect(store.get(id)?.verifier).toBe("");
  const decorated = new URL(launch.url);
  decorated.searchParams.set("surface", "panel"); decorated.searchParams.set("themeClient", "12345678-1234-1234-1234-123456789abc");
  const presentation = await fetch(decorated, { redirect: "manual" });
  expect(presentation.status).toBe(302);
  expect(presentation.headers.get("set-cookie")).toContain("tether_paseo_theme=");
  expect(presentation.headers.get("set-cookie")).not.toContain("tether_session");
  store.saveDraft(id, { body: "unsaved", baseRevision: "base", scroll: 42, updatedAt: Date.now() });
  store.savePosition(id, 42, 150);
  const folio = await controlRecentsLaunch(f.config);
  expect(folio.expiresAt).toBe(Number.MAX_SAFE_INTEGER);
  expect(new URL(folio.url).pathname).toMatch(/^\/r\/[^/]+\/$/);
  await daemon.stop(); daemon = await f.start();
  const response = await fetch(new URL("api/bootstrap", launch.url));
  expect(response.status).toBe(200); expect(response.headers.get("set-cookie")).toBeNull();
  expect(await response.json()).toMatchObject({ draft: { body: "unsaved" }, scroll: 42, zoom: 150, document: { path: f.path, body: "# Original\n" } });
  expect(new ViewStore(daemon.service.store.db).get(id)?.target).toMatchObject({ host: "paseo", workspaceId: "workspace", surface: "panel" });
  expect((await fetch(new URL("api/snapshot", folio.url))).status).toBe(200);
  const scoped = await fetch(new URL(`api/file?path=${encodeURIComponent(f.other)}`, launch.url));
  expect(await scoped.json()).toMatchObject({ path: f.path, body: "# Original\n" });
  await expect(controlLaunch(f.config, f.other, undefined, id)).rejects.toThrow("saved view must belong");
  expect((await fetch(new URL("api/bootstrap", launch.url), { headers: { cookie: "tether_session=obsolete" } })).status).toBe(200);
  await controlRequest(f.config, "/control/session/revoke", { id });
  expect((await fetch(new URL("api/bootstrap", launch.url))).status).toBe(401);
});

test("a checked local listener on a shared profile needs no cookie while its gateway refuses remote readers", async () => {
  const f = await fixture();
  const daemon = createDaemon({ ...f.options, persistentViews: true }); daemons.push(daemon); await daemon.ready;
  daemon.shared = await startSharedProfile(daemon, { origin: "https://reader-test.example", port: 0, owner: "Test owner", active: true });
  const launch = await controlLaunch(f.config, f.path);
  expect(new URL(launch.url).pathname).toMatch(/^\/s\/[^/]+\/$/);
  expect((await fetch(new URL("api/bootstrap", launch.url))).status).toBe(200);
  const documentId = daemon.sessions.get(new URL(launch.url).pathname.split("/")[2]!)!.grant.documentId;
  const { localPort } = await daemon.shared.localControl("status", {}) as { localPort: number };
  const remote = await fetch(`http://127.0.0.1:${localPort}/reader/d/${documentId}/api/bootstrap`, { headers: { host: "reader-test.example" }, redirect: "manual" });
  expect(remote.status).toBe(401);
});

test("legacy ticket URLs still exchange once and log the deprecation without credential values", async () => {
  const f = await fixture(), daemon = await f.start();
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const ticket = daemon.mintTicket(await daemon.service.open(f.path));
    const response = await fetch(ticket.url, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(log).toHaveBeenCalledWith("/launch?ticket= is deprecated and will be removed in the next release; open the /s/VIEW_ID/ URL that tether open returns.");
    expect((await fetch(new URL("api/bootstrap", new URL(response.headers.get("location")!, daemon.origin)))).status).toBe(200);
    expect((await fetch(ticket.url, { redirect: "manual" })).status).toBe(401);
    const destination = new URL("api/bootstrap", new URL(response.headers.get("location")!, daemon.origin));
    await daemon.stop(); await f.start();
    expect((await fetch(destination)).status).toBe(200);
  } finally { log.mockRestore(); }
});

test("resuming a plain handle fences an older restoration without using a rotating cookie", async () => {
  const f = await fixture(); let daemon = await f.start();
  const launch = await controlLaunch(f.config, f.path, { host: "paseo", workspaceId: "old" });
  const id = new URL(launch.url).pathname.split("/")[2]!;
  await daemon.stop(); daemon = await f.start();
  const open = daemon.service.open.bind(daemon.service);
  let release!: () => void, entered!: () => void, first = true;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  daemon.service.open = async (...args) => {
    if (first) { first = false; entered(); await gate; }
    return open(...args);
  };
  const pending = fetch(new URL("api/bootstrap", launch.url));
  await started;
  try {
    const resumed = await controlLaunch(f.config, f.path, { host: "paseo", workspaceId: "new" }, id);
    expect(resumed.url).toBe(launch.url);
  } finally { release(); }
  expect((await pending).status).toBe(401);
  expect((await fetch(new URL("api/bootstrap", launch.url))).status).toBe(200);
  expect(daemon.sessions.get(id)?.target?.workspaceId).toBe("new");
});

test("resumed views retain their draft when placement is unused or fails", async () => {
  const { runCli } = await import("../src/cli/main");
  const f = await fixture(), daemon = await f.start();
  const launch = await controlLaunch(f.config, f.path);
  const id = new URL(launch.url).pathname.split("/")[2]!;
  const store = new ViewStore(daemon.service.store.db);
  const draft = { body: "unsaved", baseRevision: "conflict-base", scroll: 14, updatedAt: Date.now() };
  store.saveDraft(id, draft);
  const resumed = await controlRequest<{ revocable: boolean }>(f.config, "/control/launch", { path: f.path, resumeId: id });
  expect(resumed.revocable).toBe(true);
  expect(await controlRequest<{ cancelled: boolean }>(f.config, "/control/cancel", { ticket: id })).toEqual({ cancelled: false });
  for (const fails of [false, true]) {
    const result = await runCli(["open", f.path, "--resume", id], { config: f.config, host: {
      id: "paseo", detect: async () => true,
      capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: false }),
      openExternal: async () => {},
      openView: async () => { if (fails) throw new Error("placement failed"); return { launchConsumed: false }; },
    } });
    expect(result.exitCode).toBe(fails ? 1 : 0);
    const response = await fetch(new URL("api/bootstrap", launch.url));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ draft });
    expect(store.draft(id)).toEqual(draft);
  }
});

test("unchecked listeners keep their ticket exchange without a deprecation warning", async () => {
  const f = await fixture();
  const daemon = await startDaemon({ ...f.options, accountCheck: { status: "not_applicable" } }); daemons.push(daemon);
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const launch = await controlLaunch(f.config, f.path);
    expect(new URL(launch.url).pathname).toBe("/launch");
    expect((await fetch(launch.url, { redirect: "manual" })).status).toBe(302);
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

test("failed in-reader placement cancels only the newly minted checked view", async () => {
  const f = await fixture();
  await writeFile(f.path, "# Original\n\n[Other](other.md)\n");
  let attempted = "";
  const daemon = await startDaemon({ ...f.options, hostAdapter: {
    id: "browser", detect: async () => true,
    capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: false }),
    openExternal: async () => {},
    openView: async request => { attempted = request.url; throw new Error("placement failed"); },
  } }); daemons.push(daemon);
  const source = await controlLaunch(f.config, f.path);
  const response = await fetch(new URL("api/open", source.url), { method: "POST", headers: { origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ target: "other.md", format: "markdown" }) });
  expect(response.ok).toBe(false);
  expect(new URL(attempted).pathname).toMatch(/^\/s\/[^/]+\/$/);
  expect((await fetch(new URL("api/bootstrap", attempted))).status).toBe(401);
  expect((await fetch(new URL("api/bootstrap", source.url))).status).toBe(200);
});

test("a Folio presentation URL cannot change a document view's target", async () => {
  const f = await fixture(), daemon = await f.start();
  const launch = await controlLaunch(f.config, f.path, { host: "paseo", workspaceId: "original" });
  const id = new URL(launch.url).pathname.split("/")[2]!;
  const store = new ViewStore(daemon.service.store.db), before = store.get(id);
  await fetch(`${daemon.origin}/r/${id}/?surface=panel`, { redirect: "manual" });
  expect(store.get(id)).toEqual(before);
});
