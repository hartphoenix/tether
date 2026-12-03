import "./no-system-browser";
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
  await page.goto((await daemon.launchView(grant.documentId)).url);
  await page.locator(".ProseMirror").waitFor();
  await page.bringToFront();
  await page.locator(".ProseMirror").click();
  await waitFor(() => !!daemon.service.store.seen.marker(id));
  const initial = daemon.service.store.seen.marker(id)!;
  // Headless Chromium keeps tabs focused: control that browser input while exercising the real reader.
  await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }));
  const second = "# Seen marker\n\nChanged by another author.\n";
  await writeFile(path, second);
  await daemon.service.read(grant.documentId);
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
  // A save can contain a note that arrived after the last annotation poll.
  // Capture its first seen report and require that the save response already rendered it.
  await page.reload();
  await page.locator(".ProseMirror").waitFor();
  // The outside change's review survives the reload (spec, Stop 2, November 27); finish it so the edit below saves.
  await page.locator("#save-review").click();
  await page.locator("#save-review").waitFor({ state: "hidden" });
  await page.locator(".ProseMirror").click();
  await page.waitForTimeout(2000);
  const message = "Agent note arriving during autosave";
  let added = false, reportedBeforeRender = false;
  await page.route("**/api/seen", async route => {
    if (route.request().postDataJSON()?.threadSequence > 0) {
      reportedBeforeRender ||= !await page.getByText(message, { exact: true }).count();
    }
    await route.continue();
  });
  await page.route("**/api/file", async route => {
    if (route.request().method() === "PUT" && !added) {
      added = true;
      const snapshot = await daemon.service.read(grant.documentId);
      await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: "paseo:race-agent", body: message,
        anchor: { exact: "Changed", prefix: "", suffix: " by another author.", projectionStart: 13, projectionEnd: 20, bodyRevision: snapshot.bodyRevision },
        expectedBodyRevision: snapshot.bodyRevision, operationId: "autosave-race-note" });
    }
    await route.continue();
  });
  await page.locator(".ProseMirror").press("End");
  await page.keyboard.type(" human edit");
  await waitFor(() => added);
  await page.getByText(message, { exact: true }).first().waitFor({ state: "attached" });
  await waitFor(() => daemon.service.store.seen.marker(id)?.threadSequence === 1);
  assert.equal(added, true);
  assert.equal(reportedBeforeRender, false, "The reader marked an unrendered note seen");
  assert.ok(await page.getByText(message, { exact: true }).count() > 0);
  assert.deepEqual(errors, []);
  console.log("PASS: reader focus/visibility gates and the autosave/note race preserve seen state until rendering.");
} finally { await browser.close(); await daemon.stop(); await rm(root, { recursive: true, force: true }); }
