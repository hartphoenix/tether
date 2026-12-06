import "./no-system-browser";
/**
 * Real browser check (spec, phase B, "Retries" and "The Folio degrades gracefully"): while loading is slow or
 * fails, the Folio's settings and loaded documents stay usable, work under way shows only the loading animation,
 * retries keep to their terms, and a failure says what is wrong and what to do, with an action that works.
 * The reader keeps the same rules for its first load and its connection.
 * Usage: bun scripts/check-degraded.ts [--screenshots <directory>]
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, webkit, type Browser, type Page } from "playwright";
import type { ServerWebSocket } from "bun";
import { createWebBundleResponder } from "../src/web/bundle";
import { folioHtml, folioTheme } from "../src/web/folio-page";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { FOLIO_UNAVAILABLE_MESSAGE, QUIT_MESSAGE, QUIT_TERMINAL_FIX, UNRESPONSIVE_MESSAGE } from "../src/shared/errors";

const screenshots = process.argv.includes("--screenshots") ? process.argv[process.argv.indexOf("--screenshots") + 1] : undefined;
// As in the Folio module check, each engine runs in its own process.
const engineName = process.argv.find(arg => arg.startsWith("--engine="))?.slice(9);
if (!engineName) {
  for (const name of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`, ...process.argv.slice(2)], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0, `${name}: degraded-state checks failed`);
  }
  process.exit(0);
}
const engine = engineName === "webkit" ? webkit : chromium;
// Screenshots come from Chromium, in both schemes; WebKit checks the same states once.
const schemes: ("light" | "dark")[] = engineName === "chromium" ? ["light", "dark"] : ["light"];
if (screenshots) await mkdir(screenshots, { recursive: true });
const shoot = async (page: Page, name: string, scheme: string) => {
  if (!screenshots || engineName !== "chromium") return;
  await page.waitForTimeout(800); // The loading animation fades in after 400 ms.
  await page.screenshot({ path: join(screenshots, `${name}-${scheme}.png`) });
  // A close-up of the ring, where one shows, so its size and contrast can be judged.
  const ring = await page.evaluate(() => {
    const node = [...document.querySelectorAll<HTMLElement>(".tether-progress")].find(item => !item.closest("[hidden]") && item.getBoundingClientRect().width > 0 && getComputedStyle(item).opacity !== "0");
    const box = node?.getBoundingClientRect();
    return box && { x: box.x + box.width / 2, y: box.y + box.height / 2, width: innerWidth, height: innerHeight };
  });
  if (!ring) return;
  const size = 120, x = Math.max(0, Math.min(ring.width - size, ring.x - size / 2)), y = Math.max(0, Math.min(ring.height - size, ring.y - size / 2));
  await page.screenshot({ path: join(screenshots, `${name}-ring-${scheme}.png`), clip: { x, y, width: size, height: size } });
};
/** The ring's one line, on hover and for assistive technology. */
const statusIs = async (ring: import("playwright").Locator, label: string) => {
  await ring.and(ring.page().locator(`[title="${label}"]`)).waitFor();
  assert.equal(await ring.getAttribute("aria-label"), label);
};
/** Returning to the page: the person's action, which reconnects at once. */
const returnTo = (page: Page) => page.evaluate(() => { dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
/**
 * A stand-in for Paseo's pane: it names a service channel in the page's host state and answers the page's requests
 * with the cause the check sets, as the plugin does after `tether daemon status`, `start` or `restart`.
 */
const paseoHost = async (page: Page) => {
  const host = { cause: "unknown" as string, requests: [] as string[], answer: async (cause: string) => {
    host.cause = cause;
    await page.evaluate(value => { (window as unknown as { __tetherService: unknown }).__tetherService = { cause: value }; dispatchEvent(new Event("tether-service")); }, cause);
  } };
  await page.addInitScript(() => { (window as unknown as { __tetherHostState: unknown }).__tetherHostState = { visible: true, service: "tether:service:check:" }; });
  page.on("console", message => {
    const text = message.text();
    if (!text.startsWith("tether:service:check:")) return;
    host.requests.push(text.slice("tether:service:check:".length));
    void host.answer(host.cause).catch(() => {});
  });
  return host;
};
/** A command shown to paste into Terminal: monospace, with the app's copy button, which copies exactly what is shown. */
const commandShown = async (page: Page, scope: import("playwright").Locator, expected: string) => {
  const command = scope.locator(".tether-command");
  assert.equal(await command.locator("code").textContent(), expected);
  assert.match(await command.locator("code").evaluate(node => getComputedStyle(node).fontFamily), /mono|Menlo|SF/i);
  assert.equal(await command.locator("code").evaluate(node => getComputedStyle(node).whiteSpace), "nowrap");
  const copy = command.getByRole("button", { name: "Copy command" });
  if (engineName !== "chromium") return;
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  await copy.click();
  await command.getByRole("button", { name: "Copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected);
};
const step = async (name: string, run: () => Promise<void>) => {
  const started = performance.now();
  await run();
  console.log(`${engineName}: ${name} (${Math.round(performance.now() - started)} ms)`);
};

// ---- The Folio, against a fixture service whose answers the check holds, fails or drops. ----
const files = (count = 2) => [
  { id: "one", name: "Design notes", path: "/Users/me/notes/design.md", directory: "/Users/me/notes", machine: { id: "m", name: "Studio", qualifyPaths: false }, view: "active", agents: [], unread: false, seen: null, openedAt: Date.now() - 60_000 },
  { id: "two", name: "Release plan", path: "/Users/me/notes/release.md", directory: "/Users/me/notes", machine: { id: "m", name: "Studio", qualifyPaths: false }, view: "active", agents: [], unread: true, seen: null, openedAt: Date.now() - 3_600_000 },
  { id: "three", name: "Field log", path: "/Users/me/notes/field.md", directory: "/Users/me/notes", machine: { id: "m", name: "Studio", qualifyPaths: false }, view: "active", agents: [], unread: false, seen: null, openedAt: Date.now() - 7_200_000 },
].slice(0, count);
let sequence = 1;
const snapshot = (count = 2) => ({ sequence: ++sequence, instanceId: "fixture", files: files(count), filters: [], retention: { mode: "days", days: 30 } });
let scheme: "light" | "dark" = "light";
const preferences = () => ({ ...folioTheme({ theme: scheme === "dark" ? "tether-dark" : "tether" }), uiScale: 1, committedUiScale: 1, noteTextSize: 16, defaultDocumentZoom: 100 });
/** The command path the fixture service reports, as `pastableCommand()` would for a default installation. */
const FIXTURE_COMMAND = "~/.local/bin/tether";
const mode = { snapshot: "ok" as "ok" | "hold" | "error", socketFolio: "ok" as "ok" | "hold" | "error", sockets: "ok" as "ok" | "down" };
const requests: { path: string; at: number; body?: any }[] = [];
const held: (() => void)[] = [];
const waiting = new Set<ServerWebSocket<unknown>>(), open = new Set<ServerWebSocket<unknown>>();
const sendFolio = (socket: ServerWebSocket<unknown>, count = 2) => socket.send(JSON.stringify(mode.socketFolio === "error"
  ? { type: "error", status: 500, error: { code: "internal_error", message: "listFolio failed: SQLITE_BUSY" } }
  : { type: "folio", snapshot: snapshot(count) }));
const deliver = (count = 2) => { for (const socket of waiting) sendFolio(socket, count); waiting.clear(); };
const assets = await createWebBundleResponder();
const fixture = Bun.serve({ hostname: "127.0.0.1", port: 0, websocket: {
  open(socket) {
    open.add(socket);
    // As the service does: first, where the command that starts Tether is.
    socket.send(JSON.stringify({ type: "service", command: FIXTURE_COMMAND }));
    socket.send(JSON.stringify({ type: "preferences", preferences: preferences() }));
    if (mode.socketFolio === "hold") waiting.add(socket); else sendFolio(socket);
  },
  close(socket) { open.delete(socket); waiting.delete(socket); },
  message() {},
}, async fetch(request, server) {
  const path = new URL(request.url).pathname;
  if (path.startsWith("/assets/")) return assets(request);
  if (path === "/r/test/" || path === "/r/test/settings") {
    return new Response(folioHtml({ theme: scheme === "dark" ? "tether-dark" : "tether", settingsOnly: path.endsWith("settings") }), { headers: { "content-type": "text/html" } });
  }
  const endpoint = path.split("/api/")[1] ?? path;
  const body = request.method === "POST" ? await request.json().catch(() => undefined) : undefined;
  requests.push({ path: endpoint, at: performance.now(), body });
  if (endpoint === "events") {
    if (mode.sockets === "down") return new Response("Service Unavailable", { status: 503 });
    return server.upgrade(request) ? undefined : new Response(null, { status: 426 });
  }
  if (endpoint === "snapshot") {
    if (mode.snapshot === "hold") await new Promise<void>(resolve => held.push(resolve));
    if (mode.snapshot === "error") return Response.json({ error: { code: "internal_error", message: "listFolio failed: SQLITE_BUSY" } }, { status: 500 });
    return Response.json({ ...snapshot(), options: { stateKey: "degraded-check", pickerAvailable: false }, preferences: preferences() });
  }
  if (endpoint === "preferences") return Response.json({ ...preferences(), ...body });
  return Response.json({ ok: true, previewed: true });
} });
const base = new URL("/r/test/", fixture.url).href;
const reset = () => { mode.snapshot = "ok"; mode.socketFolio = "ok"; mode.sockets = "ok"; requests.length = 0; for (const release of held.splice(0)) release(); waiting.clear(); };
const count = (endpoint: string) => requests.filter(request => request.path === endpoint).length;
const freshness = (page: Page) => page.locator("#freshness");
const listProgress = (page: Page) => page.locator(".folio-list-progress");
const headerProgress = (page: Page) => page.locator(".top > .tether-progress");

async function folioChecks(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 520, height: 640 } });
  const errors: string[] = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  try {
    await step(`${scheme}: a slow first list leaves settings usable and shows only the loading animation`, async () => {
      reset(); mode.snapshot = "hold"; mode.socketFolio = "hold";
      const page = await context.newPage();
      await page.goto(base);
      await listProgress(page).waitFor();
      await statusIs(listProgress(page), "Loading documents…");
      assert.equal(await page.locator(".empty").count(), 0, "No 'no documents' claim before the list arrives");
      assert(await freshness(page).isHidden(), "Loading shows no message");
      await shoot(page, "folio-loading", scheme);
      // The menu works, and Settings opens.
      await page.locator("#more").click();
      const opened = context.waitForEvent("page");
      await page.locator('[data-app-action="settings"]').click();
      const settings = await opened;
      await settings.locator("#ui-scale:enabled").waitFor();
      assert(await settings.locator("#retention-mode").isDisabled(), "The archive setting waits for the list");
      await settings.locator("#archive-title .tether-progress").waitFor();
      await shoot(settings, "settings-loading", scheme);
      // A change previews once; Save saves appearance and leaves the unknown archive setting alone.
      await settings.locator("#ui-scale").evaluate(element => { (element as HTMLInputElement).value = "120"; element.dispatchEvent(new Event("input")); });
      for (let n = 0; n < 50 && !count("preferences-preview"); n++) await Bun.sleep(20);
      assert.equal(requests.find(request => request.path === "preferences-preview")?.body.uiScale, 1.2);
      await settings.locator("#settings-save").click();
      await settings.locator("#settings-feedback", { hasText: "Preferences saved." }).waitFor();
      assert.equal(count("preferences"), 1);
      assert.equal(count("settings"), 0, "An archive setting never shown is not saved");
      await settings.close();
      // The list arrives: rows replace the animation.
      mode.snapshot = "ok"; mode.socketFolio = "ok";
      for (const release of held.splice(0)) release();
      deliver();
      await page.locator(".file").nth(1).waitFor();
      await listProgress(page).waitFor({ state: "detached" });
      await headerProgress(page).waitFor({ state: "hidden" });
      await page.close();
    });

    await step(`${scheme}: a refused list is not retried and says what to do; Retry works`, async () => {
      reset(); mode.snapshot = "error"; mode.socketFolio = "hold";
      const page = await context.newPage();
      await page.goto(base);
      await freshness(page).filter({ hasText: FOLIO_UNAVAILABLE_MESSAGE }).waitFor();
      const text = await freshness(page).textContent();
      assert(!/SQLITE|listFolio|internal_error/.test(text!), `The message names no internal cause: ${text}`);
      assert(text!.includes(`${FIXTURE_COMMAND} doctor`), "The message names the command in full");
      await freshness(page).getByRole("button", { name: "Retry" }).waitFor();
      await commandShown(page, freshness(page), `${FIXTURE_COMMAND} doctor`);
      await page.waitForTimeout(1500);
      assert.equal(count("snapshot"), 1, "A refusal is not retried");
      await shoot(page, "folio-failed", scheme);
      mode.snapshot = "ok"; mode.socketFolio = "ok";
      await freshness(page).getByRole("button", { name: "Retry" }).click();
      await page.locator(".file").nth(1).waitFor();
      await freshness(page).waitFor({ state: "hidden" });
      await page.close();
    });

    // The retry timings need no second scheme.
    if (scheme === "light") await step(`${scheme}: an unreachable list retries four times with growing waits, then waits without instruction`, async () => {
      reset(); mode.socketFolio = "hold";
      const page = await context.newPage();
      const attempts: number[] = [];
      await page.route("**/api/snapshot", route => { attempts.push(performance.now()); return route.abort("connectionrefused"); });
      await page.goto(base);
      await listProgress(page).waitFor();
      await page.waitForTimeout(2_000);
      assert(await freshness(page).isHidden(), "While retrying, only the animation shows");
      await statusIs(listProgress(page), "Waiting for Tether…");
      assert(await freshness(page).isHidden(), "Outside Paseo, a cause it can't tell gives no instruction");
      assert.equal(attempts.length, 5, "One request and four retries");
      const waits = attempts.slice(1).map((at, index) => at - attempts[index]!);
      [500, 1_000, 2_000, 4_000].forEach((expected, index) => assert(waits[index]! >= expected - 50, `Retry ${index + 1} waited ${Math.round(waits[index]!)} ms`));
      await page.waitForTimeout(1_500);
      assert.equal(attempts.length, 5, "It stops after the fourth retry");
      await page.unroute("**/api/snapshot");
      mode.socketFolio = "ok";
      await returnTo(page);
      await page.locator(".file").nth(1).waitFor();
      await freshness(page).waitFor({ state: "hidden" });
      await page.close();
    });

    await step(`${scheme}: a dropped connection keeps the rows usable, retries for five minutes, then waits without instruction`, async () => {
      reset();
      const page = await context.newPage();
      await page.clock.install();
      await page.goto(base);
      await page.locator(".file").nth(1).waitFor();
      mode.sockets = "down";
      for (const socket of [...open]) socket.close();
      await headerProgress(page).waitFor();
      await statusIs(headerProgress(page), "Reconnecting to Tether…");
      assert(await freshness(page).isHidden(), "While reconnecting, only the animation shows");
      // A loaded document opens while the Folio reconnects.
      await page.locator(".file").first().click();
      await page.locator("#status", { hasText: "Opened." }).waitFor();
      await shoot(page, "folio-reconnecting", scheme);
      for (let n = 0; n < 20 && (await headerProgress(page).getAttribute("title")) !== "Waiting for Tether…"; n++) { await page.clock.fastForward(30_000); await page.waitForTimeout(150); }
      await statusIs(headerProgress(page), "Waiting for Tether…");
      assert(await freshness(page).isHidden(), "Outside Paseo, a cause it can't tell gives no instruction");
      assert(!await page.locator("#list").evaluate(element => (element as HTMLElement).inert), "Rows stay usable after the connection stops");
      await shoot(page, "folio-waiting", scheme);
      const tries = count("events");
      await page.clock.fastForward(120_000); await page.waitForTimeout(150);
      assert.equal(count("events"), tries, "Stopped: no more reconnecting until the user returns");
      mode.sockets = "ok";
      await returnTo(page);
      await freshness(page).waitFor({ state: "hidden" });
      await headerProgress(page).waitFor({ state: "hidden" });

      // Some rows loaded while the rest are still coming: a return to view rescans; loaded rows stay usable meanwhile.
      mode.socketFolio = "hold";
      const host = (visible: boolean) => page.evaluate(state => { (window as unknown as { __tetherHostState: unknown }).__tetherHostState = state; dispatchEvent(new Event("tether-host-state")); }, { visible });
      await host(false); await host(true);
      await headerProgress(page).waitFor();
      await statusIs(headerProgress(page), "Checking files…");
      await page.locator(".file").nth(1).click();
      await page.locator("#status", { hasText: "Opened." }).waitFor();
      await shoot(page, "folio-refreshing", scheme);
      mode.socketFolio = "ok";
      deliver(3);
      await page.locator(".file").nth(2).waitFor();
      await headerProgress(page).waitFor({ state: "hidden" });

      // A rescan the service fails: the rows stay, marked as possibly out of date, with Retry.
      mode.socketFolio = "error";
      await host(false); await host(true);
      await freshness(page).filter({ hasText: FOLIO_UNAVAILABLE_MESSAGE }).waitFor();
      assert((await freshness(page).textContent())!.includes("may be out of date"));
      assert.equal(await page.locator(".file").count(), 3);
      await shoot(page, "folio-rescan-failed", scheme);
      mode.socketFolio = "ok";
      await freshness(page).getByRole("button", { name: "Retry" }).click();
      await freshness(page).waitFor({ state: "hidden" });
      await page.close();
    });

    await step(`${scheme}: a Folio told Tether was quit says so at once, with the Terminal step and no button`, async () => {
      reset();
      const page = await context.newPage();
      await page.goto(base);
      await page.locator(".file").nth(1).waitFor();
      mode.sockets = "down";
      for (const socket of [...open]) { socket.send(JSON.stringify({ type: "quit" })); socket.close(); }
      await freshness(page).filter({ hasText: QUIT_MESSAGE }).waitFor();
      assert((await freshness(page).textContent())!.includes(QUIT_TERMINAL_FIX));
      assert.equal(await freshness(page).getByRole("button").count(), 1, "No Reconnect, no Start outside Paseo: only the command's copy button");
      await commandShown(page, freshness(page), `${FIXTURE_COMMAND} daemon start`);
      await shoot(page, "folio-quit", scheme);
      mode.sockets = "ok";
      await returnTo(page);
      await freshness(page).waitFor({ state: "hidden" });
      await page.close();
    });

    await step(`${scheme}: a failed update names its doctor command in full, to copy`, async () => {
      reset();
      const page = await context.newPage();
      await page.goto(base);
      await page.locator(".file").nth(1).waitFor();
      for (const socket of [...open]) socket.send(JSON.stringify({ type: "updates", status: { managed: true, failed: true } }));
      const notice = page.locator("#update-notice");
      await notice.filter({ hasText: `${FIXTURE_COMMAND} doctor` }).waitFor();
      await shoot(page, "update-failed", scheme);
      await commandShown(page, notice, `${FIXTURE_COMMAND} doctor`);
      await page.close();
    });

    await step(`${scheme}: in Paseo, a quit Tether offers Start Tether, and one not answering offers Restart Tether`, async () => {
      reset();
      const page = await context.newPage();
      const host = await paseoHost(page);
      await page.clock.install();
      await page.goto(base);
      await page.locator(".file").nth(1).waitFor();
      // Quit: the first failure asks why, and the answer shows at once.
      host.cause = "quit";
      mode.sockets = "down";
      for (const socket of [...open]) socket.close();
      await freshness(page).filter({ hasText: QUIT_MESSAGE }).waitFor();
      assert(!(await freshness(page).textContent())!.includes("Terminal"), "Paseo starts Tether itself");
      await shoot(page, "folio-paseo-quit", scheme);
      // Let the retry waits grow past several seconds, so a prompt reconnect can only come from Start itself.
      for (let n = 0; n < 5; n++) { await page.clock.fastForward(4_000); await page.waitForTimeout(100); }
      mode.sockets = "ok";
      host.cause = "running";
      await freshness(page).getByRole("button", { name: "Start Tether" }).click();
      await freshness(page).waitFor({ state: "hidden", timeout: 1_500 });
      await headerProgress(page).waitFor({ state: "hidden", timeout: 1_500 });
      assert.deepEqual(host.requests, ["status", "start"]);
      // Not answering: shown only once retrying stops.
      host.cause = "unresponsive";
      mode.sockets = "down";
      for (const socket of [...open]) socket.close();
      await headerProgress(page).waitFor();
      await page.waitForTimeout(300);
      assert(await freshness(page).isHidden(), "A service that may be busy is not called unresponsive while retrying");
      for (let n = 0; n < 20 && await freshness(page).isHidden(); n++) { await page.clock.fastForward(30_000); await page.waitForTimeout(150); }
      await freshness(page).filter({ hasText: UNRESPONSIVE_MESSAGE }).waitFor();
      await shoot(page, "folio-paseo-unresponsive", scheme);
      mode.sockets = "ok";
      host.cause = "running";
      await freshness(page).getByRole("button", { name: "Restart Tether" }).click();
      await freshness(page).waitFor({ state: "hidden" });
      assert.deepEqual(host.requests.slice(2), ["status", "status", "restart"]);
      await page.close();
    });
  } finally {
    await context.close();
    assert.deepEqual(errors, [], "Page errors");
  }
}

// ---- The reader, against a real service, with its requests held, failed or dropped by the browser. ----
async function readerChecks(browser: Browser, daemon: Awaited<ReturnType<typeof startDaemon>>, path: string) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 700 } });
  const progress = (page: Page) => page.locator("#progress");
  const notice = (page: Page) => page.locator("#notice");
  const launch = async () => (await daemon.launchView((await daemon.service.open(path)).documentId)).url;
  try {
    const themed = await context.newPage();
    await themed.goto(await launch());
    await themed.locator(".ProseMirror").waitFor();
    await themed.evaluate(async theme => { await fetch("api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) }); }, scheme === "dark" ? "tether-dark" : "tether");
    await themed.close();

    await step(`${scheme}: the reader's slow first load shows only the loading animation`, async () => {
      const page = await context.newPage();
      let release!: () => void;
      const releasing = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/api/bootstrap", async route => { await releasing; await route.continue(); });
      await page.goto(await launch());
      await progress(page).waitFor();
      await statusIs(progress(page), "Loading document…");
      assert.equal(await notice(page).textContent(), "", "Loading shows no text");
      await shoot(page, "reader-loading", scheme);
      release();
      await page.locator(".ProseMirror").waitFor();
      await progress(page).waitFor({ state: "hidden" });
      await page.close();
    });

    await step(`${scheme}: the reader's unreachable first load retries four times, then waits without instruction`, async () => {
      const page = await context.newPage();
      const attempts: number[] = [];
      await page.route("**/api/bootstrap", route => { attempts.push(performance.now()); return route.abort("connectionrefused"); });
      await page.goto(await launch());
      await page.locator('#progress[title="Waiting for Tether…"]').waitFor({ timeout: 15_000 });
      assert.equal(attempts.length, 5);
      assert.equal(await notice(page).textContent(), "", "Outside Paseo, a cause it can't tell gives no instruction");
      await shoot(page, "reader-waiting", scheme);
      await page.unroute("**/api/bootstrap");
      await returnTo(page);
      await page.locator(".ProseMirror").waitFor();
      await page.waitForFunction(() => !document.querySelector("#notice")?.textContent);
      await page.close();
    });

    await step(`${scheme}: the reader's dropped connection retries for five minutes, then waits; returning reconnects`, async () => {
      const page = await context.newPage();
      let drop = false;
      await page.routeWebSocket("**/api/events", socket => { if (drop) socket.close(); else socket.connectToServer(); });
      await page.clock.install();
      await page.goto(await launch());
      await page.locator(".ProseMirror").waitFor();
      await progress(page).waitFor({ state: "hidden" });
      drop = true;
      await page.route("**/api/events", route => route.abort("connectionrefused"));
      await page.evaluate(() => { dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
      await progress(page).waitFor();
      await statusIs(progress(page), "Reconnecting to Tether…");
      await page.waitForTimeout(300);
      assert.equal(await notice(page).textContent(), "", "While reconnecting, only the animation shows");
      await shoot(page, "reader-reconnecting", scheme);
      for (let n = 0; n < 20 && (await progress(page).getAttribute("title")) !== "Waiting for Tether…"; n++) { await page.clock.fastForward(30_000); await page.waitForTimeout(150); }
      await statusIs(progress(page), "Waiting for Tether…");
      assert.equal(await notice(page).textContent(), "");
      drop = false;
      await page.unroute("**/api/events");
      await returnTo(page);
      await progress(page).waitFor({ state: "hidden" });
      await page.close();
    });

    await step(`${scheme}: a reader told Tether was quit says so; in Paseo, one not answering offers Restart Tether`, async () => {
      const page = await context.newPage();
      let drop = false, live: import("playwright").WebSocketRoute | undefined;
      // The service's word on where Tether is, as a default installation would say it, so the screenshot shows that path.
      await page.routeWebSocket("**/api/events", socket => {
        if (drop) { socket.close(); return; }
        live = socket;
        const server = socket.connectToServer();
        server.onMessage(message => {
          const event = JSON.parse(String(message));
          socket.send(JSON.stringify(event.type === "service" ? { ...event, command: FIXTURE_COMMAND } : event));
        });
      });
      await page.goto(await launch());
      await page.locator(".ProseMirror").waitFor();
      await progress(page).waitFor({ state: "hidden" });
      drop = true;
      await page.route("**/api/events", route => route.abort("connectionrefused"));
      live!.send(JSON.stringify({ type: "quit" }));
      await live!.close();
      await notice(page).filter({ hasText: QUIT_MESSAGE }).waitFor();
      assert((await notice(page).textContent())!.startsWith(`${QUIT_MESSAGE} ${QUIT_TERMINAL_FIX}`));
      await shoot(page, "reader-quit", scheme);
      await commandShown(page, notice(page), `${FIXTURE_COMMAND} daemon start`);
      await page.close();

      const paseo = await context.newPage();
      const host = await paseoHost(paseo);
      drop = false;
      await paseo.routeWebSocket("**/api/events", socket => { if (drop) socket.close(); else socket.connectToServer(); });
      await paseo.clock.install();
      await paseo.goto(await launch());
      await paseo.locator(".ProseMirror").waitFor();
      drop = true;
      host.cause = "unresponsive";
      await paseo.route("**/api/events", route => route.abort("connectionrefused"));
      await returnTo(paseo);
      for (let n = 0; n < 20 && !(await notice(paseo).textContent())?.includes(UNRESPONSIVE_MESSAGE); n++) { await paseo.clock.fastForward(30_000); await paseo.waitForTimeout(150); }
      assert.deepEqual(await notice(paseo).getByRole("button").allTextContents(), ["Restart Tether"]);
      await shoot(paseo, "reader-paseo-unresponsive", scheme);
      drop = false;
      await paseo.unroute("**/api/events");
      host.cause = "running";
      await notice(paseo).getByRole("button", { name: "Restart Tether" }).click();
      await paseo.waitForFunction(() => !document.querySelector("#notice")?.textContent);
      await progress(paseo).waitFor({ state: "hidden" });
      assert.deepEqual(host.requests, ["status", "status", "restart"]);
      await paseo.close();
    });
  } finally { await context.close(); }
}

const directory = await mkdtemp(join(tmpdir(), "tether-degraded-"));
const path = join(directory, "plan.md");
await writeFile(path, "# Plan\n\nA document that stays open while Tether is unreachable.\n");
const config = resolveConfig({ profile: "degraded", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
const daemon = await startDaemon({ config, keepAlive: true });
const browser = await engine.launch();
try {
  for (const next of schemes) {
    scheme = next;
    await folioChecks(browser);
    await readerChecks(browser, daemon, path);
  }
  console.log(`PASS ${engineName}: slow, failed and dropped loading in the Folio and the reader`);
} finally {
  await browser.close();
  fixture.stop(true);
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
