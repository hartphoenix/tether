import "./no-system-browser";
/** Real browser check: the reader says what happened, and «Reconnecting» only when Tether can't be reached. */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";

import { CONNECTION_MESSAGE, UNEXPECTED_MESSAGE } from "../src/shared/errors";

const screenshots = process.argv.includes("--screenshots") ? process.argv[process.argv.indexOf("--screenshots") + 1] : undefined;
const directory = await mkdtemp("/tmp/tether-reader-errors-");
const folder = join(directory, "docs"), path = join(folder, "plan.md");
await mkdir(folder); await writeFile(path, "# Plan\n\nThe first draft.\n");
const config = resolveConfig({ profile: "reader-errors", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
const daemon = await startDaemon({ config, keepAlive: true });
/** An agent verb, as the agent's session calls it over HTTP. */
const control = (verb: string, body: Record<string, unknown>) => controlRequest(config, `/control/${verb}`, body, { start: false });
const browser = await chromium.launch();
const notice = (page: Page) => page.locator("#notice");
const shoot = async (page: Page, name: string) => { if (screenshots) await page.screenshot({ path: join(screenshots, `${name}.png`) }); };
/** What the reader offers for a file it can't read. Only macOS reveals a file in its folder. */
const fileActions = process.platform === "darwin" ? ["Retry", "Show in Folder"] : ["Retry"];
const shows = async (page: Page, text: string, buttons: string[]) => {
  await notice(page).filter({ hasText: text }).waitFor({ timeout: 10_000 });
  assert.deepEqual(await notice(page).getByRole("button").allTextContents(), buttons);
  assert(!(await notice(page).textContent())!.includes("Reconnecting"), "A reachable service must not read as a lost connection");
};
try {
  const grant = await daemon.service.open(path);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // Reconnecting stops after five minutes; the check moves the page's clock rather than waiting.
  await page.clock.install();
  // The reader's event socket: passed through to the service, or answered with an error, or dropped.
  // A route applies only to pages loaded after it.
  let socketMode: "pass" | "unexpected" | "drop" = "pass";
  await page.routeWebSocket("**/api/events", socket => {
    if (socketMode === "pass") socket.connectToServer();
    else if (socketMode === "unexpected") socket.send(JSON.stringify({ type: "error", status: 500, error: { code: "internal_error", message: "The operation failed unexpectedly.", details: { outcome: "not_applied", retrySafe: true } } }));
    else socket.close();
  });
  await page.goto((await daemon.launchView(grant.documentId)).url);
  await page.locator(".ProseMirror").filter({ hasText: "The first draft." }).waitFor();

  // A checkout deletes the folder: the reader says the file is gone and offers what helps.
  await rm(folder, { recursive: true });
  await shows(page, "isn't at its saved location", fileActions);
  await shoot(page, "file-missing");
  // The checkout recreates it: the service notices, and the reader shows the file again without being asked.
  await mkdir(folder); await writeFile(path, "# Plan\n\nThe checked-out draft.\n");
  await page.locator(".ProseMirror").filter({ hasText: "The checked-out draft." }).waitFor();
  await page.waitForFunction(() => !document.querySelector("#notice")?.textContent);

  // No permission to read it. Root reads it anyway, as when the check runs in a container.
  if (process.getuid!() !== 0) {
    await chmod(path, 0);
    await shows(page, "doesn't have permission", fileActions);
    await shoot(page, "file-permission");
    await chmod(path, 0o644);
    // The service notices the permission change too.
    await page.waitForFunction(() => !document.querySelector("#notice")?.textContent);
  }

  // Leaving and returning to the page closes the socket and opens a new one.
  const reconnect = () => page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });

  // Tether answered with a failure it did not expect.
  socketMode = "unexpected";
  await reconnect();
  await shows(page, UNEXPECTED_MESSAGE, ["Reload"]);
  await shoot(page, "unexpected");

  // Only an unanswered request reads as a lost connection. It retries showing only the loading animation,
  // and after five minutes stops and says so, with Reconnect.
  socketMode = "drop";
  await page.route("**/api/events", route => route.abort("connectionrefused"));
  await reconnect();
  await page.locator("#progress").waitFor();
  for (let n = 0; n < 20 && !(await notice(page).textContent())?.includes(CONNECTION_MESSAGE); n++) { await page.clock.fastForward(30_000); await page.waitForTimeout(150); }
  await notice(page).filter({ hasText: CONNECTION_MESSAGE }).waitFor();
  assert.deepEqual(await notice(page).getByRole("button").allTextContents(), ["Reconnect"]);
  await shoot(page, "connection");
  socketMode = "pass";
  await page.unroute("**/api/events");
  await notice(page).getByRole("button", { name: "Reconnect" }).click();
  await page.waitForFunction(() => !document.querySelector("#notice")?.textContent, undefined, { timeout: 10_000 });

  // A save that landed but whose answer was lost is verified, not reported as failed or as a lost connection.
  // The reader's check of the file waits until the unconfirmed state has been seen.
  let releaseCheck!: () => void;
  const checkHeld = new Promise<void>(resolve => { releaseCheck = resolve; });
  await page.route("**/api/file", async route => {
    if (route.request().method() !== "PUT") { await checkHeld; return route.fallback(); }
    await route.fetch();
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "outcome_unknown", message: "Save not yet confirmed; read the current file before retrying.", details: { outcome: "outcome_unknown", retrySafe: false } } }) });
  });
  // The checkout's change is reviewed first, as the reader asks.
  await page.getByRole("button", { name: "Mark all as seen" }).click();
  await page.locator(".ProseMirror p").filter({ hasText: "The checked-out draft." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Edited.");
  await notice(page).filter({ hasText: "Save not yet confirmed. Your edit is retained here." }).waitFor();
  await shoot(page, "save-unconfirmed");
  releaseCheck();
  await page.unroute("**/api/file");
  await notice(page).filter({ hasText: "The current file matches your edit." }).waitFor({ timeout: 10_000 });
  assert.equal(await Bun.file(path).text(), "# Plan\n\nThe checked-out draft. Edited.\n");
  // A lost answer for a save that did not land leaves the file as it was and says the save failed.
  await page.route("**/api/file", route => route.request().method() !== "PUT" ? route.fallback()
    : route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "internal_error", message: "The operation failed unexpectedly.", details: { outcome: "outcome_unknown", retrySafe: false } } }) }));
  await page.keyboard.type(" Again.");
  await notice(page).filter({ hasText: "Save failed: The operation failed unexpectedly." }).waitFor();
  assert.equal(await Bun.file(path).text(), "# Plan\n\nThe checked-out draft. Edited.\n");
  await page.unroute("**/api/file");
  await page.keyboard.type("!");
  for (let i = 0; i < 100 && !(await Bun.file(path).text()).includes("Again.!"); i++) await Bun.sleep(50);
  assert.equal(await Bun.file(path).text(), "# Plan\n\nThe checked-out draft. Edited. Again.!\n");

  // A failed Go says why, on its button.
  daemon.hostTurns.lease("local", "fixture-host", "reader-errors");
  const empty = page.locator('.wm-turn-agent[data-state="none"] .wm-turn-button');
  if (!await empty.isVisible()) await page.locator("#note").click();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await empty.click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes(" join "));
  const assignment = await page.evaluate(() => navigator.clipboard.readText());
  const handoff = /handoff:[a-f0-9-]{36}/.exec(assignment)![0];
  await control("join", { handoff, agent: "paseo:sol", hostId: "fixture-host" });
  await control("review", { doc: path, agent: "paseo:sol", name: "Sol" });
  const go = page.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button');
  await go.waitFor();
  // The press itself can fail before any host sees it; the host's own failures arrive on the socket.
  await page.route("**/api/turn", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "storage_unavailable", message: "Storage is unavailable. Inspect current state before retrying.", details: { outcome: "outcome_unknown", retrySafe: false } } }) }));
  await go.click();
  const failed = page.locator('.wm-turn-agent[data-state="failed"]');
  await failed.waitFor();
  assert.equal(await failed.locator(".wm-turn-button").getAttribute("aria-label"), "Sol: Go failed: Storage is unavailable. Inspect current state before retrying.");
  await failed.locator(".wm-turn-button").hover();
  await shoot(page, "go-failed");
  await page.unroute("**/api/turn");
  await page.close();

  // A file missing when the reader first opens it.
  const goneLater = join(directory, "gone.md");
  await writeFile(goneLater, "# Gone\n");
  const goneGrant = await daemon.service.open(goneLater);
  await rm(goneLater);
  const fresh = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await fresh.goto((await daemon.launchView(goneGrant.documentId)).url);
  // A reader that never loaded doesn't know its host, so it offers Show in Folder on macOS, the only platform that reveals.
  await shows(fresh, "isn't at its saved location", fileActions);
  await shoot(fresh, "file-missing-on-open");
  const linux = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await linux.addInitScript(() => Object.defineProperty(Navigator.prototype, "platform", { get: () => "Linux x86_64" }));
  await linux.goto((await daemon.launchView(goneGrant.documentId)).url);
  await shows(linux, "isn't at its saved location", ["Retry"]);
  await linux.close();
  // Retry opens it once it is back.
  await writeFile(goneLater, "# Gone\n\nBack again.\n");
  await notice(fresh).getByRole("button", { name: "Retry" }).click();
  await fresh.locator(".ProseMirror").filter({ hasText: "Back again." }).waitFor();
  console.log("Reader errors: file missing, permission, unexpected, connection, unconfirmed save, failed Go and missing on open each show what happened.");
} finally {
  await browser.close();
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
