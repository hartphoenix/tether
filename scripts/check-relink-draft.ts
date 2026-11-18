import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { resolveConfig } from "../src/server/config";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { controlRequest } from "../src/server/lifecycle";
import { RECOVERED_DRAFT_CONFLICT_MESSAGE, RECOVERED_DRAFT_NOTICE } from "../src/web/reader-notices";

// A reader's unsaved draft names the locator generation its text came from. After a relink to a file
// with identical bytes, reopening the view holds the draft for review and writes nothing; after a move,
// which keeps the generation, the draft recovers and saves at the new path.
for (const key of Object.keys(process.env)) if (/^(PASEO_|CMUX_|TETHER_)/.test(key)) delete process.env[key];
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");

const directory = await mkdtemp("/tmp/tether-relink-draft-");
const saved = "# Draft\n\nSaved text.\n", draft = "# Draft\n\nSaved text. Unsaved edit.\n";
let daemon: TetherDaemon | undefined, browser: Browser | undefined;
try {
  const config = resolveConfig({ profile: "relink-draft", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  daemon = await startDaemon({ config, keepAlive: true });
  browser = await chromium.launch();
  const running = daemon;

  /** Open a view, leave an unsaved draft in it, change where the document points, and reopen the view. */
  async function reopenAfter(name: string, change: (path: string, documentId: string) => Promise<string>) {
    const path = join(directory, name, "original.md");
    await mkdir(join(directory, name)); await writeFile(path, saved);
    const opened = await running.service.open(path);
    const launch = await running.launchView(opened.documentId);
    const posted = await fetch(new URL("api/draft", launch.url), { method: "POST", headers: { origin: running.origin, "content-type": "application/json" },
      body: JSON.stringify({ body: draft, baseRevision: (await running.service.read(opened.documentId)).bodyRevision, locationVersion: opened.locationVersion, scroll: 0 }) });
    assert.equal(posted.status, 200);
    const now = await change(path, opened.documentId);
    const page = await browser!.newPage();
    await page.goto(launch.url);
    await page.locator(".ProseMirror").waitFor();
    await Bun.sleep(1500); // Longer than the reader's 600 ms autosave.
    const notice = await page.locator("body").innerText();
    await page.close();
    return { now, original: path, notice };
  }

  const relinked = await reopenAfter("relink", async (_, documentId) => {
    const copy = join(directory, "relink", "copy.md");
    await writeFile(copy, saved);
    await controlRequest(config, "/control/folio/locate", { documentId, target: copy });
    return copy;
  });
  assert(relinked.notice.includes(RECOVERED_DRAFT_CONFLICT_MESSAGE), "A draft from before the relink was not held for review");
  assert.equal(await readFile(relinked.now, "utf8"), saved, "The draft reached the newly chosen file");
  assert.equal(await readFile(relinked.original, "utf8"), saved);

  const moved = await reopenAfter("move", async (path) => {
    const target = join(directory, "move", "moved.md");
    await controlRequest(config, "/control/document/move", { path, target });
    return target;
  });
  assert(moved.notice.includes(RECOVERED_DRAFT_NOTICE) && !moved.notice.includes(RECOVERED_DRAFT_CONFLICT_MESSAGE), "A draft from before a move did not recover");
  const deadline = performance.now() + 5_000;
  while (await readFile(moved.now, "utf8") !== draft && performance.now() < deadline) await Bun.sleep(50);
  assert.equal(await readFile(moved.now, "utf8"), draft, "The recovered draft did not save at the moved path");
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
console.log("Relink drafts: a draft from before a relink is held for review and writes nothing; one from before a move recovers and saves.");
