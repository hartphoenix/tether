import { mountFolioPage } from "./folio-client";
import { setState, disconnect } from "../integrations/paseo/client/state";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { disposeFolioViews, folioViewKey, mountFolioWebview, type FolioViewState } from "../integrations/paseo/client/web-folio";
import { RefusedLaunch, themedLaunch } from "../integrations/paseo/client/theme-sync";

test("native paste requests are scoped to a ready page and consumed once across navigation and teardown", async () => {
  const view = mount();
  await tick();
  const guest = guests[0]! as Guest & { paste(): void };
  let pastes = 0;
  guest.paste = () => { pastes++; };
  guest.ready();
  const channel = guest.scripts.join('\n').match(/tether:native-paste:[0-9a-f-]+:/)![0];
  const request = (value: string) => guest.emit('console-message', { message: value });
  request(channel + '1');
  request(channel + '1');
  request(channel + '0');
  request(channel + '2junk');
  request('tether:native-paste:wrong:2');
  expect(pastes).toBe(1);
  request(channel + '2');
  expect(pastes).toBe(2);
  guest.emit('did-start-navigation', { isMainFrame: true });
  request(channel + '3');
  expect(pastes).toBe(2);
  guest.ready();
  const replacement = guest.scripts.at(-1)!.match(/tether:native-paste:[0-9a-f-]+:/)![0];
  expect(replacement).not.toBe(channel);
  request(channel + '3');
  request(replacement + '1');
  expect(pastes).toBe(3);
  view.dispose();
  request(replacement + '2');
  expect(pastes).toBe(3);
});

class Guest {
  style = { width: "", height: "", display: "", flex: "" };
  attributes: Array<[string, string]> = [];
  listeners = new Map<string, (event: any) => void>();
  removed = false;
  scripts: string[] = [];
  executeJavaScript(script: string) { this.scripts.push(script); return Promise.resolve(); }
  setAttribute(name: string, value: string) { this.attributes.push([name, value]); }
  addEventListener(name: string, listener: (event: any) => void) { this.listeners.set(name, listener); }
  removeEventListener(name: string) { this.listeners.delete(name); }
  remove() { this.removed = true; }
  emit(name: string, event: object = {}) { this.listeners.get(name)?.(event); }
  navigate(url = session, status = 200) { this.emit("did-frame-navigate", { isMainFrame: true, url, httpResponseCode: status }); }
  ready(url = session) { this.navigate(url); this.emit("dom-ready"); }
  get src() { return this.attributes.find(([name]) => name === "src")?.[1]; }
  webContentsId = 40;
  getWebContentsId() { return this.webContentsId; }
}
const origin = "http://127.0.0.1:3456";
const session = `${origin}/r/view-a/?instance=daemon-a`;
const launched = () => ({ url: `${origin}/r/view-a/` });
let guests: Guest[];
let documentDescriptor: PropertyDescriptor | undefined;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  guests = [];
  documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => new Guest() } });
});
afterEach(() => {
  disposeFolioViews();
  if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
  else Reflect.deleteProperty(globalThis, "document");
});

function mount(options: Partial<Parameters<typeof mountFolioWebview>[1]> = {}) {
  const states: FolioViewState[] = [];
  let launches = 0;
  const dispose = mountFolioWebview({ appendChild: (guest: Guest) => guests.push(guest) }, {
    // A first failure is final here; the bounded retries have their own test.
    cacheKey: "workspace-a", launch: async () => { launches++; return launched(); }, retryDelaysMs: [],
    onState: state => states.push(state), ...options,
  });
  return { states, dispose, get launches() { return launches; } };
}

test("guest receives partition before source; only a successful session and DOM readiness are cached", async () => {
  const first = mount();
  await tick();
  const guest = guests[0]!;
  expect(guest.attributes.map(([name]) => name)).toEqual(["partition", "src"]);
  expect(guest.attributes[0]![1]).toBe("persist:paseo-browser");
  guest.emit("dom-ready");
  expect(first.states).toEqual(["loading"]);
  guest.navigate();
  expect(first.states).toEqual(["loading", "ready"]);
  first.dispose();
  expect(guest.removed).toBe(true);
  expect(guest.listeners.size).toBe(0);
  const second = mount();
  expect(second.launches).toBe(0);
  expect(guests[1]!.src).toBe(session);
  guests[1]!.ready();
  expect(second.states.at(-1)).toBe("ready");
});

test("theme-aware launches attach and cache only the final authenticated session", async () => {
  const launch = { ...launched(), url: themedLaunch(launched().url) };
  const first = mount({ launch: async () => launch });
  await tick();
  expect(guests).toHaveLength(1);
  expect(guests[0]!.src).toBe(launch.url);
  guests[0]!.ready();
  expect(first.states.at(-1)).toBe("ready");
  first.dispose();
  const next = mount();
  expect(next.launches).toBe(0);
  expect(guests[1]!.src).toBe(session);
});

test("embedded local Folio launches attach and retain embedded mode when cached", async () => {
  const url = new URL(themedLaunch(launched().url));
  url.searchParams.set("embedded", "1");
  const first = mount({ launch: async () => ({ ...launched(), url: url.href }) });
  await tick();
  expect(guests).toHaveLength(1);
  expect(guests[0]!.src).toBe(url.href);
  const embeddedSession = `${session}&embedded=1`;
  guests[0]!.ready(embeddedSession);
  expect(first.states.at(-1)).toBe("ready");
  first.dispose();
  const next = mount();
  expect(next.launches).toBe(0);
  expect(guests[1]!.src).toBe(embeddedSession);
  guests[1]!.ready(embeddedSession);
  expect(next.states.at(-1)).toBe("ready");
});

test("connection and workspace identities do not reuse each other's sessions", async () => {
  const keys = [
    folioViewKey("host", "", "preview", "a"), folioViewKey("host", "", "preview", "b"),
    folioViewKey("host", "", "dev", "a"), folioViewKey("other", "", "preview", "a"),
    folioViewKey("host", "/new/tether", "preview", "a"),
  ];
  expect(new Set(keys).size).toBe(5);
  for (const cacheKey of keys) {
    const current = mount({ cacheKey });
    await tick();
    expect(current.launches).toBe(1);
    guests.at(-1)!.ready();
    current.dispose();
  }
});

test("cold concurrent mounts launch separately; a failed older view cannot evict a newer session", async () => {
  let count = 0;
  const launch = async () => ({ url: `${origin}/r/view-${++count}/` });
  mount({ launch });
  mount({ launch });
  await tick();
  expect(count).toBe(2);
  expect(guests[0]!.src).not.toBe(guests[1]!.src);
  guests[0]!.ready();
  const newer = `${origin}/r/view-b/`;
  guests[1]!.ready(newer);
  guests[0]!.emit("render-process-gone");
  const next = mount();
  expect(next.launches).toBe(0);
  expect(guests[2]!.src).toBe(newer);
});

test("a failed cached navigation retries its scoped session without minting authority", async () => {
  const first = mount(); await tick(); guests[0]!.ready(); first.dispose();
  const retry = mount({ retryDelaysMs: [500] }); guests[1]!.navigate(session, 401);
  await Bun.sleep(550);
  expect(retry.launches).toBe(0);
  expect(guests[1]!.removed).toBe(true);
  expect(guests[2]!.src).toBe(session);
  guests[2]!.ready(); expect(retry.states.at(-1)).toBe("ready");
});

test("subframes and aborted loads do not fail Folio; renderer loss after ready does", async () => {
  const current = mount();
  await tick();
  const guest = guests[0]!;
  guest.emit("did-fail-load", { isMainFrame: false, errorCode: -2 });
  guest.emit("did-fail-load", { isMainFrame: true, errorCode: -3 });
  guest.emit("did-frame-navigate", { isMainFrame: false, httpResponseCode: 401 });
  guest.ready();
  expect(current.states).toEqual(["loading", "ready"]);
  guest.emit("render-process-gone");
  expect(current.states.at(-1)).toBe("failed");
  const next = mount();
  await tick();
  expect(next.launches).toBe(0);
});

test("a failed reload retains its authorized session for bounded retries", async () => {
  const current = mount();
  await tick();
  const guest = guests[0]!;
  guest.ready();
  guest.emit("did-start-navigation", { isMainFrame: true, isInPlace: false });
  guest.navigate(session, 401);
  expect(current.states.at(-1)).toBe("failed");
  const next = mount();
  await tick();
  expect(next.launches).toBe(0);
});

test("cancelled navigation preserves a ready guest but does not bypass initial-load timeout", async () => {
  const current = mount({ loadTimeoutMs: 10 });
  await tick();
  const guest = guests[0]!;
  guest.ready();
  guest.emit("did-start-navigation", { isMainFrame: true, isInPlace: false });
  guest.emit("did-fail-load", { isMainFrame: true, errorCode: -3 });
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(current.states).toEqual(["loading", "ready"]);
  expect(guest.removed).toBe(false);
  guest.emit("render-process-gone");
  expect(current.states.at(-1)).toBe("failed");

  const initial = mount({ loadTimeoutMs: 10 });
  await tick();
  guests[1]!.emit("did-start-navigation", { isMainFrame: true, isInPlace: false });
  guests[1]!.emit("did-fail-load", { isMainFrame: true, errorCode: -3 });
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(initial.states.at(-1)).toBe("failed");
});

test("attachment and RPC deadlines fall back and ignore late completion", async () => {
  const attached = mount({ loadTimeoutMs: 10 });
  await new Promise(resolve => setTimeout(resolve, 25));
  expect(attached.states.at(-1)).toBe("failed");
  expect(guests[0]!.removed).toBe(true);
  let resolve!: (value: ReturnType<typeof launched>) => void;
  const pending = mount({ cacheKey: "pending", launchTimeoutMs: 10, launch: () => new Promise(done => { resolve = done; }) });
  await new Promise(done => setTimeout(done, 25));
  expect(pending.states.at(-1)).toBe("failed");
  resolve(launched());
  await tick();
  expect(guests).toHaveLength(1);
});

test("unmount during launch and plugin teardown make late results inert", async () => {
  let resolve!: (value: ReturnType<typeof launched>) => void;
  const old = mount({ launch: () => new Promise(done => { resolve = done; }) });
  await tick();
  old.dispose();
  const next = mount({ cacheKey: "new-profile" });
  await tick();
  guests[0]!.ready();
  resolve(launched());
  await tick();
  expect(guests).toHaveLength(1);
  expect(old.states).toEqual(["loading"]);
  disposeFolioViews();
  expect(guests[0]!.removed).toBe(true);
  const restarted = mount({ cacheKey: "new-profile" });
  await tick();
  expect(restarted.launches).toBe(1);
  next.dispose();
});

test("load failure, missing DOM, mount exceptions, and rejected RPC fall back", async () => {
  const load = mount();
  await tick();
  guests[0]!.emit("did-fail-load", { isMainFrame: true, errorCode: -102 });
  expect(load.states.at(-1)).toBe("failed");
  const rejected = mount({ launch: async () => { throw new Error("unavailable"); } });
  await tick();
  expect(rejected.states.at(-1)).toBe("failed");
  Reflect.deleteProperty(globalThis, "document");
  const missing = mount();
  await tick();
  expect(missing.states.at(-1)).toBe("failed");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { createElement: () => { throw new Error("blocked"); } } });
  const blocked = mount();
  await tick();
  expect(blocked.states.at(-1)).toBe("failed");
});

test("only local view launches and same-origin session navigations are accepted", async () => {
  const remote = mount({ launch: async () => ({ url: "https://example.com/r/view-a/" }) });
  await tick();
  expect(remote.states.at(-1)).toBe("failed");
  for (const url of [`${origin}/wrong`, `${origin}/r/view-a/?extra=y`,
    `${origin}/r/view-a/?themeClient=invalid`, `${origin}/r/view-a/?themeClient=`,
    `${origin}/r/view-a/?embedded=0`, `${origin}/r/view-a/?embedded=1&embedded=1`,
    `${origin}/r/view-a/?themeClient=${crypto.randomUUID()}&themeClient=${crypto.randomUUID()}`]) {
    const invalid = mount({ launch: async () => ({ url }) });
    await tick();
    expect(invalid.states.at(-1)).toBe("failed");
  }
  expect(guests).toHaveLength(0);
  for (const url of ["http://127.0.0.1:9999/r/other/", `${origin}/recents/launch?ticket=x`, `${origin}/r/view/?ticket=x`]) {
    const invalid = mount();
    await tick();
    guests.at(-1)!.ready(url);
    expect(invalid.states.at(-1)).toBe("failed");
  }
});

test("Settings requests open a browser pane without navigating or replacing the Folio guest", async () => {
  const { JSDOM } = await import("jsdom");
  const { folioHtml, folioTheme } = await import("../src/web/folio-page");
  const root = session + "&embedded=1";
  const opened: string[] = [];
  const current = mount({ cacheKey: root, onOpenBrowser: url => opened.push(url) });
  await tick();
  const guest = guests.at(-1)!; guest.ready(root);
  const dom = new JSDOM(folioHtml({ embedded: true }), { url: root, runScripts: "outside-only", pretendToBeVisual: true });
  Object.assign(dom.window, {
    fetch: async () => Response.json({ sequence: 1, files: [], preferences: folioTheme(), retention: { mode: "forever" } }),
    setInterval: () => 0,
  });
  dom.window.console.info = (message: string) => guest.emit("console-message", { message, sourceId: new URL("/assets/folio.js", dom.window.location.href).href });
  try {
    mountFolioPage(dom);
    await tick();
    const settings = dom.window.document.querySelector<HTMLButtonElement>('[data-app-action="settings"]')!;
    settings.click(); settings.click();
    const expected = `${origin}/r/view-a/settings`;
    expect(opened).toEqual([expected, expected]);
    expect(dom.window.location.href).toBe(root);
    expect(current.states).toEqual(["loading", "ready"]);
    expect(guest.removed).toBe(false);
  } finally { dom.window.close(); current.dispose(); }
});

test("browser requests are restricted to the loaded Folio and approved destinations", async () => {
  const opened: string[] = [];
  const current = mount({ onOpenBrowser: url => opened.push(url) });
  await tick(); const guest = guests[0]!;
  const message = (url: string, sourceId = `${origin}/assets/folio.js`) => guest.emit("console-message", { message: "tether:open-browser:" + url, sourceId });
  message(`${origin}/r/view-a/settings`); // Not ready yet.
  guest.ready();
  for (const source of ["https://elsewhere.example/assets/folio.js", `${origin}/assets/other.js`, `${origin}/assets/folio.js?untrusted=1`, `${origin}/assets/folio.js#other`, `${origin}/r/other/`, `${origin}/assets/folio.js/extra`]) message(`${origin}/r/view-a/settings`, source);
  for (const target of ["https://elsewhere.example/settings", `${origin}/r/other/settings`, `${origin}/control/stop`, `${origin}/r/view-a/settings?extra=1`]) message(target);
  expect(opened).toEqual([]);
  message(`${origin}/r/view-a/settings`);
  expect(opened).toEqual([`${origin}/r/view-a/settings`]);
  expect(current.states.at(-1)).toBe("ready");
  current.dispose(); message(`${origin}/r/view-a/settings`);
  expect(opened).toHaveLength(1);
});

test("reader Settings requests require the browser bridge asset and exact session destination", async () => {
  const opened: string[] = [];
  const root = `${origin}/s/reader-a/`;
  const current = mount({ kind: "reader", cacheKey: "settings-reader", saved: root, onOpenBrowser: url => opened.push(url) });
  const guest = guests[0]!;
  const source = `${origin}/assets/folio-browser.js`, target = `${root}folio/settings`;
  const message = (url = target, sourceId = source) => guest.emit("console-message", { message: "tether:open-browser:" + url, sourceId });
  message();
  guest.ready(root);
  for (const invalid of [`${origin}/assets/folio.js`, `${origin}/assets/chunk-abcdefgh.js`, `${source}?extra=1`, `${source}#extra`, `https://elsewhere.example/assets/app-abcdefgh.js`]) message(target, invalid);
  for (const invalid of [`${origin}/s/other/folio/settings`, `${root}settings`, `${target}?extra=1`, `${target}#extra`, `${origin}/control/stop`, 'https://elsewhere.example/settings']) message(invalid);
  expect(opened).toEqual([]);
  message();
  expect(opened).toEqual([target]);
  current.dispose(); message();
  expect(opened).toHaveLength(1);
});

test("reader views accept panel launches with a heading and cache the session without it", async () => {
  const sessions: Array<string | undefined> = [];
  const launch = `${origin}/s/view-r/?themeClient=00000000-0000-4000-8000-000000000000&surface=panel#plan`;
  const first = mount({ kind: "reader", cacheKey: "reader-a", launch: async () => ({ url: launch }), onSession: url => sessions.push(url) });
  await tick();
  expect(guests[0]!.src).toBe(launch);
  guests[0]!.ready(`${origin}/s/view-r/#plan`);
  expect(first.states.at(-1)).toBe("ready");
  expect(sessions).toEqual([`${origin}/s/view-r/`]);
  first.dispose();

  // A remount reuses the session; a fresh mount skips it.
  const again = mount({ kind: "reader", cacheKey: "reader-a" });
  expect(again.launches).toBe(0);
  expect(guests[1]!.src).toBe(`${origin}/s/view-r/`);
  again.dispose();
  const fresh = mount({ kind: "reader", cacheKey: "reader-a", fresh: true, launch: async () => ({ url: `${origin}/s/view-two/` }) });
  await tick();
  expect(guests[2]!.src).toBe(`${origin}/s/view-two/`);
  fresh.dispose();
});

test("a saved reader session survives a failed navigation without automatic reauthorization", async () => {
  const sessions: Array<string | undefined> = [];
  const view = mount({ kind: "reader", cacheKey: "reader-b", saved: `${origin}/s/old/`, onSession: url => sessions.push(url), retryDelaysMs: [500] });
  guests[0]!.navigate(`${origin}/s/old/`, 401);
  expect(sessions).toEqual([]);
  await Bun.sleep(550);
  expect(guests[1]!.src).toBe(`${origin}/s/old/`);
  expect(view.launches).toBe(0);
  guests[1]!.ready(`${origin}/s/old/`);
  expect(sessions).toEqual([`${origin}/s/old/`]);
  view.dispose();
});

test("reader and Folio launches are not interchangeable", async () => {
  for (const [kind, url] of [
    ["reader", `${origin}/r/view-x/`],
    ["reader", `${origin}/s/view-x/?surface=tab`],
    ["reader", `${origin}/s/view-x/?other=1`],
    ["folio", `${origin}/s/view-x/`],
    ["folio", `${origin}/r/view-x/?surface=panel`],
    ["folio", `${origin}/r/view-x/#plan`],
  ] as const) {
    const view = mount({ kind, cacheKey: `${kind}:${url}`, launch: async () => ({ url }) });
    await tick();
    expect(view.states.at(-1)).toBe("failed");
    view.dispose();
  }
  const reader = mount({ kind: "reader", cacheKey: "reader-c", launch: async () => ({ url: `${origin}/s/view-x/` }) });
  await tick();
  guests.at(-1)!.ready(`${origin}/r/folio-view/`);
  expect(reader.states.at(-1)).toBe("failed");
});

test("each attachment registers the guest with Paseo's browser bridge under one stable ID", async () => {
  const registrations: Array<{ browserId: string; workspaceId: string; webContentsId: number; partition: string }> = [];
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { paseoDesktop: { browser: { registerAttachedBrowser: async (input: any) => { registrations.push(input); } } } } });
  try {
    const reader = mount({ kind: "reader", cacheKey: "reader-shortcuts", workspaceId: "w1", serverId: "srv-1", launch: async () => ({ url: `${origin}/s/view-x/` }) });
    await tick();
    const guest = guests.at(-1)!;
    guest.emit("did-attach");
    guest.webContentsId = 41;
    guest.emit("did-attach");
    expect(registrations).toHaveLength(2);
    // Paseo 0.19 refuses a registration that doesn't name the guest's own partition, and 0.20 one without the panel's host.
    expect(registrations[0]).toMatchObject({ workspaceId: "w1", webContentsId: 40, partition: "persist:paseo-browser", serverId: "srv-1" });
    expect(guest.attributes).toContainEqual(["partition", registrations[0]!.partition]);
    // Paseo's automation RPC rejects our former prefixed IDs; UUID v4 is accepted.
    expect(registrations[0]!.browserId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(registrations[1]).toEqual({ ...registrations[0]!, webContentsId: 41 });
    reader.dispose();
    guest.emit("did-attach");
    expect(registrations).toHaveLength(2);

    // No workspace, no registration; a missing bridge is not an error.
    const folio = mount({ cacheKey: "folio-shortcuts", serverId: "srv-1" });
    await tick();
    guests.at(-1)!.emit("did-attach");
    expect(registrations).toHaveLength(2);
    folio.dispose();
    Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
    const bare = mount({ cacheKey: "folio-bare", workspaceId: "w1" });
    await tick();
    guests.at(-1)!.emit("did-attach");
    guests.at(-1)!.ready();
    expect(bare.states.at(-1)).toBe("ready");
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("a registration Paseo refuses is reported once in the plugin's console, and the view still loads", async () => {
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { paseoDesktop: { browser: { registerAttachedBrowser: async () => { throw new Error("Invalid attached browser registration"); } } } } });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const key of ["refused-1", "refused-2"]) {
      const view = mount({ kind: "reader", cacheKey: key, workspaceId: "w1", serverId: "srv-1", launch: async () => ({ url: `${origin}/s/view-${key}/` }) });
      await tick();
      guests.at(-1)!.emit("did-attach");
      await tick();
      guests.at(-1)!.ready(`${origin}/s/view-${key}/`);
      expect(view.states.at(-1)).toBe("ready");
      view.dispose();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]!.join(" "))).toContain("Invalid attached browser registration");
  } finally {
    warn.mockRestore();
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
  }
});


test("validated guests are told only whether they are shown; Folio changes reach the page over its own socket", async () => {
  setState({ connection: { generation: "g", tetherPath: "tether", profile: "main" }, folioRevision: 1, status: { connected: true, tether: "daemon", error: null } });
  const view = mount();
  try {
    await tick();
    const guest = guests[0]!;
    expect(guest.scripts).toHaveLength(0);
    guest.ready();
    expect(guest.scripts).toHaveLength(1);
    expect(guest.scripts[0]).toContain('"visible":true');
    expect(guest.scripts[0]).not.toContain('folioRevision');
    setState({ query: "unrelated UI state" });
    setState({ folioRevision: 2 });
    expect(guest.scripts).toHaveLength(1);
    // A navigation loads a new page, which is told again once ready.
    guest.emit("did-start-navigation", { isMainFrame: true });
    guest.ready();
    expect(guest.scripts).toHaveLength(2);
    view.dispose();
    setState({ folioRevision: 3 });
    expect(guest.scripts).toHaveLength(2);
  } finally { view.dispose(); disconnect(); }
});

test("direct reader handles retry a daemon outage without requesting a replacement launch", async () => {
  const url = `${origin}/s/durable-reader/?surface=panel&themeClient=12345678-1234-1234-1234-123456789abc`;
  const final = `${origin}/s/durable-reader/`;
  let launches = 0;
  const view = mount({ kind: "reader", launch: async () => { launches++; return { url }; }, retryDelaysMs: [500] });
  await tick();
  expect(guests[0]!.src).toBe(url);
  guests[0]!.emit("did-fail-load", { isMainFrame: true, errorCode: -102 });
  await Bun.sleep(550);
  expect(guests[1]!.src).toBe(url); expect(launches).toBe(1);
  guests[1]!.ready(final);
  expect(view.states.at(-1)).toBe("ready");
  view.dispose();
  const restored = mount({ kind: "reader" }); await tick();
  expect(guests.at(-1)!.src).toBe(final); expect(restored.launches).toBe(0);
});

test("direct reader and Folio handles accept theme decoration", () => {
  for (const path of ["/s/reader/", "/r/folio/"]) {
    const result = new URL(themedLaunch(origin + path));
    expect(result.pathname).toBe(path); expect(result.searchParams.has("themeClient")).toBe(true);
  }
});

// Paseo on Linux, or a Tether older than the plugin, still sends one-use ticket URLs.
test("a ticket URL is refused by the reader panel's and the Folio's launch check, and is not opened or retried", async () => {
  const views: Array<{ states: FolioViewState[]; launches: () => number }> = [];
  for (const [kind, url] of [
    ["reader", `${origin}/launch?ticket=one-use`],
    ["reader", `${origin}/launch?ticket=one-use&surface=panel`],
    ["reader", `${origin}/s/view-a/?ticket=one-use`],
    ["folio", `${origin}/recents/launch?ticket=one-use`],
    ["folio", `${origin}/recents/launch?ticket=one-use&embedded=1`],
    ["folio", `${origin}/recents/launch`],
    ["folio", `${origin}/r/view-a/?ticket=one-use`],
  ] as const) {
    expect(() => themedLaunch(url)).toThrow(RefusedLaunch);
    // As the panels launch, through the theme check; and with the URL as given.
    for (const checked of [true, false]) {
      let launches = 0;
      const view = mount({ kind, cacheKey: `${kind}:${url}:${checked}`, launch: async () => { launches++; return { url: checked ? themedLaunch(url) : url }; } });
      views.push({ states: view.states, launches: () => launches });
    }
  }
  await tick();
  for (const view of views) expect(view.states).toEqual(["loading", "refused"]);
  await Bun.sleep(600);
  for (const view of views) { expect(view.launches()).toBe(1); expect(view.states).toEqual(["loading", "refused"]); }
  expect(guests).toHaveLength(0);
});

test("a failed load retries on its own while showing that it is loading, then stops at the bound and shows the failure", async () => {
  const view = mount({ cacheKey: "bounded", retryDelaysMs: [1, 2], launch: async () => { throw new Error("Tether didn't answer"); } });
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(view.states).toEqual(["loading", "loading", "loading", "loading", "loading", "failed"]);
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(view.states.at(-1)).toBe("failed");
  expect(view.states).toHaveLength(6);
  view.dispose();
});

test("a load that keeps failing asks why Tether can't be reached, and each cause has its state", async () => {
  const expected = { quit: "quit", unresponsive: "unresponsive", unknown: "waiting", running: "failed" } as const;
  for (const [cause, state] of Object.entries(expected)) {
    const asked: string[] = [];
    const view = mount({ cacheKey: `cause-${cause}`, launch: async () => { throw new Error("Tether didn't answer"); },
      service: async action => { asked.push(action); return cause as keyof typeof expected; } });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(view.states.at(-1)).toBe(state);
    expect(asked).toEqual(["status"]);
    view.dispose();
  }
});

test("a status check that fails reads as can't tell, so the view waits", async () => {
  const view = mount({ cacheKey: "cause-throws", launch: async () => { throw new Error("Tether didn't answer"); }, service: async () => { throw new Error("plugin gone"); } });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(view.states.at(-1)).toBe("waiting");
  view.dispose();
});
