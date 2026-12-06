import "./no-system-browser";
/**
 * Real browser check of phase E: readers are told of changes; nothing polls.
 * Each of the four conditions is checked and reported separately, so a run against an older build shows which fail.
 *   1. With a document open and idle, the service reads the file no more than once.
 *   2. An outside edit appears in the reader.
 *   3. While idle, the reader makes no request and opens no connection, other than its 60-second update check.
 *   4. An edit made while the reader's socket is down appears once it reconnects.
 *   5. A fetch that meets the file mid-write leaves the reader listening: the next outside edit appears.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { DocumentService } from "../src/documents/document-service";
import { readSafe } from "../src/documents/safe-files";
import { resolveConfig } from "../src/server/config";
import { startDaemon } from "../src/server/server";
import { PrivateStore } from "../src/storage/private-store";

const IDLE_MS = 6_000;
const directory = await mkdtemp("/tmp/tether-reader-events-");
const folder = join(directory, "docs"), path = join(folder, "plan.md");
await mkdir(folder);
await writeFile(path, "# Plan\n\nThe first draft.\n");
const config = resolveConfig({ profile: "reader-events", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
await mkdir(config.configDir, { recursive: true });
// Every read of a document's file, counted.
const reads: string[] = [];
const store = new PrivateStore(join(config.configDir, "tether.sqlite"), config);
const service = new DocumentService({ store, readText: async file => { reads.push(file); return readSafe(file); } });
const daemon = await startDaemon({ config, service, keepAlive: true });
const browser = await chromium.launch();
const results: { name: string; passed: boolean; detail: string }[] = [];
async function step(name: string, run: () => Promise<string>) {
  try { results.push({ name, passed: true, detail: await run() }); }
  catch (cause) { results.push({ name, passed: false, detail: cause instanceof Error ? cause.message : String(cause) }); }
}
const shows = (page: Page, text: string, timeout = 5_000) => page.locator(".ProseMirror").filter({ hasText: text }).waitFor({ timeout });

try {
  const grant = await service.open(path);
  const page = await browser.newPage();
  // The reader's socket passes through to the service unless `socketDown`; a down socket is refused.
  let socketDown = false;
  await page.routeWebSocket("**/api/events", socket => { if (socketDown) socket.close(); else socket.connectToServer(); });
  const traffic: string[] = [];
  // Tether's own update check (every 60 s) is not about the document; it stays a timer, as the Folio's does.
  page.on("request", request => { if (!request.url().includes("/api/updates")) traffic.push(`${request.method()} ${new URL(request.url()).pathname.replace(/^\/s\/[^/]+\//, "")}`); });
  page.on("websocket", socket => traffic.push(`socket ${new URL(socket.url()).pathname.replace(/^\/s\/[^/]+\//, "")}`));
  await page.goto((await daemon.launchView(grant.documentId)).url);
  await shows(page, "The first draft.", 30_000);
  // Let opening settle: subscribing reconciles once.
  await Bun.sleep(1_000);

  reads.length = 0; traffic.length = 0;
  await Bun.sleep(IDLE_MS);
  const idleReads = reads.length, idleTraffic = [...traffic];
  await step("idle document is not re-read", async () => {
    if (idleReads > 1) throw new Error(`${idleReads} reads of the file in ${IDLE_MS / 1000} s idle`);
    return `${idleReads} reads in ${IDLE_MS / 1000} s idle`;
  });
  await step("the idle reader makes no request", async () => {
    if (idleTraffic.length) throw new Error(`${idleTraffic.length} in ${IDLE_MS / 1000} s idle: ${[...new Set(idleTraffic)].join(", ")}`);
    return `none in ${IDLE_MS / 1000} s idle`;
  });

  await step("an outside edit appears", async () => {
    const started = performance.now();
    await writeFile(path, "# Plan\n\nAn outside edit.\n");
    await shows(page, "An outside edit.");
    return `shown after ${Math.round(performance.now() - started)} ms`;
  });

  await step("an edit made while the socket was down appears after it reconnects", async () => {
    socketDown = true;
    // Leaving the page and returning closes the socket; the replacement is refused while down.
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    // While it reconnects, the reader shows only its loading animation.
    await page.locator("#progress").waitFor({ state: "visible", timeout: 5_000 });
    await writeFile(path, "# Plan\n\nWritten while the reader was disconnected.\n");
    await Bun.sleep(2_000);
    if (await page.locator(".ProseMirror").filter({ hasText: "Written while the reader was disconnected." }).count()) throw new Error("The edit arrived while the socket was down: something else delivered it");
    socketDown = false;
    const started = performance.now();
    await shows(page, "Written while the reader was disconnected.", 35_000);
    return `shown ${Math.round(performance.now() - started)} ms after the socket was allowed back`;
  });

  await step("a fetch that meets the file mid-write leaves the reader listening", async () => {
    // The service retries such a read; this is the reader's half, so the fetch is answered as if every retry met the writer.
    let refused = 0;
    await page.route("**/api/file", route => {
      if (route.request().method() !== "GET" || refused) return route.fallback();
      refused++;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "path_changed", message: "The document path changed. Reopen the intended file.", details: { outcome: "not_applied", retrySafe: true } } }) });
    });
    await writeFile(path, "# Plan\n\nRead while it was being written.\n");
    await page.locator("#notice").filter({ hasText: "changed while Tether was reading it" }).waitFor({ timeout: 5_000 });
    await page.unroute("**/api/file");
    const started = performance.now();
    await writeFile(path, "# Plan\n\nThe writer finished.\n");
    await shows(page, "The writer finished.");
    await page.waitForFunction(() => !document.querySelector("#notice")?.textContent, undefined, { timeout: 5_000 });
    return `the next edit shown after ${Math.round(performance.now() - started)} ms, notice cleared`;
  });
} finally {
  await browser.close();
  await daemon.stop();
  store.close();
  await rm(directory, { recursive: true, force: true });
}
for (const { name, passed, detail } of results) console.log(`${passed ? "pass" : "FAIL"}: ${name} (${detail})`);
if (results.length !== 5 || results.some(result => !result.passed)) process.exit(1);
console.log("Reader events: an idle document is not re-read, the idle reader makes no request, an outside edit appears, an edit made while disconnected appears on reconnecting, and a fetch that meets a write leaves the reader listening.");
