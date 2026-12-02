import "./no-system-browser";
/** Real browser check: a reader opened at a heading's link fragment, or following one inside the document, reaches that heading. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit, type Page } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { linkFragment } from "../src/shared/link-fragment";

// Isolate engines so Bun cannot strand WebKit's launch after Chromium exits in the same runtime.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: "inherit", stderr: "inherit", timeout: 180_000, killSignal: "SIGKILL",
    });
    assert.equal(await child.exited, 0, `${engine}: heading link checks failed`);
  }
  process.exit(0);
}
const engine = process.env.TETHER_CHECK_ENGINE;
assert(engine === "chromium" || engine === "webkit", "Unknown heading link check engine");

const filler = Array.from({ length: 80 }, (_, index) => `Filler paragraph ${index + 1}.`).join("\n\n");
const directory = await mkdtemp("/tmp/tether-heading-links-");
const folder = join(directory, "docs"), path = join(folder, "plan.md");
await mkdir(folder);
await writeFile(path, `# Plan\n\nJump to [[#Second Heading]] or [[#third-part]].\n\n${filler}\n\n## Second Heading\n\nSecond body.\n\n${filler}\n\n## Third part\n\nThird body.\n\n${filler}\n`);
const daemon = await startDaemon({ config: resolveConfig({ profile: `heading-links-${engine}`, runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") }), keepAlive: true });
const browser = await (engine === "webkit" ? webkit : chromium).launch();

/** The heading's top lies inside the visible part of the reader's scroller, near its top. */
const reached = (page: Page, id: string) => page.waitForFunction(id => {
  const heading = document.getElementById(id);
  const scroller = heading?.closest<HTMLElement>(".wm-document-scroll") ?? document.scrollingElement as HTMLElement | null;
  if (!heading || !scroller) return false;
  const offset = heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return scroller.scrollTop > 0 && offset >= -2 && offset < scroller.clientHeight / 3;
}, id, { timeout: 10_000 });

try {
  const grant = await daemon.service.open(path);
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
  // The fragment api/open appends for [[plan.md#Second Heading]], as a cmux reader receives it.
  const fragment = linkFragment("plan.md#Second Heading", "wikilink");
  assert.equal(fragment, "#Second%20Heading");
  await page.goto((await daemon.launchView(grant.documentId)).url + fragment);
  await page.locator(".ProseMirror").filter({ hasText: "Second body." }).waitFor();
  await reached(page, "second-heading");

  // An exact ID still matches first.
  await page.goto((await daemon.launchView(grant.documentId)).url + "#third-part");
  await page.locator(".ProseMirror").filter({ hasText: "Third body." }).waitFor();
  await reached(page, "third-part");

  // Following a heading link inside the document.
  await page.goto((await daemon.launchView(grant.documentId)).url);
  await page.locator(".ProseMirror").filter({ hasText: "Second body." }).waitFor();
  await page.locator(".ProseMirror a", { hasText: "Second Heading" }).first().click();
  await reached(page, "second-heading");
  assert.equal(await page.locator("#notice").textContent().then(text => text?.trim() ?? ""), "");
  console.log(`${engine}: heading links reach their headings.`);
} finally {
  await browser.close();
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
