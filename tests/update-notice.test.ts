import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { mountUpdateNotice } from "../src/web/update-notice";

function page(withPackageButton = false) {
  const dom = new JSDOM('<p id="notice" hidden></p><button id="menu-check" hidden>Check for updates</button><button id="package" hidden aria-expanded="false">Update Available</button>', { runScripts: "outside-only", url: "http://127.0.0.1/r/test/", pretendToBeVisual: true });
  const requests: { endpoint: string; body: unknown }[] = [];
  const reads: string[] = [];
  let state: unknown = { available: { tag: "v0.2.0", version: "0.2.0", notes: "https://github.com/hartphoenix/tether/releases/tag/v0.2.0" } };
  let offline = false;
  Object.defineProperty(dom.window, "setInterval", { value: () => 0 });
  Object.defineProperty(dom.window, "fetch", { value: async (endpoint: string, init?: RequestInit) => {
    reads.push(endpoint);
    if (offline) throw new Error("Offline");
    if (init?.body) {
      requests.push({ endpoint, body: JSON.parse(String(init.body)) });
      if (endpoint.endsWith("/install")) state = { installing: true };
      if (endpoint.endsWith("/dismiss")) state = { ...(state as object), available: null };
      if (endpoint.endsWith("/check")) return Response.json(state);
      return Response.json({ ok: true });
    }
    return Response.json(state);
  } });
  const mounted = dom.window.eval(`(${mountUpdateNotice.toString()})(document.querySelector('#notice'),'./api',undefined,undefined,true,document.querySelector('#menu-check'),${withPackageButton ? "document.querySelector('#package')" : "undefined"})`) as ReturnType<typeof mountUpdateNotice>;
  // The status the service sends when the view connects.
  mounted.receive(state);
  return { dom, requests, reads, dispose: mounted.dispose, notice: dom.window.document.querySelector<HTMLElement>("#notice")!, offline: () => { offline = true; }, state: (value: unknown) => { state = value; },
    /** The service sends a status, as it does when the view connects or the status changes. */
    refresh: () => mounted.receive(state) };
}

test("update notice offers notes, immediate install, and persistent dismissal action", async () => {
  const p = page(); await Bun.sleep(0);
  expect(p.notice.textContent).toBe("Tether update available: version 0.2.0. Release Notes | Install | Dismiss");
  expect(p.notice.hidden).toBe(false);
  expect(p.notice.querySelector("a")!.href).toBe("https://github.com/hartphoenix/tether/releases/tag/v0.2.0");
  expect(p.notice.querySelector("a")!.rel).toContain("noreferrer");
  p.notice.querySelectorAll("button")[1]!.click(); await Bun.sleep(0);
  expect(p.requests).toEqual([{ endpoint: "./api/updates/dismiss", body: { tag: "v0.2.0" } }]);
  expect(p.notice.hidden).toBe(true);
  p.dom.window.close();
  const q = page(); await Bun.sleep(0);
  q.notice.querySelector("button")!.click(); await Bun.sleep(0);
  expect(q.requests).toEqual([{ endpoint: "./api/updates/install", body: { tag: "v0.2.0" } }]);
  expect(q.notice.textContent).toBe("Installing Tether update…");
  expect(q.notice.querySelector("button")).toBeNull();
  q.dom.window.close();
});

test("status arrives without requests, no update stays hidden, failed install remains retryable", async () => {
  const p = page(); await Bun.sleep(0);
  p.state({ managed: true, available: null }); p.refresh(); await Bun.sleep(0);
  expect(p.notice.hidden).toBe(true);
  expect(p.reads).toEqual([]);
  p.dom.window.close();
  const q = page(); await Bun.sleep(0);
  q.state({ available: { tag: "v0.2.0", version: "0.2.0", notes: "https://github.com/hartphoenix/tether/releases/tag/v0.2.0" }, failed: true });
  q.refresh(); await Bun.sleep(0);
  expect(q.notice.textContent).toStartWith("Update failed. Tether update available:");
  expect(q.notice.querySelector("button")!.disabled).toBe(false);
  q.dom.window.close();
});

async function fixture(beforeInstall?: () => Promise<void>) {
  const dom = new JSDOM('<aside id="notice"></aside>', { url: "http://127.0.0.1:8420/s/view/", pretendToBeVisual: true, runScripts: "outside-only" });
  const calls: string[] = [], errors: string[] = [];
  const state = { managed: true, available: { version: "0.2.0", tag: "v0.2.0", notes: "https://github.com/hartphoenix/tether/releases/tag/v0.2.0" }, installing: false, failed: false };
  Object.assign(dom.window, { beforeInstall, report: (message: string) => errors.push(message), setInterval: () => 0,
    fetch: async (path: string) => { calls.push(path); return Response.json(state); } });
  const notice = dom.window.eval(`(${mountUpdateNotice.toString()})(document.querySelector('#notice'), '/s/view/api', report, beforeInstall, false)`) as ReturnType<typeof mountUpdateNotice>;
  notice.receive(state);
  const settle = () => new Promise(resolve => setTimeout(resolve, 10)); await settle();
  return { dom, calls, errors, settle, button: (label: string) => [...dom.window.document.querySelectorAll("button")].find(button => button.textContent === label)! };
}

test("reader update notices open release notes in a new tab without a check action", async () => {
  const f = await fixture();
  try {
    expect(f.dom.window.document.querySelector("a")?.rel).toBe("noopener noreferrer");
    expect(f.dom.window.document.querySelector("a")?.target).toBe("_blank");
    expect(f.button("Check for updates")).toBeUndefined();
  } finally { f.dom.window.close(); }
});

test("reader update does not start when its draft cannot be persisted", async () => {
  const f = await fixture(async () => { throw new Error("offline"); });
  try {
    f.button("Install").click(); await f.settle();
    expect(f.calls).not.toContain("/s/view/api/updates/install");
    expect(f.errors).toHaveLength(1);
  } finally { f.dom.window.close(); }
});

test("reader update waits for draft persistence before asking the daemon to install", async () => {
  let ready!: () => void;
  const pending = new Promise<void>(resolve => { ready = resolve; });
  const f = await fixture(() => pending);
  try {
    f.button("Install").click(); await f.settle();
    expect(f.calls).not.toContain("/s/view/api/updates/install");
    ready(); await f.settle();
    expect(f.calls).toContain("/s/view/api/updates/install");
  } finally { f.dom.window.close(); }
});

test("Folio menu checks package updates while the idle notification stays hidden", async () => {
  const p = page(); await Bun.sleep(0);
  try {
    const menu = p.dom.window.document.querySelector<HTMLButtonElement>("#menu-check")!;
    p.state({ managed: true, available: null }); p.refresh(); await Bun.sleep(0);
    expect(p.notice.hidden).toBe(true);
    expect(menu.hidden).toBe(false);
    menu.click(); await Bun.sleep(0);
    expect(p.requests).toContainEqual({ endpoint: "./api/updates/check", body: {} });
    p.state({ managed: false, available: null }); p.refresh(); await Bun.sleep(0);
    expect(menu.hidden).toBe(true);
    expect(p.notice.hidden).toBe(true);
  } finally { p.dom.window.close(); }
});

test("package trigger opens update controls and hides when the update is dismissed", async () => {
  const p = page(true); await Bun.sleep(0);
  try {
    const trigger = p.dom.window.document.querySelector<HTMLButtonElement>("#package")!;
    expect(trigger.hidden).toBe(false);
    expect(p.notice.hidden).toBe(true);
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(p.notice.hidden).toBe(false);
    p.dom.window.document.dispatchEvent(new p.dom.window.KeyboardEvent("keydown", { key: "Escape" }));
    expect(p.notice.hidden).toBe(true);
    expect(p.dom.window.document.activeElement === trigger).toBe(true);
    trigger.click();
    p.dom.window.document.body.dispatchEvent(new p.dom.window.Event("pointerdown", { bubbles: true }));
    expect(p.notice.hidden).toBe(true);
    trigger.click();
    [...p.notice.querySelectorAll("button")].find(button => button.textContent === "Dismiss")!.click();
    await Bun.sleep(0);
    expect(trigger.hidden).toBe(true);
    expect(p.notice.hidden).toBe(true);
  } finally { p.dom.window.close(); }
});

test("a manual check always reports progress and its result", async () => {
  const p = page(); await Bun.sleep(0);
  try {
    const menu = p.dom.window.document.querySelector<HTMLButtonElement>("#menu-check")!;
    p.state({ managed: true, available: null, version: "0.1.1" }); p.refresh(); await Bun.sleep(0);
    menu.click();
    expect(p.notice.textContent).toBe("Checking for updates…");
    await Bun.sleep(0);
    expect(p.notice.textContent).toBe("Tether 0.1.1 is up to date. OK");
    p.state({ managed: true, available: null, unavailableReason: "This installation has no update trust root." });
    menu.click(); await Bun.sleep(0);
    expect(p.notice.textContent).toStartWith("Tether can't check for updates on this installation. This installation has no update trust root.");
    p.offline(); menu.click(); await Bun.sleep(0);
    expect(p.notice.textContent).toBe("Couldn't reach Tether to check for updates. Run tether to reconnect. Try again | Dismiss");
  } finally { p.dom.window.close(); }
});

test("an unavailable update channel stays quiet until the user checks", async () => {
  const p = page(); await Bun.sleep(0);
  p.state({ managed: true, available: null, unavailableReason: "This installation has no update trust root." }); p.refresh(); await Bun.sleep(0);
  expect(p.notice.hidden).toBe(true);
  p.dom.window.close();
});

test("prolonged failure offers a check that replaces the notice with its result", async () => {
  const p = page(); await Bun.sleep(0);
  try {
    p.state({ managed: true, available: null, checkFailed: true, prolongedFailure: true, checkError: "Tether couldn't reach the update server." });
    p.refresh(); await Bun.sleep(0);
    expect(p.notice.textContent).toBe("Tether hasn't been able to check for updates for two days. Tether couldn't reach the update server. Check now | Dismiss");
    p.state({ managed: true, available: null, version: "0.1.1" });
    [...p.notice.querySelectorAll("button")].find(button => button.textContent === "Check now")!.click();
    expect(p.notice.textContent).toBe("Checking for updates…");
    await Bun.sleep(0);
    expect(p.requests).toContainEqual({ endpoint: "./api/updates/check", body: {} });
    expect(p.notice.textContent).toBe("Tether 0.1.1 is up to date. OK");
    p.state({ managed: true, available: null, checkFailed: true, prolongedFailure: true, checkError: "Offline." }); p.refresh(); await Bun.sleep(0);
    [...p.notice.querySelectorAll("button")].find(button => button.textContent === "Dismiss")!.click();
    expect(p.notice.hidden).toBe(true);
    p.refresh(); await Bun.sleep(0);
    expect(p.notice.hidden).toBe(true);
  } finally { p.dom.window.close(); }
});

test("a manual check during another is queued, not dropped", async () => {
  const p = page(); await Bun.sleep(0);
  try {
    p.state({ managed: true, available: null, version: "0.1.1" });
    const menu = p.dom.window.document.querySelector<HTMLButtonElement>("#menu-check")!;
    menu.click(); menu.click();
    expect(p.notice.textContent).toBe("Checking for updates…");
    await Bun.sleep(10);
    expect(p.requests.filter(request => request.endpoint === "./api/updates/check")).toHaveLength(2);
    expect(p.notice.textContent).toBe("Tether 0.1.1 is up to date. OK");
  } finally { p.dom.window.close(); }
});

test("an install waits for the service's status: the restarted service's answer ends it", async () => {
  const p = page(); await Bun.sleep(0);
  try {
    [...p.notice.querySelectorAll("button")].find(button => button.textContent === "Install")!.click(); await Bun.sleep(0);
    expect(p.notice.textContent).toBe("Installing Tether update…");
    p.state({ managed: true, installing: true, available: null }); p.refresh();
    expect(p.notice.textContent).toBe("Installing Tether update…");
    p.state({ managed: true, available: { tag: "v0.2.0", version: "0.2.0", notes: "https://github.com/hartphoenix/tether/releases/tag/v0.2.0" }, failed: true }); p.refresh();
    expect(p.notice.textContent).toStartWith("Update failed. Tether update available:");
    expect(p.reads.filter(read => !read.endsWith("/install"))).toEqual([]);
  } finally { p.dom.window.close(); }
});

test("pending release notes are requested once per view", async () => {
  const p = page(); await Bun.sleep(0);
  p.state({ managed: true, available: null, releaseNotesPending: true });
  p.refresh(); await Bun.sleep(0); p.refresh(); await Bun.sleep(0);
  try { expect(p.requests.filter(request => request.endpoint === "./api/updates/release-notes/open")).toEqual([{ endpoint: "./api/updates/release-notes/open", body: {} }]); }
  finally { p.dom.window.close(); }
});

test("an unmounted update notice ignores status and checks", async () => {
  const p = page(true); await Bun.sleep(0);
  p.dispose();
  const reads = p.reads.length, text = p.notice.textContent;
  p.state({ managed: true, available: null, releaseNotesPending: true }); p.refresh();
  p.dom.window.document.querySelector<HTMLButtonElement>("#menu-check")!.click();
  await Bun.sleep(0);
  expect(p.reads.length).toBe(reads);
  expect(p.notice.textContent).toBe(text);
  p.dom.window.close();
});
