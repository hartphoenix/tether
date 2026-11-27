import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { bodyRevision } from "../src/core/index";
import { resolveConfig } from "../src/server/config";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { macAccountCheck } from "../tests/mac-account";

// The diff review survives a reload: a reader that loads mid-review shows the same changes, the
// same seen marks, its scroll and its drawer. "Since my last read" holds across readers, and the
// human's own saves never show in his review.
for (const key of Object.keys(process.env)) if (/^(PASEO_|CMUX_|TETHER_)/.test(key)) delete process.env[key];
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");

const directory = await mkdtemp("/tmp/tether-reader-reload-");
const path = join(directory, "review.md");
const filler = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i} keeps the page long enough to scroll.`).join("\n\n");
const original = `---\ntitle: a\n---\n\n# Review\n\nAlpha line.\n\nBeta line.\n\n${filler}\n\nOmega line.\n`;
let daemon: TetherDaemon | undefined, browser: Browser | undefined;
const errors: string[] = [];
/** Each `api/reviewed` the reader sent and how it ended, so a missing last read names its cause. */
const recorded: string[] = [];

type Shown = { inserted: string[]; lines: number; scroll: number; drawer: { open: boolean; scroll: number; selected: string | null } };

try {
  const config = resolveConfig({ profile: "reader-reload", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  daemon = await startDaemon({ ...macAccountCheck, config, keepAlive: true });
  browser = await chromium.launch();
  const running = daemon, store = running.service.store;
  await writeFile(path, original);
  const { documentId } = await running.service.open(path);
  const lastRead = () => store.bodyRevisions.lastRead(documentId)?.revision;
  const until = async (check: () => boolean | Promise<boolean>, message: string) => {
    for (const end = performance.now() + 10_000; performance.now() < end; await Bun.sleep(50)) if (await check()) return;
    assert.fail(message);
  };

  const open = async (url: string) => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", error => errors.push(error.message));
    page.on("requestfinished", async request => { if (request.url().endsWith("api/reviewed")) recorded.push(`${(await request.response())?.status()} ${await (await request.response())?.text().catch(() => "")}`); });
    page.on("requestfailed", request => { if (request.url().endsWith("api/reviewed")) recorded.push(`failed: ${request.failure()?.errorText}`); });
    await page.goto(url);
    await ready(page);
    return page;
  };
  const ready = async (page: Page) => {
    await page.locator(".ProseMirror").waitFor();
    await page.waitForFunction(() => !(document.querySelector("#editor") as HTMLElement | null)?.inert);
  };
  /** What the reader shows of the review, its scroll and its drawer, once the margin lines are drawn. */
  const shown = async (page: Page): Promise<Shown> => {
    await page.waitForTimeout(300);
    return page.evaluate(() => ({
      inserted: [...document.querySelectorAll(".tether-review-inserted")].map(node => node.textContent ?? ""),
      lines: document.querySelectorAll(".tether-review-line").length,
      scroll: Math.round(document.querySelector<HTMLElement>(".wm-document-scroll")!.scrollTop),
      drawer: {
        open: document.querySelector<HTMLElement>(".wm-annotation-rail")!.dataset.open === "true",
        scroll: Math.round(document.querySelector<HTMLElement>(".wm-annotation-rail-scroll")!.scrollTop),
        selected: document.querySelector<HTMLElement>(".wm-thread-card.is-active")?.dataset.threadId ?? null,
      },
    }));
  };
  const reviewing = (page: Page) => page.evaluate(() => !document.querySelector<HTMLElement>("#save-review")!.hidden);

  // Opening a document with nothing pending records the version it shows as read.
  const first = await running.launchView(documentId);
  let page = await open(first.url);
  await until(() => lastRead() === bodyRevision(original), "Opening with nothing pending did not record a last read").catch(error => {
    throw new Error(`${error.message}. api/reviewed: ${JSON.stringify(recorded)}; errors: ${JSON.stringify(errors)}; stored: ${JSON.stringify(store.db.query("SELECT seq FROM body_revisions WHERE document_id=?").all(documentId))}`);
  });

  // A comment, so the drawer has a thread to select.
  const passage = page.locator(".ProseMirror p").filter({ hasText: "Beta line." });
  await passage.evaluate(paragraph => {
    const text = paragraph.firstChild as Text, range = document.createRange();
    range.setStart(text, 0); range.setEnd(text, 4);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.locator('[data-toolbar-item="comment"]').click();
  const composer = page.locator(".wm-comment-popover");
  await composer.locator("textarea").fill("A thread for the drawer");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();
  await composer.waitFor({ state: "hidden" });

  // An outside change the review draws nothing for is read where it's shown.
  const retitled = original.replace("title: a", "title: b");
  await writeFile(path, retitled);
  await until(() => lastRead() === bodyRevision(retitled), "A change with nothing to review was not recorded as read");

  // His own save becomes his last read and shows no review.
  await page.locator(".ProseMirror p").filter({ hasText: "Alpha line." }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Human edit.");
  await until(async () => (await readFile(path, "utf8")).includes("Alpha line. Human edit."), "The reader did not save");
  const saved = await readFile(path, "utf8");
  await until(() => lastRead() === bodyRevision(saved), "The human's save did not become his last read");
  assert.equal(await reviewing(page), false, "The human's own save showed as a change");

  // Someone else changes two places; the open reader shows them; he marks the first seen.
  const changed = saved.replace("Beta line.", "Beta line, revised by the agent.").replace("Omega line.", "Omega line, also revised.");
  await writeFile(path, changed);
  await until(() => reviewing(page), "The open reader did not show the change");
  await until(async () => (await shown(page)).lines === 2, "Expected two changes under review");
  await page.locator(".tether-review-line").first().click();
  await until(() => store.bodyRevisions.marks(documentId).length > 0, "The seen mark was not stored");
  assert.equal(lastRead(), bodyRevision(saved), "Marking a change seen moved the last read");

  // Open the drawer, select the thread, scroll both, and let the view store them.
  await page.locator("#comment").click();
  await page.locator(".wm-thread-card").first().locator(".wm-thread-summary").click();
  // Selecting a thread scrolls to its passage; scroll once that motion ends.
  await page.waitForTimeout(1500);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>(".wm-annotation-rail-scroll")!.scrollTop = 30;
    document.querySelector<HTMLElement>(".wm-document-scroll")!.scrollTop = 900;
  });
  await page.waitForTimeout(500);
  const before = await shown(page);
  assert(before.scroll > 0 && before.drawer.scroll > 0, `The scroll didn't take: ${JSON.stringify(before)}`);
  assert.equal(before.lines, 1, "The change marked seen still showed");
  assert(before.inserted.join(" ").includes("also revised"), "The unseen change wasn't shown");
  assert(before.drawer.open && before.drawer.selected, "The drawer wasn't open on a selected thread");

  // Reload: the same review, seen marks, scroll and drawer.
  await page.reload();
  await ready(page);
  assert.deepEqual(await shown(page), before, "A reload changed what the review, scroll or drawer showed");

  // A change made while the reader is closed joins the review on the next load; the earlier mark still applies.
  await page.close();
  const later = changed.replace("Alpha line. Human edit.", "Alpha line. Human edit. Agent addendum.");
  await writeFile(path, later);
  await until(async () => { await running.service.read(documentId); return store.bodyRevisions.latest(documentId)?.revision === bodyRevision(later); }, "The change was not recorded");
  page = await open(first.url);
  const resumed = await shown(page);
  assert.equal(resumed.lines, 2, "A change made while closed did not join the review");
  assert(!resumed.inserted.join(" ").includes("revised by the agent"), "The change marked seen showed again");

  // Another reader shows the same review.
  const second = await running.launchView(documentId);
  const other = await open(second.url);
  assert.deepEqual((await shown(other)).inserted, resumed.inserted, "Another reader showed a different review");

  // Finishing the review in one reader: the other shows none on its next load.
  await other.locator("#save-review").click();
  await until(() => lastRead() === bodyRevision(later), "Finishing the review did not record the last read");
  await until(() => store.bodyRevisions.marks(documentId).length === 0, "Seen marks outlived the last read");
  await page.reload();
  await ready(page);
  assert.equal(await reviewing(page), false, "A document read in one reader showed a review in another");
  await other.close();
  // Let opening settle, as check-reader-events does: subscribing reconciles once.
  await Bun.sleep(1_000);

  // Reverting during a review writes the file back; his revert is never shown back to him.
  await writeFile(path, later.replace("Omega line, also revised.", "Omega line, changed again."));
  await until(() => reviewing(page), "The open reader did not show a change after a review finished elsewhere");
  await page.locator("#revert-review").click();
  await until(async () => (await readFile(path, "utf8")) === later, "Revert did not restore the file");
  await page.reload();
  await ready(page);
  assert.equal(await reviewing(page), false, "His revert showed as a change after a reload");
  await page.close();

  assert.deepEqual(errors, [], "The reader threw");
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
console.log("Reader reload: a reload mid-review keeps its changes, seen marks, scroll and drawer; a change made while closed joins it in any reader; finishing it in one reader clears it in another; the human's saves and reverts never show as changes.");
