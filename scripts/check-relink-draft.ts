import "./no-system-browser";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { resolveConfig } from "../src/server/config";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { controlRequest } from "../src/server/lifecycle";
import { macAccountCheck } from "../tests/mac-account";
import { FILE_CONFLICT_MESSAGE, RECOVERED_DRAFT_CONFLICT_MESSAGE } from "../src/web/reader-notices";

// Edits name the locator generation their text came from. After a relink to a file with identical bytes,
// nothing written before it lands there: a recovered draft is held for review (also a draft with no recorded
// generation, as the conversion carries them), and a save whose answer was lost is not confirmed by the new
// file's matching bytes. After a move, which keeps the generation, a draft recovers and saves at the new path.
for (const key of Object.keys(process.env)) if (/^(PASEO_|CMUX_|TETHER_(?!SUPPRESS_BROWSER$))/.test(key)) delete process.env[key];
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");

const directory = await mkdtemp("/tmp/tether-relink-draft-");
const saved = "# Draft\n\nSaved text.\n", draft = "# Draft\n\nSaved text. Unsaved edit.\n";
const saveKey = process.platform === "darwin" ? "Meta+s" : "Control+s";
let daemon: TetherDaemon | undefined, browser: Browser | undefined;
try {
  const config = resolveConfig({ profile: "relink-draft", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  daemon = await startDaemon({ ...macAccountCheck, config, keepAlive: true });
  browser = await chromium.launch();
  const running = daemon;
  const relink = (documentId: string, target: string) => controlRequest(config, "/control/folio/locate", { documentId, target });
  const interactive = async (page: Page) => {
    await page.locator(".ProseMirror").waitFor();
    await page.waitForFunction(() => !(document.querySelector("#editor") as HTMLElement | null)?.inert);
  };
  const settles = async (file: string, body: string) => {
    for (let until = performance.now() + 10_000; await readFile(file, "utf8") !== body && performance.now() < until;) await Bun.sleep(50);
    return readFile(file, "utf8");
  };

  /** Leave an unsaved draft in a view, change where the document points, reopen the view and press Save. */
  async function reopenAfter(name: string, generation: "recorded" | "unknown", change: (path: string, documentId: string) => Promise<string>) {
    const path = join(directory, name, "original.md");
    await mkdir(join(directory, name)); await writeFile(path, saved);
    const opened = await running.service.open(path);
    const launch = await running.launchView(opened.documentId);
    const posted = await fetch(new URL("api/draft", launch.url), { method: "POST", headers: { origin: running.origin, "content-type": "application/json" },
      body: JSON.stringify({ body: draft, baseRevision: (await running.service.read(opened.documentId)).bodyRevision, locationVersion: opened.locationVersion, scroll: 0 }) });
    assert.equal(posted.status, 200);
    // The conversion carries drafts from before the rebuild without a generation.
    if (generation === "unknown") running.service.store.db.query("UPDATE reader_drafts SET location_version=NULL WHERE view_id=?").run(launch.viewId!);
    const now = await change(path, opened.documentId);
    const page = await browser!.newPage();
    await page.goto(launch.url);
    await interactive(page);
    await page.keyboard.press(saveKey);
    return { now, original: path, page, url: launch.url };
  }

  for (const generation of ["recorded", "unknown"] as const) {
    const relinked = await reopenAfter(`relink-${generation}`, generation, async (_, documentId) => {
      const copy = join(directory, `relink-${generation}`, "copy.md");
      await writeFile(copy, saved); await relink(documentId, copy);
      return copy;
    });
    await relinked.page.getByText(RECOVERED_DRAFT_CONFLICT_MESSAGE).waitFor();
    await Bun.sleep(1500); // The reader persists its draft meanwhile; that must keep the draft's provenance.
    await relinked.page.close();
    // Reopened again, the draft is still held; nothing written before the relink reaches the new file.
    const again = await browser.newPage();
    await again.goto(relinked.url);
    await interactive(again);
    await again.getByText(RECOVERED_DRAFT_CONFLICT_MESSAGE).waitFor();
    await again.keyboard.press(saveKey);
    await Bun.sleep(1500);
    assert.equal(await readFile(relinked.now, "utf8"), saved, `A ${generation}-generation draft reached the newly chosen file`);
    assert.equal(await readFile(relinked.original, "utf8"), saved);
    await again.close();
  }

  const moved = await reopenAfter("move", "recorded", async path => {
    const target = join(directory, "move", "moved.md");
    // The file moves outside Tether; Tether records the move and follows it.
    await rename(path, target);
    await controlRequest(config, "/control/moved", { doc: path, to: target });
    return target;
  });
  assert(!(await moved.page.locator("body").innerText()).includes(RECOVERED_DRAFT_CONFLICT_MESSAGE), "A draft from before a move was held");
  assert.equal(await settles(moved.now, draft), draft, "The recovered draft did not save at the moved path");
  await moved.page.close();

  // A save whose answer was lost, confirmed after a relink to a file that already holds the saved bytes.
  const lostPath = join(directory, "lost", "original.md"), lostCopy = join(directory, "lost", "copy.md");
  await mkdir(join(directory, "lost")); await writeFile(lostPath, saved);
  const lost = await running.service.open(lostPath);
  const page = await browser.newPage();
  let releaseCheck!: () => void;
  const checkHeld = new Promise<void>(resolve => { releaseCheck = resolve; });
  await page.route("**/api/file", async route => {
    if (route.request().method() !== "PUT") { await checkHeld; return route.fallback(); }
    await route.fetch();
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "outcome_unknown", message: "Save not yet confirmed; read the current file before retrying.", details: { outcome: "outcome_unknown", retrySafe: false } } }) });
  });
  await page.goto((await running.launchView(lost.documentId)).url);
  await interactive(page);
  await page.locator(".ProseMirror p").filter({ hasText: "Saved text." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" First edit.");
  await page.locator("#notice").filter({ hasText: "Save not yet confirmed" }).waitFor();
  await page.keyboard.type(" Follow-up.");
  const firstSaved = await readFile(lostPath, "utf8");
  assert(firstSaved.includes("First edit.") && !firstSaved.includes("Follow-up."));
  await writeFile(lostCopy, firstSaved); await relink(lost.documentId, lostCopy);
  releaseCheck();
  await page.unroute("**/api/file");
  await page.getByText(FILE_CONFLICT_MESSAGE).waitFor();
  await page.keyboard.press(saveKey);
  await Bun.sleep(1500);
  assert.equal(await readFile(lostCopy, "utf8"), firstSaved, "The follow-up edit reached the newly chosen file");
  await page.close();
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
console.log("Relink drafts: drafts and unconfirmed saves from before a relink are held for review and write nothing to the new file; a draft from before a move recovers and saves.");
