import "./no-system-browser";
// Runs the daemon in Linux mode (no account check), where reader views need a cookie.
/** Desktop-only recovery against generated state and disposable listeners. */
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { ViewStore, cookieVerifier } from "../src/server/view-store";

const engine = process.argv.find(arg => arg.startsWith("--engine="))?.slice(9);
if (!engine) {
  for (const name of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`], { stdout: "inherit", stderr: "inherit" });
    assert.equal(await child.exited, 0, `${name} lifecycle recovery`);
  }
  process.exit(0);
}
assert(engine === "chromium" || engine === "webkit");
const root = await realpath(await mkdtemp("/tmp/tether-lifecycle-browser-"));
const path = join(root, "private-document.md");
await writeFile(path, "# Lifecycle fixture\n\n" + Array.from({ length: 100 }, (_, i) => `Paragraph ${i}. Disposable text.\n\n`).join(""));
const config = resolveConfig({ profile: "lifecycle-browser", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
let daemon = await startDaemon({ accountCheck: { status: "not_applicable" }, config });
const cookies = new Map<number, string>();
const store = new ViewStore(daemon.service.store.db);
const documentId = (await daemon.service.open(path)).documentId;
for (let n = 0; n < 1006; n++) {
  const cookie = crypto.randomUUID(); cookies.set(n, cookie);
  store.put({ id: `fixture-${n}`, kind: n === 1005 ? "folio" : "document", documentId: n === 1005 ? null : documentId, verifier: cookieVerifier(cookie), createdAt: n });
}
await daemon.stop(); daemon = await startDaemon({ accountCheck: { status: "not_applicable" }, config });
const browser = await (engine === "chromium" ? chromium : webkit).launch();
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const origin = daemon.origin;
  const errors: string[] = [];
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  const cookie = async (n: number, value = cookies.get(n)!) => context.addCookies([{ name: n === 1005 ? "tether_recents" : "tether_session", value, domain: "127.0.0.1", path: `/${n === 1005 ? "r" : "s"}/fixture-${n}/`, httpOnly: true, sameSite: "Strict" }]);
  const late = await context.newPage();
  const html = await (await fetch(`${origin}/s/fixture-1004/`)).text();
  assert(!html.includes(path)); assert(!html.includes("Disposable text"));
  await late.goto(`${origin}/s/fixture-1004/`);
  await late.getByText("This view no longer has access.", { exact: false }).waitFor();
  assert.equal(await late.locator(".ProseMirror").count(), 0);
  const denied = await fetch(`${origin}/s/fixture-1004/api/bootstrap`);
  assert.equal(denied.status, 401); assert(!(await denied.text()).includes(path));
  const pages = [];
  console.log(`${engine}: mounting authorized fixture readers`);
  for (const n of [5, 700]) {
    await cookie(n);
    const page = await context.newPage();
    page.on("pageerror", error => console.error(`${engine}: reader error: ${error.message}`));
    await page.goto(`${origin}/s/fixture-${n}/`);
    await page.locator(".ProseMirror").first().waitFor(); pages.push(page);
  }
  const folio = await context.newPage(); await folio.goto(`${origin}/r/fixture-1005/`);
  await folio.getByText("This view no longer has access.", { exact: false }).waitFor();
  await Bun.sleep(16_000); // Exceeds the retired five-pass window.
  await cookie(1004); await cookie(1005);
  // Access errors offer no Retry (src/shared/errors.ts); the reader and the Folio re-check on pageshow.
  await late.evaluate(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await folio.evaluate(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  console.log(`${engine}: mounting delayed authorized reader`);
  await late.locator(".ProseMirror").first().waitFor();
  await folio.locator("#freshness").waitFor({ state: "hidden" });
  const duplicate = await context.newPage(); await duplicate.goto(`${origin}/s/fixture-1004/`);
  await duplicate.locator(".ProseMirror").first().waitFor();
  const page = pages[0]!;
  await page.route("**/api/file", route => route.request().method() === "PUT" ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "service_unavailable", message: "Disposable outage" } }) }) : route.continue());
  await page.locator(".ProseMirror").first().click();
  await page.keyboard.press("Home"); await page.keyboard.insertText("Unsaved lifecycle edit ");
  await page.evaluate(() => { (window as any).__liveEditor = document.querySelector(".ProseMirror"); });
  await Bun.sleep(1000);
  await page.evaluate(() => {
    const slider = document.querySelector<HTMLInputElement>("#zoom-slider")!;
    slider.value = "125"; slider.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector<HTMLElement>(".wm-document-scroll")!.scrollTop = 500;
  });
  await Bun.sleep(250);
  const position = await page.evaluate(() => ({ scroll: document.querySelector(".wm-document-scroll")!.scrollTop, zoom: document.querySelector("#zoom-label")!.textContent }));
  const selection = await page.evaluate(() => ({ text: window.getSelection()?.anchorNode?.textContent, offset: window.getSelection()?.anchorOffset }));
  const requests: string[] = [];
  page.on("request", request => { requests.push(new URL(request.url()).pathname); });
  // Event sockets opened from here on, and when the first of them heard from the service.
  let sockets = 0, recoveredAt: number | undefined;
  page.on("websocket", socket => { sockets++; socket.on("framereceived", () => { recoveredAt ??= performance.now(); }); });
  await page.evaluate(() => { window.__tetherHostState = { visible: false }; window.dispatchEvent(new Event("tether-host-state")); });
  await Bun.sleep(500); requests.length = 0; sockets = 0;
  await Bun.sleep(3500);
  assert.equal(sockets + requests.filter(p => p.endsWith("/bootstrap")).length, 0, "hidden recovery is paused");
  await page.evaluate(() => { window.__tetherHostState = { visible: true }; window.dispatchEvent(new Event("tether-host-state")); });
  await Bun.sleep(100);
  assert(sockets > 0, "visibility wakes immediately");
  requests.length = 0;
  await daemon.stop(); recoveredAt = undefined; await Bun.sleep(1700);
  daemon = await startDaemon({ accountCheck: { status: "not_applicable" }, config }); assert.equal(daemon.origin, origin);
  const availableAt = performance.now();
  for (let n = 0; n < 350 && !recoveredAt; n++) await Bun.sleep(100);
  assert(recoveredAt, "live data resumes within the retry cap");
  await page.waitForFunction(() => document.querySelector(".ProseMirror") === (window as any).__liveEditor && document.querySelector(".ProseMirror")?.textContent?.includes("Unsaved lifecycle edit"));
  await page.locator("#progress").waitFor({ state: "hidden" });
  await Bun.sleep(2500);
  assert.equal(await page.evaluate(() => document.querySelector(".ProseMirror") === (window as any).__liveEditor), true);
  assert.deepEqual(await page.evaluate(() => ({ text: window.getSelection()?.anchorNode?.textContent, offset: window.getSelection()?.anchorOffset })), selection);
  assert.equal(requests.filter(p => p.endsWith("/bootstrap")).length, 0, "mounted editor never bootstraps again");
  assert(!requests.some(p => /\/api\/(save|note|reply)$/.test(p)), "reconnect replays no mutation");
  assert.deepEqual(await page.evaluate(() => ({ scroll: document.querySelector(".wm-document-scroll")!.scrollTop, zoom: document.querySelector("#zoom-label")!.textContent })), position);
  const reconnectMs = Math.round(recoveredAt - availableAt);
  // A renderer reconstruction recovers the draft through its scoped persisted view.
  await page.reload(); await page.locator(".ProseMirror").first().waitFor();
  assert((await page.locator(".ProseMirror").first().innerText()).includes("Unsaved lifecycle edit"));
  let releaseBootstrap!: () => void, enteredBootstrap!: () => void;
  const gate = new Promise<void>(resolve => { releaseBootstrap = resolve; });
  const entered = new Promise<void>(resolve => { enteredBootstrap = resolve; });
  const disposed = await context.newPage();
  await disposed.route("**/api/bootstrap", async route => {
    const response = await fetch(route.request().url(), { headers: { cookie: `tether_session=${cookies.get(700)}` } });
    const body = await response.text(); enteredBootstrap(); await gate;
    await route.fulfill({ status: response.status, contentType: "application/json", body }).catch(() => {});
  });
  await disposed.goto(`${origin}/s/fixture-700/`); await entered;
  await disposed.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })));
  releaseBootstrap(); await Bun.sleep(250);
  assert.equal(await disposed.locator(".ProseMirror").count(), 0, "disposed bootstrap must not mount late");
  await disposed.close();
  const deniedContext = await browser.newContext();
  await deniedContext.addCookies([{ name: "tether_session", value: "wrong", domain: "127.0.0.1", path: "/s/fixture-1004/" }]);
  const wrong = await deniedContext.newPage(); await wrong.goto(`${origin}/s/fixture-1004/`);
  await wrong.getByText("This view no longer has access.", { exact: false }).waitFor();
  assert.equal(await wrong.locator(".ProseMirror").count(), 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ engine, records: 1006, activeRecordOffsets: [5, 700, 1004, 1005], delayedAuthorizationMs: 16000, reconnectObservationMs: reconnectMs, mountedEditorPreserved: true, duplicateViewMounted: true, hiddenRecoveryRequests: 0, draftReconstructed: true, scrollAndZoomPreserved: true, disposedBootstrapMounted: false }));
  await deniedContext.close();
  await context.close();
} finally { await browser.close(); await daemon.stop(); await rm(root, { recursive: true, force: true }); }
