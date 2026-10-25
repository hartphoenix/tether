/** Focus/visibility reporting against a disposable daemon; desktop only. */
import { chromium } from "playwright";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { bodyRevision } from "../src/core/index";

const root = await mkdtemp("/tmp/tether-seen-browser-");
const path = join(root, "document.md");
await writeFile(path, "# Seen marker\n\nInitial body.\n");
const daemon = await startDaemon({ config: resolveConfig({ profile: "seen-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") }), keepAlive: true });
const browser = await chromium.launch();
const waitFor = async (check: () => boolean) => {
  for (let n = 0; n < 100; n++) { if (check()) return; await Bun.sleep(100); }
  throw Error("Timed out waiting for the seen marker");
};
try {
  const grant = await daemon.service.open(path), id = grant.documentId;
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(daemon.mintTicket(grant).url);
  await page.locator(".ProseMirror").waitFor();
  await page.bringToFront();
  await page.locator(".ProseMirror").click();
  await waitFor(() => !!daemon.service.store.seen.marker(id));
  const initial = daemon.service.store.seen.marker(id)!;
  // Headless Chromium keeps tabs focused: control that browser input while exercising the real reader.
  await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }));
  const second = "# Seen marker\n\nChanged by another author.\n";
  await writeFile(path, second);
  await daemon.service.read(grant);
  await page.waitForTimeout(2500);
  assert.deepEqual(daemon.service.store.seen.marker(id), initial);
  assert.equal(daemon.service.store.seen.unread(id), true);
  // Even with focus, the host can report that the reader is hidden.
  await page.evaluate(() => { window.__tetherHostState = { visible: false }; dispatchEvent(new Event("tether-host-state")); });
  await page.evaluate(() => { delete (document as unknown as { hasFocus?: unknown }).hasFocus; dispatchEvent(new Event("focus")); });
  await page.waitForTimeout(1800);
  assert.deepEqual(daemon.service.store.seen.marker(id), initial);
  await page.evaluate(() => { window.__tetherHostState = { visible: true }; dispatchEvent(new Event("tether-host-state")); });
  await page.locator(".ProseMirror").click();
  await waitFor(() => daemon.service.store.seen.marker(id)?.bodyRevision === bodyRevision(second));
  assert.equal(daemon.service.store.seen.unread(id), false);
  assert.deepEqual(errors, []);
  console.log("PASS: reader focus and host-visibility gates preserve unread changes until the displayed version is seen.");
} finally { await browser.close(); await daemon.stop(); await rm(root, { recursive: true, force: true }); }
