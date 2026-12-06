import { mountFolioPage } from "./folio-client";
import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { folioHtml, folioTheme, type FolioPageOptions } from "../src/web/folio-page";
import { FOLIO_SLOW_MESSAGE } from "../src/shared/errors";

function runPage(snapshot: Record<string, unknown>, savedView?: string, settingsOnly = false, hostState?: { visible: boolean; folioRevision?: string }, options: FolioPageOptions = {}) {
  const html = folioHtml({ pickerAvailable: true, settingsOnly, ...options });
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true, url: "http://127.0.0.1/r/test/" });
  Object.defineProperty(dom.window.HTMLDialogElement.prototype, "showModal", { configurable: true, value: function(this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(dom.window.HTMLDialogElement.prototype, "close", { value: function(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new dom.window.Event("close")); } });
  if (savedView !== undefined) dom.window.localStorage.setItem("tether.folio.view.v1", savedView);
  const withIds = (value: Record<string, unknown>): Record<string, unknown> => ({ ...value, files: (value.files as Array<Record<string, unknown>>).map(file => ({ ...file, id: file.id ?? file.path })) });
  let currentSnapshot = withIds(snapshot);
  const reads: string[] = [];
  (dom.window as any).__tetherHostState = hostState;
  const requests: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
  let currentTheme: Record<string, unknown> = folioTheme({});
  Object.defineProperty(dom.window, "setInterval", { value: () => 0 });
  /** Stands in for the Folio's event socket: it opens unless refused, and the test sends what the service would. */
  const sockets: FakeSocket[] = [];
  let refuseSockets = false;
  class FakeSocket {
    onopen?: () => void; onmessage?: (message: { data: string }) => void; onclose?: () => void;
    open = false;
    constructor(readonly url: string) {
      sockets.push(this);
      reads.push("events");
      dom.window.setTimeout(() => {
        if (refuseSockets) { this.onclose?.(); return; }
        this.open = true; this.onopen?.();
        this.deliver({ type: "folio", snapshot: currentSnapshot }); this.deliver({ type: "preferences", preferences: currentTheme });
      }, 0);
    }
    deliver(event: unknown) { if (this.open) this.onmessage?.({ data: JSON.stringify(event) }); }
    close() { if (!this.open) return; this.open = false; this.onclose?.(); }
  }
  Object.defineProperty(dom.window, "WebSocket", { value: FakeSocket });
  const send = async (event: unknown) => { await Bun.sleep(5); for (const socket of sockets) socket.deliver(event); await Bun.sleep(0); };
  Object.defineProperty(dom.window, "fetch", { configurable: true, value: async (input: string | URL, init?: RequestInit) => {
    const endpoint = String(input).split("/api/")[1] ?? "";
    reads.push(endpoint);
    if (endpoint === "events") return new Response(null, { status: 426 });
    if (endpoint === "snapshot") return Response.json({ ...currentSnapshot, preferences: currentTheme });
    if (endpoint === "preferences") return Response.json(currentTheme);
    if (init?.body) requests.push({ endpoint, body: JSON.parse(String(init.body)) });
    if (endpoint === "filters") {
      const body = JSON.parse(String(init?.body));
      const filters = ((currentSnapshot.filters ?? []) as Array<{ text: string; active: boolean }>).map(item => ({ ...item }));
      const index = filters.findIndex(item => item.text.toLowerCase() === body.text.toLowerCase());
      if (body.action === "delete") { if (index >= 0) filters.splice(index, 1); }
      else if (index >= 0) filters[index]!.active = body.action === "save" ? true : body.active;
      else filters.push({ text: body.text, active: true });
      currentSnapshot = { ...currentSnapshot, sequence: Number(currentSnapshot.sequence) + 1, filters };
      return Response.json(currentSnapshot);
    }
    if (endpoint === "action" && JSON.parse(String(init?.body)).action === "candidates") return Response.json({ candidates: [] });
    return Response.json({ ok: true });
  } });
  mountFolioPage(dom);
  /** The service sends the Folio's files, as after a change or when the Folio connects. */
  const refresh = async (value?: Record<string, unknown>) => {
    if (value) currentSnapshot = withIds(value);
    await send({ type: "folio", snapshot: currentSnapshot });
  };
  return { dom, html, requests, reads, refresh, sockets, refuse: (value: boolean) => { refuseSockets = value; },
    theme: async (value: Record<string, unknown>) => { currentTheme = value; await send({ type: "preferences", preferences: value }); } };
}

test("Folio retains the original recovery dialog if refreshing after an action failure disconnects", async () => {
  const file = { id: "notes", path: "/notes.md", name: "Notes", view: "active", hasConversation: true };
  const { dom } = runPage({ sequence: 1, files: [file] });
  await Bun.sleep(0);
  Object.defineProperty(dom.window, "fetch", { value: async (input: string) => {
    if (String(input).endsWith("snapshot")) throw new Error("offline");
    return Response.json({ error: { code: "conversation_present", message: "This file now has a conversation." } }, { status: 409 });
  } });
  dom.window.document.querySelector<HTMLButtonElement>(".file")!.click();
  await Bun.sleep(0);
  expect(dom.window.document.querySelector("#recovery-message")?.textContent).toBe("This file now has a conversation.");
  expect(dom.window.document.querySelector("#recovery-dialog")?.classList.contains("open")).toBe(true);
  dom.window.close();
});

test("a Folio refused access stops reconnecting and disables actions", async () => {
  const snapshot = { sequence: 1, files: [] };
  const page = runPage(snapshot);
  const { dom } = page;
  await Bun.sleep(10);
  Object.defineProperty(dom.window, "fetch", { value: async (input: string) =>
    String(input).endsWith("events") ? new Response(null, { status: 401 }) : Response.json(snapshot) });
  page.refuse(true);
  // The service drops the socket; the Folio connects again and is refused.
  page.sockets.at(-1)!.close();
  await Bun.sleep(700);
  expect(dom.window.document.querySelector("#freshness")?.textContent).toContain("no longer has access");
  expect(dom.window.document.querySelector<HTMLButtonElement>("#add")!.disabled).toBe(true);
  const attempts = page.sockets.length;
  await Bun.sleep(1200);
  expect(page.sockets.length).toBe(attempts);
  dom.window.close();
});

test("renders Folio Active and Archive views with organization controls", async () => {
  const files = [
    { id: "one", path: "/Users/hart/code/repo/one.md", name: "one.md", directory: "/Users/hart/code/repo", repository: "/Users/hart/code/repo", view: "active", pinned: true, missing: false, needsAttention: true, addedAt: 1, openedAt: 5, modifiedAt: 4, activityAt: 3, fileCreatedAt: 2, archivedAt: null, expiresAt: null, createdAt: 5 },
    { id: "two", path: "/Users/hart/notes/two.md", name: "two.md", directory: "/Users/hart/notes", repository: null, view: "archive", pinned: false, missing: true, needsAttention: false, addedAt: 1, openedAt: 2, modifiedAt: null, activityAt: null, fileCreatedAt: null, archivedAt: 3, expiresAt: 4, createdAt: 2 },
  ];
  const { dom, html, requests } = runPage({ sequence: 1, files, retention: { mode: "days", days: 30 } });
  await Bun.sleep(0);

  expect(html).toContain("<title>Tether Folio</title>");
  expect(dom.window.document.body.textContent).toContain("Export with annotations");
  expect(dom.window.document.body.textContent).toContain("Restart service");
  expect(dom.window.document.querySelector("#app-menu")?.textContent).not.toContain("Getting started");
  expect(dom.window.document.querySelector("#clear-unpinned")).toBeNull();
  expect([...dom.window.document.querySelectorAll(".name")].map((node) => node.textContent)).toEqual(["one.md"]);
  expect(dom.window.document.querySelector(".attention")?.textContent).toBe("1");

  const menu = dom.window.document.querySelector<HTMLButtonElement>(".file")!;
  menu.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
  expect(dom.window.document.querySelector<HTMLButtonElement>("[data-pin]")?.dataset.action).toBe("unpin");
  dom.window.document.body.click();
  menu.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
  expect(dom.window.document.querySelector<HTMLButtonElement>("[data-pin]")?.dataset.action).toBe("unpin");

  dom.window.document.querySelector<HTMLButtonElement>('[data-view="archive"]')!.click();
  expect([...dom.window.document.querySelectorAll(".name")].map((node) => node.textContent)).toEqual(["two.md"]);
  // A lost file keeps its saved path under its title; the mark says the file is gone.
  expect(dom.window.document.querySelector(".file.lost .lost-mark")?.getAttribute("aria-label")).toBe("File not found");
  expect(dom.window.document.querySelector(".file.lost .file-path")?.textContent).toBe("~/notes/two.md");
  expect(dom.window.document.querySelector("#missing")).toBeNull();
  expect(dom.window.document.querySelector('[data-action="start-fresh"]')).toBeNull();
  expect(dom.window.document.querySelector("#attention")?.textContent).toBe("Open threads");
  dom.window.document.querySelector<HTMLButtonElement>(".file.missing")!.click();
  await Bun.sleep(0);
  expect(dom.window.document.querySelector("#recovery-dialog.open")).not.toBeNull();
  // Opening a lost file asks only for its candidates; nothing relinks until one is chosen.
  expect(requests.map(request => request.body.action)).toEqual(["candidates"]);

  dom.window.document.querySelector<HTMLSelectElement>("#group")!.value = "directory";
  dom.window.document.querySelector("#group")!.dispatchEvent(new dom.window.Event("change"));
  expect(dom.window.document.querySelector(".group")?.textContent).toBe("~/notes");
});

test("accepts a lower snapshot sequence after the daemon instance changes", async () => {
  const active = { id: "one", path: "/tmp/one.md", name: "one.md", directory: "/tmp", repository: null, view: "active", pinned: false, missing: false, needsAttention: false, addedAt: 1, openedAt: 2, modifiedAt: 2, activityAt: null, fileCreatedAt: 1, archivedAt: null, expiresAt: null, createdAt: 2 };
  const archived = { ...active, id: "two", path: "/tmp/two.md", name: "two.md", view: "archive", archivedAt: 3 };
  const { dom, refresh } = runPage({ instanceId: "old", sequence: 100, files: [active], retention: { mode: "days", days: 30 } });
  await Bun.sleep(0);
  await refresh({ instanceId: "new", sequence: 1, files: [archived], retention: { mode: "days", days: 30 } });
  dom.window.document.querySelector<HTMLButtonElement>('[data-view="archive"]')!.click();
  expect(dom.window.document.querySelector(".name")?.textContent).toBe("two.md");
});

test("confirms immediate-retention clearing before sending the mutation", async () => {
  const file = { id: "one", path: "/tmp/one.md", name: "one.md", directory: "/tmp", repository: null, view: "active", pinned: false, missing: false, needsAttention: false, addedAt: 1, openedAt: 2, modifiedAt: 2, activityAt: null, fileCreatedAt: 1, archivedAt: null, expiresAt: null, createdAt: 2 };
  const { dom, requests } = runPage({ sequence: 1, files: [file], retention: { mode: "immediate" } });
  await Bun.sleep(0);
  dom.window.document.querySelector<HTMLButtonElement>(".file")!.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
  dom.window.document.querySelector<HTMLButtonElement>('[data-action="archive"]')!.click();
  expect(dom.window.document.querySelector("#confirm-dialog")?.classList.contains("open")).toBe(true);
  expect(requests).toEqual([]);
  dom.window.document.querySelector<HTMLButtonElement>("#confirm-action")!.click();
  await Bun.sleep(0);
  expect(requests).toContainEqual({ endpoint: "action", body: { documentId: "one", action: "archive", confirmed: true } });
});

test("standalone page is rendered by the bundle with no inline behavior", () => {
  const html = folioHtml({ pickFiles: false, importPackages: false, exportPackages: false, serviceControls: false });
  expect(html).toContain('"pickFiles":false');
  expect(html).toContain('"serviceControls":false');
  const dom = new JSDOM(html);
  expect(dom.window.document.querySelector("#list")).toBeNull();
  expect(dom.window.document.querySelector('script[type="module"]')?.getAttribute("src")).toBe("/assets/folio.js");
  expect([...dom.window.document.scripts].filter(script => script.type !== "application/json").every(script => !script.textContent?.trim())).toBe(true);
  dom.window.close();
});

test("module hides unavailable native, import, export and service actions", async () => {
  const { dom } = runPage({ sequence: 1, files: [{ id: "one", path: "/one.md", name: "One", view: "active" }] }, undefined, false, undefined,
    { pickFiles: false, importPackages: false, exportPackages: false, locateFiles: false, revealFiles: false, serviceControls: false });
  await Bun.sleep(0);
  const doc = dom.window.document;
  doc.querySelector<HTMLButtonElement>(".file")!.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
  for (const selector of ['#add', '[data-action="export"]', '[data-action="locate"]', '[data-action="reveal"]', '[data-app-action="import"]', '[data-app-action="restart"]', '[data-app-action="quit"]']) {
    expect(doc.querySelector<HTMLElement>(selector)?.hidden).toBe(true);
  }
  dom.window.close();
});

test("groups before sorting, keeps paths in hover text, and supports keyboard context menus", async () => {
  const base = { view: "active", pinned: false, missing: false, needsAttention: true, attentionCount: 3 };
  const files = [
    { ...base, path: "/b/a.md", directory: "/b", repository: "/b", name: "Newest B", openedAt: 9 },
    { ...base, path: "/a/a.md", directory: "/a", repository: "/a", name: "Middle A", openedAt: 8 },
    { ...base, path: "/b/b.md", directory: "/b", repository: "/b", name: "Older B", openedAt: 7 },
  ];
  const { dom } = runPage({ sequence: 1, files });
  await Bun.sleep(0);
  const doc = dom.window.document;
  for (const grouping of ["directory", "repository"]) {
    const group = doc.querySelector<HTMLSelectElement>("#group")!;
    group.value = grouping;
    group.dispatchEvent(new dom.window.Event("change"));
    expect([...doc.querySelectorAll(".group")].map(x => x.textContent)).toEqual(["/a", "/b"]);
    expect([...doc.querySelectorAll(".name")].map(x => x.textContent)).toEqual(["Middle A", "Newest B", "Older B"]);
  }
  expect(doc.querySelector(".row-menu")).toBeNull();
  expect(doc.querySelector(".dir")).toBeNull();
  expect(doc.querySelector(".attention")?.textContent).toBe("3");
  const card = doc.querySelector<HTMLButtonElement>(".file")!;
  expect(card.hasAttribute("title")).toBe(false);
  expect(card.querySelector(".file-path")?.textContent).toBe("/a/a.md");
  card.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
  expect(doc.querySelector("#row-menu")?.classList.contains("open")).toBe(true);
  expect(doc.activeElement).toBe(doc.querySelector("[data-pin]"));
  expect(doc.querySelector("details")?.open).toBe(false);
  dom.window.close();
});

test("restores sorting, grouping, and an active filter across reloads", async () => {
  const snapshot = { sequence: 1, files: [
    { path: "/a/one.md", directory: "/a", name: "One", view: "active", openedAt: 1 },
    { path: "/b/two.md", directory: "/b", name: "Two", view: "active", openedAt: 2 },
  ] };
  const first = runPage(snapshot);
  await Bun.sleep(0);
  const doc = first.dom.window.document;
  for (const [id, value, event] of [["sort", "name", "change"], ["group", "directory", "change"], ["filter", "Two", "input"]]) {
    doc.querySelector<HTMLInputElement>("#" + id)!.value = value!;
    doc.querySelector("#" + id)!.dispatchEvent(new first.dom.window.Event(event!));
  }
  const saved = first.dom.window.localStorage.getItem("tether.folio.view.v1")!;
  first.dom.window.close();
  const second = runPage(snapshot, saved);
  await Bun.sleep(0);
  const restored = second.dom.window.document;
  expect(restored.querySelector<HTMLSelectElement>("#sort")!.value).toBe("name");
  expect(restored.querySelector<HTMLSelectElement>("#group")!.value).toBe("directory");
  const filter = restored.querySelector<HTMLInputElement>("#filter")!;
  expect(filter.value).toBe("Two");
  expect(filter.classList.contains("has-filter")).toBe(true);
  expect([...restored.querySelectorAll(".name")].map(node => node.textContent)).toEqual(["Two"]);
  filter.value = "";
  filter.dispatchEvent(new second.dom.window.Event("input"));
  expect(filter.classList.contains("has-filter")).toBe(false);
  expect(restored.querySelectorAll(".file").length).toBe(2);
  second.dom.window.close();
});

test("ignores corrupt or obsolete saved view choices", async () => {
  for (const saved of ["bad json", "null", '{"sort":"obsolete","group":"obsolete","filter":42}']) {
    const { dom } = runPage({ sequence: 1, files: [] }, saved);
    await Bun.sleep(0);
    expect(dom.window.document.querySelector<HTMLSelectElement>("#sort")!.value).toBe("opened");
    expect(dom.window.document.querySelector<HTMLSelectElement>("#group")!.value).toBe("none");
    expect(dom.window.document.querySelector<HTMLInputElement>("#filter")!.value).toBe("");
    dom.window.close();
  }
});


test("filter bank saves, combines, sorts, toggles and deletes while preserving input focus", async () => {
  const { dom, requests } = runPage({ sequence: 1, filters: [], files: [
    { path: "/notes/red.md", name: "Red", view: "active" },
    { path: "/notes/blue.md", name: "Blue", view: "active" },
    { path: "/other/red.md", name: "Other red", view: "active" },
  ] });
  await Bun.sleep(0);
  const doc = dom.window.document, input = doc.querySelector<HTMLInputElement>("#filter")!;
  const type = (text: string) => { input.value = text; input.dispatchEvent(new dom.window.Event("input")); };
  const names = () => [...doc.querySelectorAll(".name")].map(node => node.textContent);
  const pills = () => [...doc.querySelectorAll<HTMLButtonElement>(".filter-pill > button:first-child")];
  type("notes");
  input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
  expect(requests).toEqual([]);
  input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter" }));
  await Bun.sleep(0);
  expect(input.value).toBe("");
  expect(doc.activeElement).toBe(input);
  expect(names()).toEqual(["Blue", "Red"]);
  type("red");
  expect(names()).toEqual(["Red"]);
  doc.querySelector<HTMLButtonElement>("#filter-save")!.click();
  await Bun.sleep(0);
  expect(pills().map(node => node.textContent)).toEqual(["notes", "red"]);
  pills()[0]!.click();
  await Bun.sleep(0);
  expect(pills().map(node => node.textContent)).toEqual(["red", "notes"]);
  expect(pills().map(node => node.getAttribute("aria-pressed"))).toEqual(["true", "false"]);
  expect(names()).toEqual(["Other red", "Red"]);
  pills()[0]!.click();
  await Bun.sleep(0);
  expect(pills().map(node => node.textContent)).toEqual(["notes", "red"]);
  type(" NOTES ");
  doc.querySelector<HTMLButtonElement>("#filter-save")!.click();
  await Bun.sleep(0);
  expect(pills()).toHaveLength(2);
  expect(names()).toEqual(["Blue", "Red"]);
  type("blue");
  doc.querySelector<HTMLButtonElement>("#filter-clear")!.click();
  expect(input.value).toBe("");
  expect(doc.activeElement).toBe(input);
  doc.querySelector<HTMLButtonElement>(".filter-delete")!.click();
  await Bun.sleep(0);
  expect(pills().map(node => node.textContent)).toEqual(["red"]);
  expect(names()).toHaveLength(3);
  expect(doc.querySelector("#confirm-dialog.open")).toBeNull();
  dom.window.close();
});

test("a new workspace does not inherit another view's active filters", async () => {
  const snapshot = { sequence: 1, filters: [{ text: "red", active: true }], files: [
    { path: "/red.md", name: "Red", view: "active" }, { path: "/blue.md", name: "Blue", view: "active" },
  ] };
  const { dom } = runPage(snapshot, JSON.stringify({ activeFilters: ["red"] }), false, undefined, { stateKey: "tether.folio.view.v1:workspace" });
  await Bun.sleep(0);
  expect(dom.window.document.querySelectorAll(".file")).toHaveLength(2);
  dom.window.close();
});

test("starts a new workspace with no filters active, keeps its activation across daemon snapshots and retains text when saving fails", async () => {
  const snapshot = { instanceId: "new", sequence: 1, filters: [{ text: "red", active: true }, { text: "notes", active: false }], files: [
    { path: "/red.md", name: "Red", view: "active" }, { path: "/blue.md", name: "Blue", view: "active" },
  ] };
  const { dom, refresh } = runPage(snapshot);
  await Bun.sleep(0);
  const doc = dom.window.document;
  expect(doc.querySelectorAll(".file")).toHaveLength(2);
  doc.querySelector<HTMLButtonElement>('.filter-pill[data-text="red"] button')!.click();
  expect(doc.querySelectorAll(".file")).toHaveLength(1);
  await refresh({ ...snapshot, sequence: 2, filters: [{ text: "red", active: false }] });
  expect(doc.querySelectorAll(".file")).toHaveLength(1);
  Object.defineProperty(dom.window, "fetch", { value: async () => Response.json({ error: { message: "Disk full" } }, { status: 500 }) });
  const input = doc.querySelector<HTMLInputElement>("#filter")!;
  input.value = "blue";
  input.dispatchEvent(new dom.window.Event("input"));
  doc.querySelector<HTMLButtonElement>("#filter-save")!.click();
  await Bun.sleep(0);
  expect(input.value).toBe("blue");
  expect(doc.querySelector("#error-message")?.textContent).toContain("Disk full");
  expect(doc.querySelectorAll(".filter-pill")).toHaveLength(1);
  dom.window.close();
});

test("Folio open failures show the shared modal outside the scrolling document list", async () => {
  const { dom } = runPage({ sequence: 1, files: [{ path: "/one.md", name: "One", view: "active" }] });
  Object.defineProperty(dom.window.HTMLDialogElement.prototype, "showModal", { value: function(this: HTMLDialogElement) { this.open = true; } });
  await Bun.sleep(0);
  Object.defineProperty(dom.window, "fetch", { value: async () => Response.json({ error: {
    message: "Placement unavailable. In cmux, run: `'/path/mdreview' folio`",
  } }, { status: 503 }) });
  dom.window.document.querySelector<HTMLButtonElement>(".file")!.click();
  await Bun.sleep(0);
  const dialog = dom.window.document.querySelector<HTMLDialogElement>("dialog[data-tether-relaunch]")!;
  expect(dialog.open).toBe(true);
  expect(dialog.parentElement).toBe(dom.window.document.body);
  expect(dialog.textContent).toContain("Open a cmux terminal");
  expect(dialog.querySelector("code")).toBeNull();
  expect(dialog.querySelector("button")?.textContent).toBe("Close");
  expect(dom.window.document.querySelector("#status")?.textContent).toBe("");
  dom.window.close();
});

test("file recovery offers disposable removal or conversation relocation", async () => {
  for (const hasConversation of [false, true]) {
    const file = { id: "transcript", path: "/old.md", name: "Transcript", view: "active", hasConversation, fileIssue: { code: "folio_path_changed", message: "The saved path points elsewhere." } };
    const { dom, requests } = runPage({ sequence: 1, files: [file] });
    await Bun.sleep(0);
    const doc = dom.window.document;
    doc.querySelector<HTMLButtonElement>(".file")!.click();
    const buttons = [...doc.querySelectorAll<HTMLButtonElement>("#recovery-actions button")];
    expect(buttons.map(button => button.textContent)).toEqual(hasConversation ? ["Locate file", "Archive", "Close"] : ["Archive", "Remove from Folio", "Close"]);
    expect(doc.querySelector("#recovery-message")?.textContent).toBe(file.fileIssue.message);
    buttons.find(button => button.textContent === "Archive")!.click();
    await Bun.sleep(0);
    expect(requests).toContainEqual({ endpoint: "action", body: { documentId: file.id, action: "archive", confirmed: false } });
    dom.window.close();
  }
});

test("file errors discovered at action time offer recovery, and Locate cancellation is honest", async () => {
  const file = { id: "transcript", path: "/old.md", name: "Transcript", view: "active", hasConversation: true };
  const { dom } = runPage({ sequence: 1, files: [file] }); await Bun.sleep(0);
  const doc = dom.window.document;
  Object.defineProperty(dom.window, "fetch", { configurable: true, value: async () => Response.json({ error: { code: "folio_file_missing", message: "The file is missing." } }, { status: 409 }) });
  doc.querySelector<HTMLButtonElement>(".file")!.click(); await Bun.sleep(0);
  expect(doc.querySelector("#recovery-message")?.textContent).toBe("The file is missing.");
  Object.defineProperty(dom.window, "fetch", { value: async (input: string) => Response.json(input.endsWith("snapshot") ? { sequence: 2, files: [file] } : { cancelled: true }) });
  doc.querySelector<HTMLButtonElement>("#recovery-actions button")!.click(); await Bun.sleep(0);
  expect(doc.querySelector("#status")?.textContent).toBe("Locate cancelled.");
  dom.window.close();
});

test("disposable entries need no preservation confirmation with immediate retention", async () => {
  const file = { id: "missing", path: "/missing.md", name: "Missing", view: "active", missing: true, hasConversation: false };
  const { dom, requests } = runPage({ sequence: 1, files: [file], retention: { mode: "immediate" } }); await Bun.sleep(0);
  dom.window.document.querySelector<HTMLButtonElement>(".file")!.click();
  dom.window.document.querySelector<HTMLButtonElement>("#recovery-actions button")!.click(); await Bun.sleep(0);
  expect(dom.window.document.querySelector("#confirm-dialog.open")).toBeNull();
  expect(requests).toContainEqual({ endpoint: "action", body: { documentId: file.id, action: "archive", confirmed: true } });
  dom.window.close();
});

test("ordinary Folio errors stay in a viewport popup until Close or Escape", async () => {
  const { dom } = runPage({ sequence: 1, files: [] }); await Bun.sleep(0);
  const doc = dom.window.document, source = doc.querySelector<HTMLButtonElement>("#add")!;
  Object.defineProperty(dom.window, "fetch", { value: async () => Response.json({ error: { message: "Access denied <details>" } }, { status: 403 }) });
  for (const dismiss of ["close", "escape"]) {
    source.focus(); source.click(); await Bun.sleep(0);
    const popup = doc.querySelector<HTMLDialogElement>("#error-popup")!;
    expect(popup.open).toBe(true);
    expect(popup.parentElement?.id).toBe("folio-root");
    expect(dom.window.getComputedStyle(popup).position).toBe("fixed");
    expect(doc.querySelector("#error-message")?.textContent).toBe("Access denied <details>");
    expect(popup.querySelector("details")).toBeNull();
    expect(doc.querySelector("#status")?.textContent).toBe("");
    expect(doc.activeElement).toBe(doc.querySelector("#error-dismiss"));
    if (dismiss === "close") doc.querySelector<HTMLButtonElement>("#error-dismiss")!.click();
    else popup.dispatchEvent(new dom.window.Event("cancel", { cancelable: true }));
    expect(popup.open).toBe(false);
    expect(doc.activeElement).toBe(source);
  }
  dom.window.close();
});


test("live theme colors preserve Folio controls and document elements", async () => {
  const { folioTheme } = await import("../src/web/folio-page");
  const { dom, theme: receiveTheme } = runPage({ sequence: 1, files: [{ path: "/notes.md", name: "Notes", view: "active" }] });
  await Bun.sleep(0);
  const doc = dom.window.document;
  doc.querySelector<HTMLButtonElement>("#select")!.click();
  doc.querySelector<HTMLInputElement>(".file-check")!.click();
  doc.querySelector<HTMLButtonElement>("#more")!.click();
  const row = doc.querySelector(".file");
  const theme = folioTheme({ theme: "tether" });
  await receiveTheme(theme);
  expect(doc.documentElement.style.getPropertyValue("--bg")).toBe(theme.palette.background);
  expect(doc.documentElement.style.getPropertyValue("--accent")).toBe(theme.palette.primary);
  expect(doc.documentElement.style.colorScheme).toBe("light");
  expect(doc.querySelector(".file")).toBe(row);
  expect(doc.querySelector<HTMLInputElement>(".file-check")!.checked).toBe(true);
  expect(doc.querySelector("#app-menu")!.classList.contains("open")).toBe(true);
  dom.window.close();
});

test("default document zoom is saved explicitly without previewing", async () => {
 const {dom,requests,refresh}=runPage({sequence:1,files:[]}, undefined, true);
 await refresh();
 const doc=dom.window.document;
 doc.querySelector<HTMLButtonElement>('[data-app-action="settings"]')!.click();
 const slider=doc.querySelector<HTMLInputElement>('#default-document-zoom')!;
 expect([slider.min,slider.max,slider.step]).toEqual(['75','175','5']);
 expect(doc.querySelector('#document-zoom-ticks option')?.getAttribute('value')).toBe('100');
 expect(doc.querySelector('#scale-reset')).toBeNull();
 slider.value='150';slider.dispatchEvent(new dom.window.Event('input'));
 await Bun.sleep(0);
 expect(doc.querySelector('#default-document-zoom-value')?.textContent).toBe('150%');
 expect(requests).toHaveLength(0);
 doc.querySelector<HTMLButtonElement>('#settings-cancel')!.click();
 await Bun.sleep(0);
 doc.querySelector<HTMLButtonElement>('[data-app-action="settings"]')!.click();
 expect(slider.value).toBe('100');
 const writes:Record<string,unknown>[]=[];
 Object.defineProperty(dom.window,'fetch',{value:async(input:string,init?:RequestInit)=>{
   if(String(input).endsWith('/preferences')&&init?.body){const body=JSON.parse(String(init.body));writes.push(body);return Response.json(body)}
   return Response.json({sequence:1,files:[]});
 }});
 slider.value='125';slider.dispatchEvent(new dom.window.Event('input'));
 doc.querySelector<HTMLButtonElement>('#settings-save')!.click();
 await Bun.sleep(10);
 expect(writes).toHaveLength(1);expect(writes[0]!.defaultDocumentZoom).toBe(125);
 doc.querySelector<HTMLButtonElement>('[data-app-action="settings"]')!.click();
 expect(slider.value).toBe('125');
 dom.window.close();
});

test("Escape preserves standalone Settings drafts; Discard explicitly restores saved preferences", async () => {
  const { dom, refresh } = runPage({ sequence: 1, files: [] }, undefined, true);
  try {
    await refresh();
    const input = dom.window.document.querySelector<HTMLInputElement>('#default-document-zoom')!;
    input.value = '150'; input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(input.value).toBe('150');
    expect(dom.window.document.querySelector('#settings-feedback')?.textContent).toBe('Unsaved changes');
    dom.window.document.querySelector<HTMLButtonElement>('#settings-cancel')!.click();
    expect(input.value).toBe('100');
    expect(dom.window.document.querySelector('#settings-feedback')?.textContent).toBe('Changes discarded.');
  } finally { dom.window.close(); }
});

test("select all toggles every visible document only while selecting", async () => {
  const { dom } = runPage({ sequence: 1, files: [{ path: "/a.md", name: "A", view: "active" }, { path: "/b.md", name: "B", view: "active" }] });
  await Bun.sleep(0);
  const doc = dom.window.document, row = doc.querySelector<HTMLElement>("#select-all-row")!, all = doc.querySelector<HTMLInputElement>("#select-all")!;
  const checks = () => [...doc.querySelectorAll<HTMLInputElement>("#list .file-check")].map(check => check.checked);
  expect(row.hidden).toBe(true);
  doc.querySelector<HTMLButtonElement>("#select")!.click();
  expect(row.hidden).toBe(false);
  expect(row.nextElementSibling?.id).toBe("list");
  all.click();
  expect(checks()).toEqual([true, true]);
  doc.querySelector<HTMLInputElement>("#list .file-check")!.click();
  expect(all.indeterminate).toBe(true);
  all.click();
  expect(checks()).toEqual([true, true]);
  all.click();
  expect(checks()).toEqual([false, false]);
  doc.querySelector<HTMLButtonElement>("#finish-selection")!.click();
  expect(row.hidden).toBe(true);
  dom.window.close();
});

test("batch unpin follows pin and unpins the selection", async () => {
  const { dom, requests } = runPage({ sequence: 1, files: [{ path: "/a.md", name: "A", view: "active", pinned: true }, { path: "/b.md", name: "B", view: "active", pinned: true }] });
  await Bun.sleep(0);
  const doc = dom.window.document, unpin = doc.querySelector<HTMLButtonElement>("#batch-unpin")!;
  expect(unpin.previousElementSibling?.id).toBe("batch-pin");
  expect(unpin.closest("[hidden]")).not.toBeNull();
  doc.querySelector<HTMLButtonElement>("#select")!.click();
  expect(unpin.closest("[hidden]")).toBeNull();
  expect(unpin.disabled).toBe(true);
  doc.querySelector<HTMLInputElement>("#select-all")!.click();
  unpin.click();
  await Bun.sleep(0);
  expect(requests.find(request => request.body.action === "unpin")?.body.documentIds).toEqual(["/a.md", "/b.md"]);
  dom.window.close();
});


test("a hidden Folio closes its socket; returning to view connects again, rescans and retains unchanged rows", async () => {
  const page = runPage({ sequence: 1, instanceId: "daemon", files: [{ id: "one", path: "/one.md", name: "One", view: "active" }] }, undefined, false, { visible: false });
  const { dom, reads } = page;
  const host = (visible: boolean) => {
    (dom.window as any).__tetherHostState = { visible };
    dom.window.dispatchEvent(new dom.window.Event("tether-host-state"));
  };
  try {
    // A Folio first shown hidden asks for nothing until it is visible.
    await Bun.sleep(10);
    expect(page.sockets).toHaveLength(0);
    expect(reads).toEqual([]);
    host(true); await Bun.sleep(10);
    expect(page.sockets).toHaveLength(1);
    expect(dom.window.document.querySelector(".name")?.textContent).toBe("One");
    const row = dom.window.document.querySelector(".file");
    host(true); await Bun.sleep(10);
    expect(page.sockets).toHaveLength(1);
    host(false); await Bun.sleep(10);
    expect(page.sockets[0]!.open).toBe(false);
    host(true); await Bun.sleep(10);
    expect(page.sockets).toHaveLength(2);
    expect(dom.window.document.querySelector(".file") === row).toBe(true);
    // Only the first load asks over HTTP; the socket carries the Folio's files after that.
    expect(reads.filter(x => x === "snapshot")).toHaveLength(1);
  } finally { dom.window.close(); }
});

test("only the built-in Tether Dark carries the scoped border token", () => {
  expect(folioTheme({ theme: "tether-dark" }).border).toBe("#154651");
  expect(folioHtml({ theme: "tether-dark" })).toContain("--wm-border:#154651");
  expect(folioTheme({ theme: "tether" }).border).toBeUndefined();
  expect(folioHtml({ theme: "tether" })).not.toContain("--wm-border");
});

test("a list that keeps timing out says Tether is slow, keeps the loaded rows usable, and Retry works", async () => {
  const file = { id: "notes", path: "/notes.md", name: "Notes", view: "active", hasConversation: true };
  const { dom } = runPage({ sequence: 1, files: [file] });
  try {
    await Bun.sleep(20);
    const doc = dom.window.document;
    let snapshots = 0;
    Object.defineProperty(dom.window, "fetch", { configurable: true, value: async (input: string) => {
      if (String(input).endsWith("snapshot")) { snapshots++; throw new dom.window.DOMException("The operation timed out.", "TimeoutError"); }
      return Response.json({ error: { code: "conversation_present", message: "This file now has a conversation." } }, { status: 409 });
    } });
    // An action that changes the files asks for them again; that request keeps timing out.
    doc.querySelector<HTMLButtonElement>(".file")!.click();
    await Bun.sleep(1_000);
    expect(doc.querySelector<HTMLElement>("#freshness")!.hidden).toBe(true);
    await Bun.sleep(7_500);
    expect(snapshots).toBe(5);
    const freshness = doc.querySelector<HTMLElement>("#freshness")!;
    expect(freshness.textContent).toContain(FOLIO_SLOW_MESSAGE);
    expect(freshness.textContent).toContain("may be out of date");
    expect(freshness.textContent).toContain("Restart service");
    expect(doc.querySelector<HTMLElement>("#list")!.inert).toBe(false);
    Object.defineProperty(dom.window, "fetch", { configurable: true, value: async () => Response.json({ sequence: 9, files: [file] }) });
    [...freshness.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click();
    await Bun.sleep(20);
    expect(freshness.hidden).toBe(true);
  } finally { dom.window.close(); }
}, 15_000);

test("Settings can be changed and saved before the list arrives; the archive setting waits for it", async () => {
  const html = folioHtml({ settingsOnly: true });
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true, url: "http://127.0.0.1/r/test/settings" });
  const posts: string[] = [];
  class HeldSocket {
    onopen?: () => void; onmessage?: (message: { data: string }) => void; onclose?: () => void;
    constructor(readonly url: string) {
      expect(new URL(url).searchParams.get("previewOwner")).toBeTruthy();
      // The service says the appearance at once; the files, with the archive setting, never arrive.
      dom.window.setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ type: "preferences", preferences: { ...folioTheme({}), uiScale: 1.1, committedUiScale: 1.1, noteTextSize: 18, defaultDocumentZoom: 100 } }) }); }, 0);
    }
    close() {}
  }
  Object.defineProperty(dom.window, "WebSocket", { value: HeldSocket });
  Object.defineProperty(dom.window, "fetch", { configurable: true, value: async (input: string, init?: RequestInit) => {
    const endpoint = String(input).split("/api/")[1] ?? "";
    if (endpoint === "snapshot") return new Promise(() => {});
    posts.push(endpoint);
    return Response.json(init?.body ? JSON.parse(String(init.body)) : {});
  } });
  mountFolioPage(dom);
  try {
    const doc = dom.window.document;
    await Bun.sleep(20);
    expect(doc.querySelector<HTMLInputElement>("#ui-scale")!.disabled).toBe(false);
    expect(doc.querySelector<HTMLInputElement>("#ui-scale")!.value).toBe("110");
    expect(doc.querySelector<HTMLInputElement>("#note-text-size")!.value).toBe("18");
    expect(doc.querySelector<HTMLSelectElement>("#retention-mode")!.disabled).toBe(true);
    expect(doc.querySelector<HTMLElement>("#archive-title .tether-progress")!.hidden).toBe(false);
    // A change previews once, on change; nothing renews it.
    const scale = doc.querySelector<HTMLInputElement>("#ui-scale")!;
    scale.value = "120"; scale.dispatchEvent(new dom.window.Event("input"));
    await Bun.sleep(20);
    expect(posts).toEqual(["preferences-preview"]);
    doc.querySelector<HTMLButtonElement>("#settings-save")!.click();
    await Bun.sleep(20);
    expect(posts).toEqual(["preferences-preview", "preferences"]);
    expect(doc.querySelector("#settings-feedback")?.textContent).toBe("Preferences saved.");
  } finally { dom.window.close(); }
});

test("view changes made before the service's options arrive are kept and saved under the arriving key", async () => {
  const html = folioHtml({});
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true, url: "http://127.0.0.1/r/test/" });
  dom.window.localStorage.setItem("workspace-key", JSON.stringify({ sort: "name" }));
  let answer!: (response: Response) => void;
  Object.defineProperty(dom.window, "WebSocket", { value: class { close() {} } });
  Object.defineProperty(dom.window, "fetch", { configurable: true, value: async (input: string) =>
    String(input).endsWith("snapshot") ? new Promise<Response>(resolve => { answer = resolve; }) : Response.json({}) });
  mountFolioPage(dom);
  try {
    const sort = dom.window.document.querySelector<HTMLSelectElement>("#sort")!;
    await Bun.sleep(10);
    sort.value = "modified"; sort.dispatchEvent(new dom.window.Event("change"));
    answer(Response.json({ sequence: 1, files: [], options: { stateKey: "workspace-key" } }));
    await Bun.sleep(10);
    expect(sort.value).toBe("modified");
    expect(JSON.parse(dom.window.localStorage.getItem("workspace-key")!).sort).toBe("modified");
  } finally { dom.window.close(); }
});
