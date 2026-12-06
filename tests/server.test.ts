import { ViewStore } from "../src/server/view-store";
import { mountFolioPage } from "./folio-client";
import { readerSocket } from "./reader-launch";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { PrivateStore } from "../src/storage/private-store";
import { RecentsRegistry } from "../src/recents/registry";
import { bodyRevision } from "../src/core/annotation-ledger";
import { DocumentService } from "../src/documents/document-service";
import { ensureControlToken, resolveConfig } from "../src/server/config";
import { createDaemon as createDaemonWithAccountCheck, type TetherDaemon } from "../src/server/server";
import { UpdateService } from "../src/server/updates";
import { seedReleaseNotes } from "../src/onboarding";
import { version as packageVersion } from "../package.json";
import { controlRecentsAdd, controlRecentsLaunch } from "../src/server/lifecycle";
import type { RecentsSnapshot } from "../src/recents/service";
import type { HostAdapter, OpenLocalFileRequest, OpenViewRequest } from "../src/hosts/host-adapter";
import { macAccountCheck } from "./mac-account";

// Legacy ticket/cookie coverage exercises the unchecked listener on every platform.
const createDaemon = (options: Parameters<typeof createDaemonWithAccountCheck>[0]) => createDaemonWithAccountCheck({ accountCheck: { status: "not_applicable" }, ...options });

const directories: string[] = [];
const daemons: TetherDaemon[] = [];
const stores: PrivateStore[] = [];
function testRegistry(file: { config: ReturnType<typeof resolveConfig> }) { const store = new PrivateStore(join(file.config.configDir, "tether.sqlite")); stores.push(store); return new RecentsRegistry({ path: file.config.recentsPath, database: store.db }); }

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture(source = "Original body\n") {
  const directory = await mkdtemp(join("/tmp", "tether-server-"));
  directories.push(directory);
  const path = join(directory, "document.md");
  const other = join(directory, "other.md");
  await writeFile(path, source);
  await writeFile(other, "Other body\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  return { directory, path: await realpath(path), other: await realpath(other), config };
}

/** Reader views the daemon holds; each is one row, looked up by ID on every request. */
const documentViews = (daemon: TetherDaemon) => (daemon.service.store.db.query("SELECT COUNT(*) AS n FROM reader_views WHERE kind='document'").get() as { n: number }).n;

async function exchange(daemon: TetherDaemon, path: string) {
  const grant = await daemon.service.open(path);
  const launch = (await daemon.launchView(grant.documentId));
  const response = await fetch(launch.url, { redirect: "manual" });
  const location = response.headers.get("location")!;
  const setCookie = response.headers.get("set-cookie")!;
  return { grant, launch, response, location, cookie: setCookie.split(";", 1)[0], setCookie };
}

function sessionFetch(daemon: TetherDaemon, location: string, cookie: string, pathname: string, init: RequestInit = {}) {
  return fetch(new URL(pathname.replace(/^\//, ""), `${daemon.origin}${location}`).href, {
    ...init,
    headers: { cookie, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
  });
}

function recentsUrl(daemon: TetherDaemon, location: string, pathname = ""): string {
  return new URL(pathname, `${daemon.origin}${location}`).href;
}

test("every local HTML shell and link error carries the reader policy", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config });
  daemons.push(daemon); await daemon.ready;
  const session = await exchange(daemon, file.path);
  const folio = await exchangeRecents(daemon, file.config);
  const pages = [
    await sessionFetch(daemon, session.location, session.cookie, ""),
    await sessionFetch(daemon, session.location, session.cookie, "folio/"),
    await sessionFetch(daemon, session.location, session.cookie, "folio/settings"),
    await fetch(recentsUrl(daemon, folio.location), { headers: { cookie: folio.cookie } }),
    await sessionFetch(daemon, session.location, session.cookie, "api/link?target=missing.md&format=markdown"),
  ];
  expect(pages.at(-1)!.status).toBe(404);
  for (const response of pages) {
    expect(response.headers.get("content-type")).toContain("text/html");
    const policy = response.headers.get("content-security-policy")!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("https://fonts.googleapis.com");
    expect(policy).toContain("https://fonts.gstatic.com");
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
    await response.text();
  }
});

test("Folio help seeds a welcome document only through an authorized same-origin action", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, opener: async () => {} });
  daemons.push(daemon);
  const session = await exchangeRecents(daemon, file.config);
  const url = recentsUrl(daemon, session.location, "api/welcome");
  expect((await fetch(url, { method: "POST", headers: { cookie: session.cookie, origin: "http://unrelated.invalid" } })).status).toBe(403);
  const options = { method: "POST", headers: { cookie: session.cookie, origin: daemon.origin } };
  const response = await fetch(url, options);
  expect(response.status).toBe(200);
  const result = await response.json() as { path: string };
  await writeFile(result.path, "My practice notes\n");
  expect((await fetch(url, options)).status).toBe(200);
  expect(await readFile(result.path, "utf8")).toBe("My practice notes\n");
});

test("non-macOS local control surfaces require the token", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, accountCheck: { status: "not_applicable" } });
  daemons.push(daemon); await daemon.ready;
  const token = await ensureControlToken(file.config);
  for (const [route, body] of [
    ["/control/status", undefined],
    ["/control/review", { doc: file.path }],
    ["/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
  ] as const) {
    for (const authorization of [undefined, "Bearer obsolete", `Bearer ${token}`]) {
      const response = await fetch(`${daemon.origin}${route}`, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(response.status).toBe(authorization === `Bearer ${token}` ? 200 : 403);
    }
  }
});

test("local control and MCP ignore Authorization and do not need the token file", async () => {
  const file = await fixture();
  const daemon = createDaemon({ ...macAccountCheck, config: file.config });
  daemons.push(daemon);
  await daemon.ready;
  expect(await Bun.file(file.config.controlPath).exists()).toBe(false);
  for (const authorization of [undefined, "Bearer obsolete", "Basic ignored"]) {
    const headers: Record<string, string> = { "content-type": "application/json", ...(authorization ? { authorization } : {}) };
    const status = await fetch(`${daemon.origin}/control/status`, { headers });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ instanceId: daemon.instanceId });
    const read = await fetch(`${daemon.origin}/control/review`, { method: "POST", headers, body: JSON.stringify({ doc: file.path }) });
    expect(read.status).toBe(200);
    const mcp = await fetch(`${daemon.origin}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(mcp.status).toBe(200);
    expect(await mcp.json()).toMatchObject({ result: { tools: expect.any(Array) } });
  }
});

test("control requests refuse a foreign Origin and accept none", async () => {
  const file = await fixture("Target passage\n");
  const daemon = createDaemon({ config: file.config, opener: async () => {} });
  daemons.push(daemon);
  await daemon.ready;
  const token = await ensureControlToken(file.config);
  const control = (pathname: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => fetch(`${daemon.origin}${pathname}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const note = await (await control("/control/note", { doc: file.path, name: "human", body: "A note", quote: "Target" })).json() as { thread: string };
  const ledger = async () => JSON.stringify((await daemon.service.read((await daemon.service.open(file.path)).documentId)).annotations);
  const reply = { doc: file.path, thread: note.thread, body: "An answer" };
  const refused = await control("/control/reply", reply, { origin: "http://unrelated.invalid" });
  expect(refused.status).toBe(403);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("origin_mismatch");
  expect(await ledger()).not.toContain("An answer");
  expect((await control("/control/reply", reply)).status).toBe(200);
  expect(await ledger()).toContain("An answer");
  expect((await fetch(`${daemon.origin}/health`, { headers: { origin: "http://unrelated.invalid" } })).status).toBe(200);
});

test("no response grants a foreign origin cross-origin access", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, web: () => new Response("reader"), opener: async () => {} });
  daemons.push(daemon);
  await daemon.ready;
  const session = await exchange(daemon, file.path);
  const origin = "http://unrelated.invalid";
  const preflight = { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } };
  const responses = [
    session.response,
    await fetch(`${daemon.origin}/health`, { headers: { origin } }),
    await fetch(`${daemon.origin}/control/reply`, preflight),
    await fetch(`${daemon.origin}/mcp`, preflight),
    await fetch(`${daemon.origin}/control/reply`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" }),
    await sessionFetch(daemon, session.location, session.cookie, "", { headers: { origin } }),
    await sessionFetch(daemon, session.location, session.cookie, "api/bootstrap", { headers: { origin } }),
    await sessionFetch(daemon, session.location, session.cookie, "api/draft", { method: "POST", headers: { origin }, body: "{}" }),
    await fetch(`${daemon.origin}/missing`, { headers: { origin } }),
  ];
  for (const response of responses) expect(response.headers.get("access-control-allow-origin")).toBeNull();
});

async function exchangeRecents(daemon: TetherDaemon, config: ReturnType<typeof resolveConfig>) {
  await daemon.ready;
  const launch = await controlRecentsLaunch(config);
  const response = await fetch(launch.url, { redirect: "manual" });
  const location = response.headers.get("location")!;
  return { location, cookie: response.headers.get("set-cookie")!.split(";", 1)[0] };
}

test("Folio updates require a scoped cookie and same-origin installation or dismissal", async () => {
  const file = await fixture();
  const actions: string[] = [];
  const daemon = createDaemon({ config: file.config, updates: {
    status: async () => ({ managed: true, checkFailed: false, prolongedFailure: false, unavailableReason: null, checkError: null, version: "0.1.0", available: { version: "0.2.0", tag: "v0.2.0", notes: "https://github.com/hartphoenix/tether/releases/tag/v0.2.0" }, installing: false, failed: false }),
    install: async tag => { actions.push(`install:${tag}`); }, dismiss: async tag => { actions.push(`dismiss:${tag}`); },
  } });
  daemons.push(daemon); await daemon.ready;
  const session = await exchangeRecents(daemon, file.config);
  const url = recentsUrl(daemon, session.location, "api/updates");
  expect((await fetch(`${url}/dismiss`, { method: "POST", body: '{"tag":"v0.2.0"}', headers: { origin: daemon.origin } })).status).toBe(401);
  for (const action of ["install", "dismiss"]) {
    const options = { method: "POST", body: '{"tag":"v0.2.0"}', headers: { cookie: session.cookie, origin: "https://unrelated.invalid" } };
    expect((await fetch(`${url}/${action}`, options)).status).toBe(403);
    expect((await fetch(`${url}/${action}`, { ...options, headers: { ...options.headers, origin: daemon.origin } })).status).toBe(200);
  }
  expect(actions).toEqual(["install:v0.2.0", "dismiss:v0.2.0"]);
});

test("shutdown drains in-flight requests before closing the document store", async () => {
  const file = await fixture();
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const daemon = createDaemon({ config: file.config, web: async request => {
    entered(); await blocked;
    const view = new ViewStore(daemon.service.store.db).get(new URL(request.url).pathname.split("/")[2]!)!;
    return Response.json(await daemon.service.read(view.documentId!));
  } });
  daemons.push(daemon); await daemon.ready;
  const session = await exchange(daemon, file.path);
  const response = sessionFetch(daemon, session.location, session.cookie, "drain-test");
  await started;
  let closed = false;
  const closing = daemon.stop().then(() => { closed = true; });
  await Bun.sleep(10);
  expect(closed).toBe(false);
  release();
  expect((await response).status).toBe(200);
  await closing;
  expect(closed).toBe(true);
});

describe("browser launch authorization", () => {
  test("serves and authorizes every Recents context-menu action", async () => {
    const file = await fixture();
    const revealed: string[] = [];
    const opened: string[] = [];
    const trashed: string[] = [];
    const synchronized: string[][] = [];
    const host: HostAdapter = {
      id: "browser",
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
      openView: async () => {},
      openExternal: async (path) => { opened.push(path); },
      revealFile: async (path) => { revealed.push(path); },
      recentsChanged: async (entries) => { synchronized.push(entries.map((entry) => entry.path)); },
    };
    const registry = testRegistry(file);
    await registry.add(file.path);
    await registry.add(file.other);
    const daemon = createDaemon({
      config: file.config,
      hostAdapter: host,
      trashFile: async (path) => { trashed.push(path); },
      startupGraceMs: 600_000,
      web: () => new Response("web"),
    });
    daemons.push(daemon);
    await daemon.ready;
    const launch = await controlRecentsLaunch(file.config, { host: "browser" });
    const exchanged = await fetch(launch.url, { redirect: "manual" });
    const location = exchanged.headers.get("location")!;
    const cookie = exchanged.headers.get("set-cookie")!.split(";", 1)[0];
    const action = (path: string, value: string) => fetch(recentsUrl(daemon, location, "api/action"), {
      method: "POST",
      headers: { cookie, origin: daemon.origin, "content-type": "application/json" },
      body: JSON.stringify({ path, action: value, confirmed: true }),
    });

    const page = await (await fetch(recentsUrl(daemon, location), { headers: { cookie } })).text();
    expect(page.includes("<title>Tether Folio</title>")).toBe(true);
    expect(page).toContain('rel="icon" type="image/png" href="/favicon.png"');
    const icon = await fetch(`${daemon.origin}/favicon.png`);
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await icon.arrayBuffer())).toEqual(Buffer.from(await Bun.file("src/web/favicon.png").arrayBuffer()));
    const dom = new JSDOM(page, { runScripts: "outside-only", pretendToBeVisual: true, url: recentsUrl(daemon, location) });
    Object.assign(dom.window, { fetch: (input: string) => fetch(new URL(input, dom.window.location.href), { headers: { cookie } }) });
    mountFolioPage(dom);
    for (let n = 0; n < 50 && !dom.window.document.querySelector('.folio-scroll'); n++) await Bun.sleep(10);
    const rendered = dom.window.document.body.innerHTML;
    expect(rendered).toContain("Reveal in Finder");
    expect(rendered.includes("Open in Default App")).toBe(true);
    expect(rendered).toMatch(/data-action="archive"><svg[^]*?<span class="menu-label">Archive<\/span><\/button>/);
    expect(rendered).toContain("Move to Trash");
    dom.window.close();
    expect((await action(file.other, "reveal")).status).toBe(200);
    expect((await action(file.other, "default")).status).toBe(200);
    expect((await action(file.other, "remove")).status).toBe(200);
    expect((await action(file.path, "trash")).status).toBe(200);
    expect(revealed).toEqual([file.other]);
    expect(opened).toEqual([file.other]);
    expect(trashed).toEqual([file.path]);
    expect(await registry.paths()).toEqual([]);
    expect(synchronized.at(-1)).toEqual([]);
  });

  test("serves Folio Active/Archive and retention controls", async () => {
    const file = await fixture();
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(daemon); await daemon.ready;
    const session = await exchangeRecents(daemon, file.config);
    const page = await (await fetch(recentsUrl(daemon, session.location), { headers: { cookie: session.cookie } })).text();
    const dom = new JSDOM(page, { runScripts: "outside-only", pretendToBeVisual: true, url: recentsUrl(daemon, session.location) });
    Object.assign(dom.window, { fetch: (input: string) => fetch(new URL(input, dom.window.location.href), { headers: { cookie: session.cookie } }) });
    mountFolioPage(dom);
    for (let n = 0; n < 50 && !dom.window.document.querySelector('.folio-scroll'); n++) await Bun.sleep(10);
    expect(dom.window.document.title).toBe("Tether Folio");
    expect(dom.window.document.querySelector('[data-view="archive"]')).not.toBeNull();
    expect(dom.window.document.querySelector('#retention-mode')).not.toBeNull();
    expect(dom.window.document.querySelector('#package-input')).not.toBeNull();
    dom.window.close();
  });

  test("adds native-picker results through the scoped Recents session", async () => {
    const file = await fixture();
    const synchronized: string[][] = [];
    let pickerCalls = 0;
    const host: HostAdapter = {
      id: "browser",
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
      openView: async () => {},
      openExternal: async () => {},
      recentsChanged: async (entries) => { synchronized.push(entries.map((entry) => entry.path)); },
    };
    const registry = testRegistry(file);
    const daemon = createDaemon({
      config: file.config,
      hostAdapter: host,
      recents: registry,
      pickFiles: async () => pickerCalls++ === 0 ? [file.path, file.other] : [],
      startupGraceMs: 600_000,
      web: () => new Response("web"),
    });
    daemons.push(daemon);
    await daemon.ready;
    const launch = await controlRecentsLaunch(file.config, { host: "browser" });
    const exchanged = await fetch(launch.url, { redirect: "manual" });
    const location = exchanged.headers.get("location")!;
    const cookie = exchanged.headers.get("set-cookie")!.split(";", 1)[0];
    const pick = () => fetch(recentsUrl(daemon, location, "api/pick"), {
      method: "POST",
      headers: { cookie, origin: daemon.origin, "content-type": "application/json" },
      body: "{}",
    });

    const added = await pick();
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({ cancelled: false, added: 2 });
    expect(await registry.paths()).toEqual([file.path, file.other]);
    expect(synchronized).toEqual([[file.path, file.other]]);
    expect(await (await pick()).json()).toEqual({ cancelled: true, added: 0 });
    expect(synchronized).toHaveLength(1);
  });

  test("rejects concurrent native picker requests", async () => {
    const file = await fixture();
    let releasePicker!: (paths: string[]) => void;
    const picker = new Promise<string[]>((resolve) => { releasePicker = resolve; });
    const daemon = createDaemon({ config: file.config, pickFiles: () => picker, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const launch = await controlRecentsLaunch(file.config);
    const exchanged = await fetch(launch.url, { redirect: "manual" });
    const location = exchanged.headers.get("location")!;
    const cookie = exchanged.headers.get("set-cookie")!.split(";", 1)[0];
    const request = () => fetch(recentsUrl(daemon, location, "api/pick"), {
      method: "POST",
      headers: { cookie, origin: daemon.origin, "content-type": "application/json" },
      body: "{}",
    });

    const first = request();
    await Bun.sleep(0);
    const second = await request();
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "picker_busy" } });
    releasePicker([]);
    expect((await first).status).toBe(200);
  });

  test("awaits host recents synchronization and surfaces its failures", async () => {
    const file = await fixture();
    const host: HostAdapter = {
      id: "browser",
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
      openView: async () => {},
      openExternal: async () => {},
      recentsChanged: async () => { throw new Error("Host update failed"); },
    };
    const daemon = createDaemon({ config: file.config, hostAdapter: host, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const grant = await daemon.service.open(file.path);
    const launch = (await daemon.launchView(grant.documentId, { host: "browser" }));

    const response = await fetch(launch.url, { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(documentViews(daemon)).toBe(1);
  });

  test("scopes the Recents page and opens only registered files in a new view", async () => {
    const file = await fixture();
    const opened: string[] = [];
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, opener: async (url) => { opened.push(url); }, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    await testRegistry(file).add(file.other);
    const launch = await controlRecentsLaunch(file.config);
    const exchange = await fetch(launch.url, { redirect: "manual" });
    const location = exchange.headers.get("location")!;
    const cookie = exchange.headers.get("set-cookie")!.split(";", 1)[0];
    expect(location).toStartWith("/r/");
    expect(new URL(location, daemon.origin).searchParams.get("instance")).toBe(daemon.instanceId);
    expect((await fetch(recentsUrl(daemon, location, "api/files"), { headers: { cookie: "tether_recents=wrong" } })).status).toBe(401);
    const files = await (await fetch(recentsUrl(daemon, location, "api/files"), { headers: { cookie } })).json() as Array<{ path: string }>;
    expect(files.map((entry) => entry.path)).toEqual([file.other]);
    const openedRecent = await fetch(recentsUrl(daemon, location, "api/open"), {
      method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ path: file.other }),
    });
    expect(openedRecent.status).toBe(200);
    expect(opened).toHaveLength(1);
    expect((await fetch(opened[0], { redirect: "manual" })).status).toBe(302);
    const denied = await fetch(recentsUrl(daemon, location, "api/open"), {
      method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ path: file.path }),
    });
    expect(denied.status).toBe(403);
  });

  test("asks cmux to resolve the focused workspace for Recents document opens", async () => {
    const file = await fixture();
    const requests: OpenViewRequest[] = [];
    const nativeFiles: OpenLocalFileRequest[] = [];
    const host = {
      id: "cmux" as const,
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
      openView: async (request: OpenViewRequest) => { requests.push(request); },
      openExternal: async () => {},
      openLocalFile: async (request: OpenLocalFileRequest) => { nativeFiles.push(request); },
    };
    const daemon = createDaemon({ config: file.config, hostAdapter: host, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    await testRegistry(file).add(file.other);
    const target = { host: "cmux", version: "0.64.22", build: "102", commit: "ddd4a01bc", windowId: "window", workspaceId: "workspace", surfaceId: "surface" };
    const launch = await controlRecentsLaunch(file.config, target);
    const exchange = await fetch(launch.url, { redirect: "manual" });
    const location = exchange.headers.get("location")!;
    const cookie = exchange.headers.get("set-cookie")!.split(";", 1)[0];
    const opened = await fetch(recentsUrl(daemon, location, "api/open"), {
      method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ path: file.other }),
    });
    expect(opened.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: "document", focus: true, targetPolicy: "focused-workspace", target });
    const reader = await fetch(requests[0]!.url, { redirect: "manual" });
    const readerLocation = reader.headers.get("location")!;
    const readerCookie = reader.headers.get("set-cookie")!.split(";", 1)[0];
    const link = (target: string) => sessionFetch(daemon, readerLocation, readerCookie, "api/open", {
      method: "POST", headers: { origin: daemon.origin }, body: JSON.stringify({ target, format: "markdown" }),
    });
    const linkedPath = join(file.directory, "newly linked.md");
    await writeFile(linkedPath, "Not previously in Folio");
    expect((await link("newly%20linked.md")).status).toBe(200);
    expect(requests[1]).toMatchObject({ kind: "document", targetPolicy: "source-pane", sourceUrl: `${daemon.origin}${readerLocation}` });
    const linkedReader = await fetch(requests[1]!.url, { redirect: "manual" });
    expect(linkedReader.status).toBe(302);
    expect(await testRegistry(file).paths()).toContain(await realpath(linkedPath));
    const transcript = join(file.directory, "transcript.txt");
    await writeFile(transcript, "Text");
    expect((await link("transcript.txt")).status).toBe(200);
    expect(nativeFiles).toEqual([{ path: await realpath(transcript), sourceUrl: `${daemon.origin}${readerLocation}`, target }]);
    expect(requests).toHaveLength(2);
    expect((await sessionFetch(daemon, readerLocation, readerCookie, "api/file")).status).toBe(200);

  });

  test("authenticates revisioned Recents snapshots", async () => {
    const file = await fixture();
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const session = await exchangeRecents(daemon, file.config);

    expect((await fetch(recentsUrl(daemon, session.location, "api/snapshot"), { headers: { cookie: "tether_recents=wrong" } })).status).toBe(401);
    // The Folio's events are a socket; asked plainly, the route says only that.
    expect((await fetch(recentsUrl(daemon, session.location, "api/events"), { headers: { cookie: session.cookie } })).status).toBe(426);
    const snapshot = await (await fetch(recentsUrl(daemon, session.location, "api/snapshot"), { headers: { cookie: session.cookie } })).json() as RecentsSnapshot;
    expect(snapshot).toMatchObject({ sequence: expect.any(Number), files: [], retention: { mode: "forever" } });
    // The Folio offers Reveal in Finder only where the browser host can reveal: macOS.
    expect((snapshot as RecentsSnapshot & { options: { revealFiles: boolean } }).options.revealFiles).toBe(process.platform === "darwin");
  });

  test("publishes a control add before reporting host synchronization failure", async () => {
    const file = await fixture();
    const host: HostAdapter = {
      id: "browser",
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
      openView: async () => {},
      openExternal: async () => {},
      recentsChanged: async () => { throw new Error("Host update failed"); },
    };
    const daemon = createDaemon({ config: file.config, hostAdapter: host, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const session = await exchangeRecents(daemon, file.config);
    expect(await controlRecentsAdd(file.config, file.path, { host: "browser" })).toMatchObject({ hostSynchronized: false });
    const response = await fetch(recentsUrl(daemon, session.location, "api/snapshot"), { headers: { cookie: session.cookie } });
    expect(response.status).toBe(200);
    const snapshot = await response.json() as RecentsSnapshot;
    expect(snapshot.files.map((entry) => entry.path)).toEqual([file.path]);
  });

  test("uses expiring single-use tickets and distinct path-scoped cookie sessions", async () => {
    const file = await fixture();
    let now = 1_700_000_000_000;
    const daemon = createDaemon({ config: file.config, now: () => now, ticketMs: 10, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;

    const expiredGrant = await daemon.service.open(file.path);
    const expired = (await daemon.launchView(expiredGrant.documentId));
    now += 11;
    const expiredResponse = await fetch(expired.url, { redirect: "manual" });
    expect(expiredResponse.status).toBe(401);
    expect((await expiredResponse.json() as { error: { code: string } }).error.code).toBe("ticket_expired");
    // Refused once, and dropped: nothing sweeps tickets on a timer.
    expect((await (await fetch(expired.url, { redirect: "manual" })).json() as { error: { code: string } }).error.code).toBe("ticket_invalid");

    const first = await exchange(daemon, file.path);
    expect(first.response.status).toBe(302);
    expect(first.location).not.toContain("ticket");
    expect(first.setCookie).toContain(`Path=${first.location}`);
    expect(first.setCookie).toContain("HttpOnly");
    expect(first.setCookie).toContain("SameSite=Strict");
    expect((await fetch(first.launch.url, { redirect: "manual" })).status).toBe(401);

    const second = await exchange(daemon, file.path);
    expect(second.location).not.toBe(first.location);
    expect(second.cookie).not.toBe(first.cookie);
    expect((await sessionFetch(daemon, first.location, "tether_session=wrong", "api/bootstrap")).status).toBe(401);
    const bootstrap = await sessionFetch(daemon, first.location, first.cookie, "api/bootstrap");
    expect(bootstrap.status).toBe(200);
    expect((await bootstrap.json() as { document: { path: string; body: string } }).document).toMatchObject({ path: file.path, body: "Original body\n" });
  });

  test("never treats Recents or a browser path value as authority", async () => {
    const file = await fixture();
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    await testRegistry(file).add(file.other);
    const session = await exchange(daemon, file.path);

    const response = await sessionFetch(daemon, session.location, session.cookie, `api/file?path=${encodeURIComponent(file.other)}`);
    expect(response.status).toBe(200);
    expect((await response.json() as { path: string; body: string })).toMatchObject({ path: file.path, body: "Original body\n" });

    const attempted = await sessionFetch(daemon, session.location, session.cookie, "api/file", {
      method: "PUT",
      headers: { origin: daemon.origin },
      body: JSON.stringify({ path: file.other, content: "Changed granted file\n", expectedBodyRevision: bodyRevision("Original body\n"), expectedLocationVersion: 1 }),
    });
    expect(attempted.status).toBe(200);
    expect(await readFile(file.path, "utf8")).toBe("Changed granted file\n");
    expect(await readFile(file.other, "utf8")).toBe("Other body\n");
  });

  test("an agent's changes leave out what a reader save only respelled", async () => {
    const source = "* one\n* two\n\nKeep this.\n", file = await fixture(source);
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const token = await ensureControlToken(file.config);
    const control = (route: string, body: Record<string, unknown>) => fetch(`${daemon.origin}/control/${route}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ doc: file.path, agent: "codex:reader", ...body }) }).then(response => response.json() as Promise<any>);
    const seen = { bodyRevision: bodyRevision(source) };
    await control("review", {});
    await control("acknowledge", {});
    const session = await exchange(daemon, file.path);
    const baseline = "- one\n- two\n\nKeep this.\n";
    const saved = await sessionFetch(daemon, session.location, session.cookie, "api/file", {
      method: "PUT", headers: { origin: daemon.origin },
      body: JSON.stringify({ content: baseline.replace("Keep this.", "Keep that."), baseline, expectedBodyRevision: seen.bodyRevision, expectedLocationVersion: 1 }),
    });
    expect(saved.status).toBe(200);
    const review = await control("review", {});
    expect(review.changes).toBe("@@ -2,4 +2,4 @@\n - two\n \n-Keep this.\n+Keep that.\n \n");
  });
});

describe("session API", () => {
  test("requires same origin for mutations and preserves concurrent review events", async () => {
    const file = await fixture("Concurrent target\n");
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const session = await exchange(daemon, file.path);
    const initial = await (await sessionFetch(daemon, session.location, session.cookie, "api/file")).json() as { bodyRevision: string };
    const payload = (body: string) => JSON.stringify({
      type: "note", actor: "hart", body, expectedBodyRevision: initial.bodyRevision,
      anchor: { exact: "Concurrent", prefix: "", suffix: " target", projectionStart: 0, projectionEnd: 10, bodyRevision: initial.bodyRevision },
    });
    expect((await sessionFetch(daemon, session.location, session.cookie, "api/annotations", { method: "POST", body: payload("missing origin") })).status).toBe(403);
    expect((await sessionFetch(daemon, session.location, session.cookie, "api/annotations", { method: "POST", headers: { origin: "http://evil.invalid" }, body: payload("wrong origin") })).status).toBe(403);
    const results = await Promise.all(["First", "Second"].map((body) => sessionFetch(daemon, session.location, session.cookie, "api/annotations", {
      method: "POST", headers: { origin: daemon.origin }, body: payload(body),
    })));
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    const final = await (await sessionFetch(daemon, session.location, session.cookie, "api/file")).json() as { annotations: { events: Array<{ seq: number }> } };
    expect(final.annotations.events.map((event) => event.seq)).toEqual([1, 2]);
  });

  test("serves bundled branding for the favicon and documentation banners", async () => {
    const file = await fixture("Welcome\n");
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(daemon);
    await daemon.ready;
    const session = await exchange(daemon, file.path);
    for (const path of ["assets/tether-banner.png", "docs/assets/tether-banner.png", "assets/tether-banner-tagline.png", "docs/assets/tether-banner-tagline.png", "assets/tether-banner-dark.webp", "docs/assets/tether-banner-dark.webp", "assets/tether-banner-light.webp", "docs/assets/tether-banner-light.webp"]) {
      const response = await sessionFetch(daemon, session.location, session.cookie, path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(path.endsWith(".webp") ? "image/webp" : "image/png");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(await readFile(`docs/assets/${path.split("/").at(-1)}`));
    }
    const icon = await fetch(`${daemon.origin}/favicon.png`);
    expect(icon.status).toBe(200);
    expect(Buffer.from(await icon.arrayBuffer())).toEqual(await readFile("src/web/favicon.png"));
  });

  test("opens wikilinks in a new view, persists preferences, and survives reload release", async () => {
    const file = await fixture("[[other]]\n");
    const opened: string[] = [];
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, opener: async (url) => { opened.push(url); }, web: () => new Response("web") });
    daemons.push(daemon);
    await daemon.ready;
    const session = await exchange(daemon, file.path);
    const origin = { origin: daemon.origin };

    const preference = await sessionFetch(daemon, session.location, session.cookie, "api/preferences", { method: "PUT", headers: origin, body: JSON.stringify({ theme: "tether" }) });
    expect(preference.status).toBe(200);
    expect((await (await sessionFetch(daemon, session.location, session.cookie, "api/bootstrap")).json() as { preferences: { theme: string } }).preferences.theme).toBe("tether");

    const open = await sessionFetch(daemon, session.location, session.cookie, "api/open", { method: "POST", headers: origin, body: JSON.stringify({ target: "other" }) });
    expect(open.status).toBe(200);
    expect(opened).toHaveLength(1);
    const linked = await fetch(opened[0], { redirect: "manual" });
    expect(linked.status).toBe(302);
    const original = await (await sessionFetch(daemon, session.location, session.cookie, "api/file")).json() as { path: string };
    expect(original.path).toBe(file.path);

    expect((await sessionFetch(daemon, session.location, session.cookie, "api/file")).status).toBe(200);
    expect((await sessionFetch(daemon, session.location, session.cookie, "api/release", { method: "POST", headers: origin, body: JSON.stringify({ clientId: "browser" }) })).status).toBe(200);
    // Cross at least one 500 ms sweeper tick. Reload must not depend on racing
    // the release beacon against the replacement page's bootstrap request.
    await Bun.sleep(750);
    expect((await sessionFetch(daemon, session.location, session.cookie, "api/bootstrap")).status).toBe(200);
    expect((await sessionFetch(daemon, session.location, session.cookie, "api/file")).status).toBe(200);
    expect(documentViews(daemon)).toBe(2);
  });
});

test("a browser reader's view survives time without requests", async () => {
  const file = await fixture();
  let now = 1_700_000_000_000;
  const daemon = createDaemon({
    config: file.config,
    now: () => now,
    startupGraceMs: 0,
    idleMs: 0,
    web: () => new Response("web"),
  });
  daemons.push(daemon);
  await daemon.ready;
  const session = await exchange(daemon, file.path);
  const origin = { origin: daemon.origin };
  expect((await sessionFetch(daemon, session.location, session.cookie, "api/file")).status).toBe(200);

  // Nothing checks in while a view is idle, and nothing that time does revokes it.
  now += 24 * 60 * 60_000;

  expect(documentViews(daemon)).toBe(1);
  expect((await sessionFetch(daemon, session.location, session.cookie, "api/bootstrap")).status).toBe(200);
});

test("a Recents view survives time without requests", async () => {
  const file = await fixture();
  let now = 1_700_000_000_000;
  const daemon = createDaemon({
    config: file.config,
    now: () => now,
    startupGraceMs: 0,
    idleMs: 0,
    web: () => new Response("web"),
  });
  daemons.push(daemon);
  await daemon.ready;
  const launch = await controlRecentsLaunch(file.config);
  const exchange = await fetch(launch.url, { redirect: "manual" });
  const location = exchange.headers.get("location")!;
  const cookie = exchange.headers.get("set-cookie")!.split(";", 1)[0];

  now += 24 * 60 * 60_000;

  expect((await fetch(recentsUrl(daemon, location, "api/files"), { headers: { cookie } })).status).toBe(200);
});

test("resident service closes only on explicit teardown", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 0, idleMs: 0, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  let closed = false; void daemon.closed.then(() => { closed = true; });
  await Bun.sleep(1100); expect(closed).toBe(false);
  await daemon.stop(); await daemon.closed; expect(closed).toBe(true);
});

test('custom theme writes serialize across views, survive reload, and reject invalid changes atomically', async () => {
  const { tetherDesign } = await import('../src/shared/themes');
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const a = await exchange(daemon, file.path), b = await exchange(daemon, file.other);
  const put = (session: typeof a, body: unknown) => sessionFetch(daemon, session.location, session.cookie, 'api/preferences', { method: 'PUT', headers: { origin: daemon.origin }, body: JSON.stringify(body) });
  const themes = ['one', 'two'].map(id => ({ ...tetherDesign(true), id: `custom-${id}`, name: id }));
  const results = await Promise.all([put(a, { saveTheme: themes[0] }), put(b, { saveTheme: themes[1] })]);
  expect(results.map(r => r.status)).toEqual([200, 200]);
  expect((await put(a, { theme: 'custom-one' })).status).toBe(200);
  const before = await readFile(file.config.preferencesPath, 'utf8');
  expect(JSON.parse(before).customThemes).toHaveLength(2);
  expect((await put(a, { saveTheme: { ...themes[0], metrics: { bodySize: 500 } } })).status).toBe(400);
  expect(await readFile(file.config.preferencesPath, 'utf8')).toBe(before);
  const bootstrap = await (await sessionFetch(daemon, b.location, b.cookie, 'api/bootstrap')).json() as { preferences: { theme: string; customThemes: unknown[] } };
  expect(bootstrap.preferences.theme).toBe('custom-one'); expect(bootstrap.preferences.customThemes).toHaveLength(2);
});

test('legacy theme preferences migrate at disk boundary and persist once without changing zoom', async () => {
  const { tetherDesign } = await import('../src/shared/themes');
  const file = await fixture();
  const legacy = { ...tetherDesign(false), id: 'custom-legacy', name: 'Legacy' };
  legacy.metrics = { ...legacy.metrics, headingSize: 40, bodySize: 20, codeSize: 15 };
  await mkdir(file.config.configDir, { recursive: true });
  await writeFile(file.config.preferencesPath, JSON.stringify({ theme: legacy.id, customThemes: [legacy], defaultDocumentZoom: 115 }));
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const session = await exchange(daemon, file.path);
  const get = async () => (await sessionFetch(daemon, session.location, session.cookie, 'api/preferences')).json();
  const loaded = await get();
  expect(loaded.customThemes[0].metrics.bodySize).toBe(16);
  expect(loaded.defaultDocumentZoom).toBe(115);
  await sessionFetch(daemon, session.location, session.cookie, 'api/preferences', {
    method: 'PUT', headers: { origin: daemon.origin }, body: JSON.stringify({ saveTheme: loaded.customThemes[0] }),
  });
  const stored = JSON.parse(await readFile(file.config.preferencesPath, 'utf8'));
  expect(stored.fontSizingVersion).toBe(1);
  expect(stored.customThemes).toEqual(loaded.customThemes);
  expect((await get()).customThemes).toEqual(loaded.customThemes);
  expect((await get()).defaultDocumentZoom).toBe(115);
});

test('reader tab icons load without webview cookies while document resources remain protected', async () => {
  const { createWebBundleResponder } = await import('../src/web/bundle');
  const respond = await createWebBundleResponder();
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, web: respond, webAssets: respond });
  daemons.push(daemon); await daemon.ready;
  const session = await exchange(daemon, file.path);
  const page = await (await sessionFetch(daemon, session.location, session.cookie, '')).text();
  const iconHref = /<link[^>]*rel="icon"[^>]*href="([^\"]+)"/.exec(page)![1];
  const iconUrl = new URL(iconHref, `${daemon.origin}${session.location}`);
  expect(iconUrl.pathname).toMatch(/^\/assets\/favicon-/);
  // Mirrors cmux's native URLSession request, which has no WKWebView session cookie.
  const icon = await fetch(iconUrl);
  expect(icon.status).toBe(200);
  expect(icon.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await icon.arrayBuffer())).toEqual(Buffer.from(await Bun.file('src/web/favicon.png').arrayBuffer()));
  const privateScript = /src="(\/assets\/[^\"]+\.js)"/.exec(page)![1];
  expect((await fetch(new URL(privateScript, `${daemon.origin}${session.location}`))).status).toBe(200);
  expect((await fetch(new URL('api/bootstrap', `${daemon.origin}${session.location}`))).status).toBe(401);
});

test("local links reveal non-Markdown files without creating document sessions", async () => {
  const file = await fixture();
  const transcript = join(file.directory, "transcript with spaces.txt");
  await writeFile(transcript, "Plain text");
  const revealed: string[] = [];
  const opened: string[] = [];
  let revealAvailable = true;
  const host: HostAdapter = {
    id: "browser", detect: async () => true,
    capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: revealAvailable }),
    openView: async ({ url }) => { opened.push(url); },
    openExternal: async () => { throw new Error("Unexpected external open"); },
    revealFile: async (path) => { revealed.push(path); },
  };
  const daemon = createDaemon({ config: file.config, hostAdapter: host, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  const session = await exchange(daemon, file.path);
  const open = (target: string, format: "markdown" | "wikilink") => sessionFetch(daemon, session.location, session.cookie, "api/open", {
    method: "POST", headers: { origin: daemon.origin }, body: JSON.stringify({ target, format }),
  });
  expect((await open("./transcript%20with%20spaces.txt", "markdown")).status).toBe(200);
  expect((await open("transcript with spaces.txt|Transcript", "wikilink")).status).toBe(200);
  expect(revealed).toEqual([await realpath(transcript), await realpath(transcript)]);
  expect(opened).toHaveLength(0);
  expect(documentViews(daemon)).toBe(1);
  expect((await open("missing.txt", "markdown")).status).not.toBe(200);
  revealAvailable = false;
  const unavailable = await open("transcript with spaces.txt", "markdown");
  expect(unavailable.status).not.toBe(200);
  expect(await unavailable.text()).toContain("unavailable");
  expect(revealed).toHaveLength(2);
  expect((await open("./other.md#some-heading", "markdown")).status).toBe(200);
  expect(opened).toHaveLength(1);
  expect(new URL(opened[0]!).hash).toBe('#some-heading');
  expect((await sessionFetch(daemon, session.location, session.cookie, "api/file")).status).toBe(200);
});

test('reader file actions remain scoped to its document and moves preserve the live session', async () => {
  const file = await fixture();
  const revealed: string[] = [];
  const host: HostAdapter = {
    id: 'browser', detect: async () => true,
    capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: true }),
    openView: async () => {}, openExternal: async () => {}, revealFile: async path => { revealed.push(path); },
  };
  let selectedDirectory: string | null = null;
  let pickerCalls = 0;
  const daemon = createDaemon({ config: file.config, hostAdapter: host, pickMoveDirectory: async () => { pickerCalls++; return selectedDirectory; } });
  daemons.push(daemon);
  const session = await exchange(daemon, file.path);
  const post = (action: string, body: unknown = {}, origin = daemon.origin) => sessionFetch(daemon, session.location, session.cookie, `api/file/${action}`, { method: 'POST', headers: { origin }, body: JSON.stringify(body) });
  expect((await post('move', { target: file.other }, 'https://example.com')).status).toBe(403);
  expect((await post('move', { pickDirectory: true }, 'https://example.com')).status).toBe(403);
  expect(pickerCalls).toBe(0);
  expect(await (await post('move', { pickDirectory: true })).json()).toEqual({ cancelled: true });
  expect(await readFile(file.path, 'utf8')).toBe('Original body\n');
  expect((await post('move', { target: 'relative.md' })).status).toBe(400);
  expect((await post('move', { target: file.other })).status).not.toBe(200);
  expect(await readFile(file.other, 'utf8')).toBe('Other body\n');
  expect((await post('reveal', { path: file.other })).status).toBe(200);
  expect(revealed).toEqual([file.path]);
  const target = join(file.directory, 'renamed.md');
  expect((await post('move', { path: file.other, target })).status).toBe(200);
  const current = await (await sessionFetch(daemon, session.location, session.cookie, 'api/file')).json();
  expect(current.path).toBe(await realpath(target));
  expect(current.body).toBe('Original body\n');
  expect(await readFile(file.other, 'utf8')).toBe('Other body\n');
  selectedDirectory = join(file.directory, 'destination');
  await mkdir(selectedDirectory);
  expect((await post('move', { pickDirectory: true, target: file.other })).status).toBe(200);
  const moved = await (await sessionFetch(daemon, session.location, session.cookie, 'api/file')).json();
  expect(moved.path).toBe(await realpath(join(selectedDirectory, 'renamed.md')));
});

test("filter bank requires scoped same-origin access and survives daemon replacement", async () => {
  const file = await fixture();
  let daemon = createDaemon({ config: file.config, opener: async () => {} });
  daemons.push(daemon);
  let session = await exchangeRecents(daemon, file.config);
  const url = recentsUrl(daemon, session.location, "api/filters");
  const change = (body: unknown, origin = daemon.origin, cookie = session.cookie) => fetch(url, {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect((await change({ action: "save", text: "notes" }, "https://example.com")).status).toBe(403);
  expect((await change({ action: "save", text: "notes" }, daemon.origin, "tether_recents=wrong")).status).toBe(401);
  for (const body of [{ action: "save", text: " " }, { action: "toggle", text: "notes" }, { action: "set-active", text: "notes", active: "yes" }, { action: "save", text: "x".repeat(1001) }]) {
    expect((await change(body)).status).toBe(400);
  }
  const saved = await (await change({ action: "save", text: " Notes " })).json();
  expect(saved.filters).toEqual([{ text: "Notes", active: true }]);
  await Promise.all([change({ action: "save", text: "red" }), change({ action: "save", text: "blue" })]);
  const duplicate = await (await change({ action: "save", text: "NOTES" })).json();
  expect(duplicate.filters).toHaveLength(3);
  await change({ action: "set-active", text: "notes", active: false });
  await change({ action: "delete", text: "blue" });
  await daemon.stop();
  daemons.splice(daemons.indexOf(daemon), 1);
  daemon = createDaemon({ config: file.config, opener: async () => {} });
  daemons.push(daemon);
  session = await exchangeRecents(daemon, file.config);
  const restored = await (await fetch(recentsUrl(daemon, session.location, "api/snapshot"), { headers: { cookie: session.cookie } })).json();
  expect(restored.filters).toEqual([{ text: "Notes", active: false }, { text: "red", active: true }]);
});

test("Folio reports redirected parent paths and archives the original records", async () => {
  const file = await fixture();
  const parent = join(file.directory, "original"), moved = join(file.directory, "moved");
  await mkdir(parent);
  const path = join(await realpath(parent), "transcript.md"); await writeFile(path, "Transcript\n");
  const daemon = createDaemon({ config: file.config, opener: async () => {} }); daemons.push(daemon); await daemon.ready;
  await controlRecentsAdd(file.config, path);
  const session = await exchangeRecents(daemon, file.config);
  const post = (endpoint: string, body: object) => fetch(recentsUrl(daemon, session.location, `api/${endpoint}`), { method: "POST", headers: { cookie: session.cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  await rename(parent, moved); await symlink(moved, parent);
  for (const action of ["open", "reveal", "default", "trash", "export"]) {
    const response = await post(action === "open" ? "open" : "action", { path, action, confirmed: true });
    expect(response.status).toBe(409);
    expect((await response.json() as any).error.code).toBe("folio_path_changed");
  }
  const archive = await post("action", { path, action: "archive" });
  expect(archive.status).toBe(200);
  expect((await archive.json() as any).outcomes).toEqual([{ path, outcome: "changed" }]);
  expect((await (await post("action", { path, action: "archive" })).json() as any).outcomes).toEqual([{ path, outcome: "unchanged" }]);
  const removal = await post("action", { path, action: "remove-entry" });
  expect(removal.status).toBe(200);
  expect((await removal.json() as any).deleted).toEqual([path]);
  expect(await readFile(join(moved, "transcript.md"), "utf8")).toBe("Transcript\n");
  expect((await post("action", { path, action: "archive" })).status).not.toBe(200);
});

test("Folio protects conversation history, locates stale records and reports mixed batch outcomes", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, opener: async () => {} }); daemons.push(daemon); await daemon.ready;
  await controlRecentsAdd(file.config, file.path); await controlRecentsAdd(file.config, file.other);
  const store = daemon.service.store;
  const entry = store.documentForPath(file.path)!;
  store.db.query("INSERT INTO annotation_events(document_id,seq,id,type,actor,created_at,payload_json) VALUES (?,?,?,?,?,?,?)").run(entry.id, 1, "note", "note", "human", "2026-01-01", "{}");
  const session = await exchangeRecents(daemon, file.config);
  const post = (endpoint: string, body: object) => fetch(recentsUrl(daemon, session.location, `api/${endpoint}`), { method: "POST", headers: { cookie: session.cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  const target = join(file.directory, "relocated.md"); await rename(file.path, target); await symlink(target, file.path);
  expect((await post("action", { path: file.path, action: "remove-entry" })).status).toBe(409);
  expect((await post("action", { path: file.path, action: "locate", target: file.other })).status).not.toBe(200);
  const located = await post("action", { path: file.path, action: "locate", target });
  expect(located.status).toBe(200);
  expect((await located.json() as any).id).toBe(entry.id);
  expect(store.documentForPath(await realpath(target))?.id).toBe(entry.id);
  expect(store.db.query("SELECT count(*) AS count FROM annotation_events WHERE document_id=?").get(entry.id)).toEqual({ count: 1 });
  await unlink(file.other);
  const batch = await post("batch", { paths: [file.other, join(file.directory, "unknown.md")], action: "archive" });
  const result = await batch.json() as any;
  expect(result.completed).toEqual([file.other]); expect(result.failed).toHaveLength(1);
  const missing = await post("open", { path: file.other });
  expect((await missing.json() as any).error.code).toBe("folio_file_missing");
});


test('appearance preview reaches ordinary readers without persistence and cancel restores the latest commit', async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const reader = await exchange(daemon, file.path), folio = await exchangeRecents(daemon, file.config);
  const post = (endpoint: string, body: unknown, origin = daemon.origin) => fetch(recentsUrl(daemon, folio.location, `api/${endpoint}`), {
    method: 'POST', headers: { cookie: folio.cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const readPreferences = async () => (await sessionFetch(daemon, reader.location, reader.cookie, 'api/preferences')).json() as Promise<any>;
  {
    expect((await readPreferences()).committedUiScale).toBe(1);
    expect((await post('preferences', { uiScale: 1.1, railWidth: 410, noteTextSize: 18 })).status).toBe(200);
    expect(await readPreferences()).toMatchObject({ uiScale: 1.1, railWidth: 410, noteTextSize: 18, committedUiScale: 1.1 });
    const saved = await readFile(file.config.preferencesPath, 'utf8');
    // A preview lasts while its owner's settings socket is open; without one, nothing would end it, so it isn't shown.
    const settingsSocket = (owner: string) => new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(recentsUrl(daemon, folio.location, `api/events?previewOwner=${owner}`).replace(/^http/, 'ws'), { headers: { origin: daemon.origin, cookie: folio.cookie } } as never);
      socket.onopen = () => resolve(socket); socket.onerror = () => reject(new Error('The settings socket was refused.'));
    });
    const settles = async (uiScale: number) => {
      for (let n = 0; n < 50 && (await readPreferences()).uiScale !== uiScale; n++) await Bun.sleep(20);
      expect((await readPreferences()).uiScale).toBe(uiScale);
    };
    expect(await (await post('preferences-preview', { owner: 'one', uiScale: 1.5 })).json()).toEqual({ previewed: false });
    expect((await readPreferences()).uiScale).toBe(1.1);
    const first = await settingsSocket('one');
    expect(await (await post('preferences-preview', { owner: 'one', uiScale: 1.5 })).json()).toEqual({ previewed: true });
    expect(await readPreferences()).toMatchObject({ uiScale: 1.5, committedUiScale: 1.1 });
    expect(await readFile(file.config.preferencesPath, 'utf8')).toBe(saved);
    expect((await post('preferences', { uiScale: 1.2, owner: 'two' })).status).toBe(200);
    expect(await readPreferences()).toMatchObject({ uiScale: 1.5, committedUiScale: 1.2 });
    expect((await post('preferences-preview', { owner: 'one', uiScale: null })).status).toBe(200);
    expect(await readPreferences()).toMatchObject({ uiScale: 1.2, railWidth: 410, committedUiScale: 1.2 });
    // A crashed settings page: its preview ends when its last socket closes, and not before.
    const second = await settingsSocket('one');
    expect((await post('preferences-preview', { owner: 'one', uiScale: 1.5 })).status).toBe(200);
    first.close();
    await Bun.sleep(100);
    expect((await readPreferences()).uiScale).toBe(1.5);
    second.close();
    await settles(1.2);
    expect((await post('preferences-preview', { owner: 'one', uiScale: 9 })).status).toBe(400);
    expect((await post('preferences', { railWidth: 900 })).status).toBe(400);
    expect((await post('preferences', { noteTextSize: 40 })).status).toBe(400);
    expect((await readPreferences()).noteTextSize).toBe(18);
    expect((await post('preferences-preview', { owner: 'one', uiScale: 1 }, 'https://other.invalid')).status).toBe(403);
    expect((await fetch(recentsUrl(daemon, folio.location, 'api/preferences'), { method: 'POST', headers: { origin: daemon.origin }, body: '{}' })).status).toBe(401);
  }
});

test('the reader socket sends body, conversation and appearance changes separately; conditional reads still authorize', async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const session = await exchange(daemon, file.path);
  const socket = await readerSocket(daemon, { base: `${daemon.origin}${session.location}`, cookie: session.cookie });
  const first = await socket.next(event => event.type === 'document');
  expect((await socket.next(event => event.type === 'preferences')).preferences).toBeDefined();
  await writeFile(file.path, '# Direct filesystem change\n');
  const changed = await socket.next(event => event.type === 'document');
  expect(changed.bodyRevision).not.toBe(first.bodyRevision);
  expect(changed.ledgerRevision).toBe(first.ledgerRevision);
  expect(socket.events.some(event => event.type === 'preferences')).toBe(false);
  expect((await sessionFetch(daemon, session.location, session.cookie, 'api/preferences', { method: 'PUT', headers: { origin: daemon.origin }, body: JSON.stringify({ theme: 'tether' }) })).status).toBe(200);
  expect((await socket.next(event => event.type === 'preferences')).preferences.theme).toBe('tether');
  const response = await sessionFetch(daemon, session.location, session.cookie, 'api/file');
  const etag = response.headers.get('etag')!;
  expect(etag).toBeTruthy();
  const unchanged = await sessionFetch(daemon, session.location, session.cookie, 'api/file', { headers: { 'if-none-match': etag } });
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe('');
  daemon.revokeView(session.location.split('/')[2]!);
  expect((await sessionFetch(daemon, session.location, session.cookie, 'api/file', { headers: { 'if-none-match': etag } })).status).toBe(401);
  // The open socket is told the view is gone at its next change.
  await writeFile(file.path, '# Another change\n');
  expect(await socket.next(event => event.type === 'error')).toMatchObject({ status: 401, error: { code: 'session_expired' } });
  socket.close();
});

test("a change is announced only to readers of that document", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const [changed, untouched] = await Promise.all([exchange(daemon, file.path), exchange(daemon, file.other)]);
  const changedSocket = await readerSocket(daemon, { base: `${daemon.origin}${changed.location}`, cookie: changed.cookie });
  const untouchedSocket = await readerSocket(daemon, { base: `${daemon.origin}${untouched.location}`, cookie: untouched.cookie });
  await changedSocket.next(event => event.type === "document");
  await untouchedSocket.next(event => event.type === "document");
  await writeFile(file.path, "Changed outside\n");
  await changedSocket.next(event => event.type === "document");
  // Allow time for a stray announcement to arrive.
  await Bun.sleep(300);
  expect(untouchedSocket.events.filter(event => event.type === "document" || event.type === "error")).toEqual([]);
  changedSocket.close(); untouchedSocket.close();
});

test("the reader socket refuses another site's page and a request without the view's cookie", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const session = await exchange(daemon, file.path);
  const url = `${daemon.origin.replace(/^http/, "ws")}${session.location}api/events`;
  const opens = (headers: Record<string, string>) => new Promise<boolean>(resolve => {
    const socket = new WebSocket(url, { headers } as never);
    socket.onopen = () => { socket.close(); resolve(true); };
    socket.onerror = () => resolve(false);
  });
  expect(await opens({ origin: daemon.origin, cookie: session.cookie })).toBe(true);
  expect(await opens({ origin: "http://evil.invalid", cookie: session.cookie })).toBe(false);
  expect(await opens({ origin: daemon.origin })).toBe(false);
  // Asked plainly, the route says only that it is a socket.
  expect((await sessionFetch(daemon, session.location, session.cookie, "api/events")).status).toBe(426);
});

test("reader and Folio update endpoints no longer serve external skill actions", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config });
  daemons.push(daemon); await daemon.ready;
  const reader = await exchange(daemon, file.path), folio = await exchangeRecents(daemon, file.config);
  for (const view of [reader, folio]) {
    const url = new URL("api/updates", `${daemon.origin}${view.location}`);
    const headers = { cookie: view.cookie, origin: daemon.origin };
    const socket = await readerSocket(daemon, { base: new URL(view.location, daemon.origin).href.split("?")[0]!, cookie: view.cookie });
    const { status } = await socket.next(event => event.type === "updates");
    socket.close();
    expect(status).not.toHaveProperty("agentSkillReviewNeeded");
    expect(status).not.toHaveProperty("tetherballOffer");
    expect((await fetch(`${url}/skills`, { headers })).status).toBe(404);
    for (const route of ["skills/read", "skills/decide", "tetherball/decide", "tetherball/open"]) {
      expect((await fetch(`${url}/${route}`, { method: "POST", headers, body: "{}" })).status).toBe(404);
    }
  }
});

test("seeded release notes link to each doc in this release on GitHub, even beside a Paseo guide kept from an earlier release", async () => {
  const file = await fixture();
  // An upgrade keeps the guide an earlier release seeded, which may lack a heading the new notes name.
  const documents = join(file.config.configDir, "documents");
  await mkdir(documents, { recursive: true });
  await writeFile(join(documents, "Tether in Paseo.md"), "# Tether in Paseo\n\n## Install\n");
  const seeded = (await seedReleaseNotes(file.config))!;
  expect(await readFile(join(documents, "Tether in Paseo.md"), "utf8")).toBe("# Tether in Paseo\n\n## Install\n");
  const source = await readFile(join(import.meta.dir, `../docs/releases/${packageVersion}.md`), "utf8");
  const body = await readFile(seeded, "utf8");
  const published = `https://github.com/hartphoenix/tether/blob/v${packageVersion}/docs/`;
  const targets = [...body.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!).filter(target => !target.startsWith("assets/") && (!/^https?:/.test(target) || target.startsWith(published)));
  expect(targets.length).toBe([...source.matchAll(/\]\((\.\.\/(?:guide|reference)\/[^)\s]+)\)/g)].length);
  for (const target of targets) {
    // Each target is the release's own page, which exists in the source tree at the path GitHub publishes.
    expect(target.startsWith(published)).toBe(true);
    expect(await Bun.file(join(import.meta.dir, "../docs", target.split("#")[0]!.slice(published.length))).exists()).toBe(true);
  }
  expect(targets).toContain(`${published}guide/paseo.md#go`);
  expect(body.replace(/\]\([^)]*\)/g, "]")).toBe(source.replace(/\]\([^)]*\)/g, "]"));
});

test("the first view after an update opens the new release notes once", async () => {
  const file = await fixture();
  const root = join(file.directory, "release");
  await mkdir(join(root, "docs/releases"), { recursive: true });
  // The server reads notes from the runtime root, so the fixture release matches its version.
  await writeFile(join(root, "release.json"), JSON.stringify({ version: packageVersion }));
  await writeFile(join(root, `docs/releases/${packageVersion}.md`), `# Tether ${packageVersion}\n`);
  const updates = new UpdateService({ config: file.config, root, discover: async () => null });
  const opened: string[] = [];
  const daemon = createDaemon({ config: file.config, updates, opener: async url => { opened.push(url); } });
  daemons.push(daemon); await daemon.ready;
  expect((await updates.status()).releaseNotesPending).toBe(true);
  const view = await exchange(daemon, file.path);
  const open = () => fetch(new URL("api/updates/release-notes/open", `${daemon.origin}${view.location}`), { method: "POST", headers: { cookie: view.cookie, origin: daemon.origin } });
  expect(await (await open()).json()).toEqual({ opened: true });
  expect(opened).toHaveLength(1);
  expect(await (await open()).json()).toEqual({ opened: false });
  expect(opened).toHaveLength(1);
  expect((await updates.status()).releaseNotesPending).toBe(false);
});

test('interface scale migration commits atomically before launch and survives restart without changing size', async () => {
  for (const old of [.7, .85, 1, 1.5, undefined]) {
    const file = await fixture();
    await mkdir(file.config.configDir, { recursive: true });
    await writeFile(file.config.preferencesPath, JSON.stringify({ fontSizingVersion: 1, theme: 'tether', uiScale: old, noteTextSize: 20, defaultDocumentZoom: 125 }));
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(daemon); await daemon.ready;
    const stored = JSON.parse(await readFile(file.config.preferencesPath, 'utf8'));
    expect(stored).toMatchObject({ interfaceScaleVersion: 1, uiScale: (old ?? 1) / .85, noteTextSize: 20, defaultDocumentZoom: 125 });
    const session = await exchange(daemon, file.path);
    const loaded = await (await sessionFetch(daemon, session.location, session.cookie, 'api/preferences')).json();
    expect(loaded.uiScale).toBe(stored.uiScale);
    await daemon.stop();
    const restarted = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(restarted); await restarted.ready;
    expect(JSON.parse(await readFile(file.config.preferencesPath, 'utf8'))).toEqual(stored);
    await restarted.stop();
  }
});

describe("readers and the Folio stay quiet", () => {
  const folioSocket = async (daemon: TetherDaemon, config: ReturnType<typeof resolveConfig>) => {
    const session = await exchangeRecents(daemon, config);
    return readerSocket(daemon, { base: new URL(session.location, daemon.origin).href.split("?")[0]!, cookie: session.cookie });
  };
  const paths = (event: { snapshot: { files: { path: string }[] } }) => event.snapshot.files.map(file => file.path);

  test("the Folio's socket brings its files when it connects and each change while it is open", async () => {
    const file = await fixture();
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(daemon); await daemon.ready;
    const folio = await folioSocket(daemon, file.config);
    expect(paths(await folio.next(event => event.type === "folio"))).toEqual([]);
    expect((await folio.next(event => event.type === "preferences")).preferences).toHaveProperty("palette");
    await folio.next(event => event.type === "updates");
    await controlRecentsAdd(file.config, file.path, { host: "browser" });
    expect(paths(await folio.next(event => event.type === "folio"))).toEqual([file.path]);
    folio.close();
  });

  test("a file moved while the Folio stays open gets its mark when the Folio returns to view", async () => {
    const file = await fixture();
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(daemon); await daemon.ready;
    await controlRecentsAdd(file.config, file.path, { host: "browser" });
    const open = await folioSocket(daemon, file.config);
    expect((await open.next(event => event.type === "folio")).snapshot.files[0]).toMatchObject({ path: file.path, missing: false });
    await rename(file.path, `${file.path}.moved`);
    await Bun.sleep(300);
    expect(open.events.filter(event => event.type === "folio")).toEqual([]);
    open.close();
    // A Folio that returns to view connects again, and the service scans its files afresh.
    const returned = await folioSocket(daemon, file.config);
    expect((await returned.next(event => event.type === "folio")).snapshot.files[0]).toMatchObject({ path: file.path, missing: true });
    returned.close();
  });

  test("update status reaches connected views; the check runs when a view connects, at most every six hours", async () => {
    const file = await fixture();
    const root = join(file.directory, "release");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "release.json"), JSON.stringify({ version: "0.1.0" }));
    let now = 1_700_000_000_000, checks = 0;
    const available = { version: "0.2.0", tag: "v0.2.0", notes: "https://github.com/hartphoenix/tether/releases/tag/v0.2.0" };
    const updates = new UpdateService({ config: file.config, root, now: () => now, discover: async () => { checks++; return { ...available, sha256: "0".repeat(64) }; } });
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, updates });
    daemons.push(daemon); await daemon.ready;
    expect(checks).toBe(0);
    const session = await exchange(daemon, file.path);
    const reader = await readerSocket(daemon, { base: `${daemon.origin}${session.location}`, cookie: session.cookie });
    expect((await reader.next(event => event.type === "updates")).status).toMatchObject({ available });
    expect(checks).toBe(1);
    const folio = await folioSocket(daemon, file.config);
    expect((await folio.next(event => event.type === "updates")).status).toMatchObject({ available });
    expect(checks).toBe(1);
    // A change reaches every open view without its asking.
    const dismissed = await fetch(new URL("api/updates/dismiss", `${daemon.origin}${session.location}`), { method: "POST", body: '{"tag":"v0.2.0"}', headers: { cookie: session.cookie, origin: daemon.origin } });
    expect(dismissed.status).toBe(200);
    expect((await reader.next(event => event.type === "updates")).status).toMatchObject({ available: null });
    expect((await folio.next(event => event.type === "updates")).status).toMatchObject({ available: null });
    now += 6 * 60 * 60_000;
    const later = await folioSocket(daemon, file.config);
    await later.next(event => event.type === "updates");
    expect(checks).toBe(2);
    reader.close(); folio.close(); later.close();
  });

  test("archived documents expire when the Folio or Recents are read, not on a timer", async () => {
    const file = await fixture();
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
    daemons.push(daemon); await daemon.ready;
    const { documentId } = await daemon.service.open(file.path);
    await controlRecentsAdd(file.config, file.path, { host: "browser" });
    const db = daemon.service.store.db;
    // Only a retention in days gives an archived document an expiry; the default keeps it forever.
    db.query("INSERT OR REPLACE INTO settings(key,value) VALUES ('archive_retention', ?)").run(JSON.stringify({ mode: "days", days: 1 }));
    db.query("UPDATE documents SET active=0, archived_at=1, expires_at=2 WHERE id=?").run(documentId);
    const exists = () => !!db.query("SELECT 1 FROM documents WHERE id=?").get(documentId);
    await Bun.sleep(700);
    expect(exists()).toBe(true);
    const folio = await folioSocket(daemon, file.config);
    expect((await folio.next(event => event.type === "folio")).snapshot.files).toEqual([]);
    expect(exists()).toBe(false);
    folio.close();
  });

  test("a watch that can't start reaches the reader with its reason and is retried when the reader subscribes again", async () => {
    const file = await fixture();
    let refuse = true;
    const watch = (folder: string, listener: () => void) => {
      if (refuse) throw Object.assign(new Error("EMFILE: watch"), { code: "EMFILE" });
      return (require("node:fs") as typeof import("node:fs")).watch(folder, { persistent: false }, listener);
    };
    const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000, observer: { watch } });
    daemons.push(daemon); await daemon.ready;
    const session = await exchange(daemon, file.path);
    const view = { base: `${daemon.origin}${session.location}`, cookie: session.cookie };
    const first = await readerSocket(daemon, view);
    expect((await first.next(event => event.type === "document")).unwatched).toBe("the system's limit on watched folders was reached");
    first.close();
    refuse = false;
    await Bun.sleep(50);
    const second = await readerSocket(daemon, view);
    expect((await second.next(event => event.type === "document")).unwatched).toBeUndefined();
    // Watched again: an outside edit arrives without a poll.
    await writeFile(file.path, "Changed outside\n");
    expect((await second.next(event => event.type === "document")).unwatched).toBeUndefined();
    second.close();
  });
});

test("quitting Tether tells every open page, so one that can't reach it afterwards can say why", async () => {
  const file = await fixture();
  const daemon = createDaemon({ config: file.config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const folio = await exchangeRecents(daemon, file.config);
  const socket = await readerSocket(daemon, { base: recentsUrl(daemon, folio.location, "."), cookie: folio.cookie });
  const { stopDaemon } = await import("../src/server/lifecycle");
  await stopDaemon(file.config, { deliberate: true });
  expect(await socket.next(event => event.type === "quit")).toEqual({ type: "quit" });
});
