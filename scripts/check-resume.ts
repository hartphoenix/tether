import "./no-system-browser";
// Runs the daemon in Linux mode (no account check), where reader views need a cookie.
import { chromium, webkit, type BrowserContext, type Page } from "playwright";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { recoveryScript } from "../src/hosts/recovery";
import { createWebBundleResponder } from "../src/web/bundle";
import { resolveConfig } from "../src/server/config";
import { controlRecentsAdd, controlRecentsLaunch } from "../src/server/lifecycle";

function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function loaded(page: Page) {
  await page.locator(".ProseMirror").waitFor();
  await page.waitForFunction(() => !document.querySelector<HTMLElement>("#editor")!.inert);
}
async function wake(page: Page) {
  await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
}

const engine = process.argv.find(arg => arg.startsWith("--engine="))?.slice(9);
if (!engine) {
  for (const name of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`], { stdout: "inherit", stderr: "inherit" });
    check(await child.exited === 0, `${name}: resume browser check failed`);
  }
  process.exit(0);
}
check(engine === "chromium" || engine === "webkit", "Unknown browser engine");
const web = await createWebBundleResponder();
// Independent browser profiles; never quits or automates the user's host.
for (const browser of [engine === "chromium" ? chromium : webkit]) {
  const directory = await mkdtemp(join(tmpdir(), "tether-resume-"));
  let daemon: TetherDaemon | undefined;
  let context: BrowserContext | undefined;
  try {
    const path = join(directory, "reader.md");
    const original = "# Resume fixture\n\n" + Array.from({ length: 80 }, (_, i) => `Paragraph ${i}: saved text.\n\n`).join("");
    await writeFile(path, original);
    const config = resolveConfig({ profile: "resume", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
    daemon = await startDaemon({ accountCheck: { status: "not_applicable" }, config, web });
    const profile = join(directory, "browser");
    context = await browser.launchPersistentContext(profile, { headless: true });
    const page = await context.newPage();
    let attempts = 0;
    await page.route("**/api/bootstrap", async route => {
      attempts++;
      if (attempts < 3) await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":{"message":"starting"}}' });
      else await route.continue();
    });
    const grant = await daemon.service.open(path);
    await page.goto((await daemon.launchView(grant.documentId)).url);
    await loaded(page);
    check(attempts === 3, "bootstrap did not retry automatically");
    check(await page.locator(".ProseMirror").count() === 1, "duplicate editor after retry");
    const readerUrl = page.url();
    const bootstrap = await page.evaluate(async () => (await fetch("api/bootstrap")).json());
    await page.evaluate(() => document.querySelector<HTMLElement>(".wm-document-scroll")!.scrollTop = 1200);
    await page.waitForTimeout(300);
    // Pause/resume through BFCache signals without destroying the mounted UI.
    await page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    await wake(page);
    await page.locator("#note").click();
    check(await page.locator("#note").getAttribute("aria-pressed") === "true", "UI destroyed during cached-page suspension");
    const folio = await context.newPage();
    await folio.goto((await controlRecentsLaunch(config)).url);
    await folio.waitForFunction(() => document.querySelector("#list")?.getAttribute("aria-busy") === "false");
    const folioUrl = folio.url();
    const cookies = await context.cookies();
    check(cookies.filter(c => c.name.startsWith("tether_")).every(c => c.expires > Date.now() / 1000), "session-only browser cookie");
    await page.close();
    // A real persisted conflicted draft, not a fabricated bootstrap response.
    const draft = original.replace("saved text", "my recovered edit");
    const savedDraft = await context.request.post(new URL("api/draft", readerUrl).href, {
      headers: { origin: daemon.origin }, data: { body: draft, baseRevision: bootstrap.document.bodyRevision, locationVersion: bootstrap.document.locationVersion, scroll: 1200 },
    });
    check(savedDraft.ok(), "draft setup failed");
    const disk = original.replace("saved text", "external edit");
    await writeFile(path, disk);
    await context.close(); context = undefined;
    // Agent registration remains usable while no browser/host views are alive.
    const queued = join(directory, "queued.md"); await writeFile(queued, "# Queued while closed\n");
    await controlRecentsAdd(config, queued);
    const queuedId = daemon.service.store.documentForPath(await realpath(queued))!.id;
    await daemon.stop();
    daemon = await startDaemon({ accountCheck: { status: "not_applicable" }, config, web });
    context = await browser.launchPersistentContext(profile, { headless: true });
    const restored = await context.newPage();
    let bootstraps = 0, sockets = 0, framed = () => {};
    await restored.route("**/api/bootstrap", async route => { bootstraps++; await route.continue(); });
    // The first event socket drops; later ones pass through to the service.
    await restored.routeWebSocket("**/api/events", socket => {
      if (sockets++ === 0) { socket.close(); return; }
      const server = socket.connectToServer();
      server.onMessage(message => { socket.send(message); framed(); });
    });
    await restored.goto(readerUrl);
    await loaded(restored);
    check((await restored.locator(".ProseMirror").innerText()).includes("my recovered edit"), "draft lost across browser restart");
    check(await restored.locator("#conflict").isVisible(), "conflicting draft was not flagged");
    check(await restored.evaluate(() => document.querySelector<HTMLElement>(".wm-document-scroll")!.scrollTop) > 1000, "reading position lost during initialization");
    await wake(restored); // Network failure AFTER mounting/recovering the editor.
    await restored.waitForFunction(() => !document.querySelector("#notice")?.textContent?.includes("Reconnecting"));
    for (let n = 0; n < 100 && sockets < 2; n++) await restored.waitForTimeout(50);
    check(sockets >= 2, "post-mount socket failure did not retry");
    check(bootstraps === 1, "post-mount failure reran bootstrap");
    check((await restored.locator(".ProseMirror").innerText()).includes("my recovered edit"), "reconnect replaced dirty editor");
    check(await readFile(path, "utf8") === disk, "recovery overwrote external edits");
    const restoredFolio = await context.newPage(); await restoredFolio.goto(folioUrl);
    await restoredFolio.locator(`[data-document-id="${queuedId}"]`).waitFor();
    // Already-loaded pages recover after service replacement at the saved origin.
    await daemon.stop(); await wake(restored);
    daemon = await startDaemon({ accountCheck: { status: "not_applicable" }, config, web });
    const reconnected = new Promise<void>(resolve => { framed = resolve; });
    await wake(restored); await wake(restoredFolio);
    await reconnected;
    await restored.waitForFunction(() => !document.querySelector("#notice")?.textContent?.includes("Reconnecting"));
    check(bootstraps === 1, "daemon replacement rebuilt dirty editor");
    // Legacy JSON pages deliberately remain untouched: shell recovery supersedes
    // page repair, and a failed script probe never authorizes navigation.
    const stale = await context.newPage();
    await stale.route(readerUrl, route => route.fulfill({ status: 401, contentType: "application/json", body: '{"error":{"code":"unauthorized"}}' }), { times: 1 });
    check((await stale.goto(readerUrl))?.status() === 401, "stale authorization fixture missing");
    check((await context.cookies(readerUrl)).some(cookie => cookie.name === "tether_session"), "fixture lost its existing reader cookie");
    check(await stale.evaluate(recoveryScript(readerUrl, readerUrl, false)) === "unknown_page", "legacy JSON page was eligible for repair");
    check(await stale.locator(".ProseMirror").count() === 0, "legacy JSON page navigated automatically");
    check(await restored.evaluate(recoveryScript(readerUrl, readerUrl, false)) === "mounted", "recovery touched a mounted editor");
    const missingContext = await browser.launchPersistentContext(join(directory, "missing-browser"), { headless: true });
    try {
      const missing = await missingContext.newPage();
      check((await missing.goto(readerUrl))?.status() === 200, "missing cookie did not load the public shell");
      await missing.getByText("This view no longer has access.", { exact: false }).waitFor();
      check(await missing.evaluate(async () => (await fetch("api/bootstrap")).status) === 401, "missing cookie unexpectedly authorized bootstrap");
      check(await missing.locator(".ProseMirror").count() === 0, "missing cookie mounted private content");
      check(!(await missing.content()).includes(await realpath(path)), "unauthorized shell disclosed the document path");
      const deniedUrl = missing.url();
      await missingContext.addCookies((await context.cookies(readerUrl)).filter(cookie => cookie.name === "tether_session"));
      // Access errors offer no Retry (src/shared/errors.ts); the reader re-checks on pageshow.
      await wake(missing);
      await loaded(missing);
      check(missing.url() === deniedUrl, "authorized shell recovery navigated instead of mounting");
    } finally { await missingContext.close(); }
    console.log(`${browser.name()}: legacy JSON page untouched; public shell=200, missing-cookie bootstrap=401; restored valid cookie mounts without navigation; mounted editor protected.`);
    console.log(`${browser.name()}: persistent cookies, bootstrap retry, draft/conflict/scroll recovery, cached-page UI, queue, and daemon reconnect passed.`);
  } finally {
    await context?.close(); await daemon?.stop(); await rm(directory, { recursive: true, force: true });
  }
}
