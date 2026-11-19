import { chromium, webkit, type Page } from "playwright";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import type { DerivedThread } from "../src/core/annotation-ledger";
import { resolveConfig } from "../src/server/config";
import { createWebBundleResponder } from "../src/web/bundle";

const root = await mkdtemp("/tmp/tether-code-annotations-");
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") }), web: await createWebBundleResponder() });
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

async function selectInLine(page: Page, index: number, width: number) {
  const box = (await page.locator(".cm-line").nth(index).boundingBox())!;
  await page.mouse.move(box.x + 8, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + width, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
}

try {
  await daemon.ready;
  await mkdir(join(root, "docs"));
  for (const [name, engine] of [["chromium", chromium], ["webkit", webkit]] as const) {
    const path = join(root, "docs", `${name}.md`);
    await writeFile(path, "# Code\n\nProse.\n\n```js\nconst alpha = 1;\nconst beta = 2;\n```\n");
    const browser = await engine.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
      const grant = await daemon.service.open(path);
      await page.goto((await daemon.launchView(grant.documentId)).url);
      await page.waitForSelector(".milkdown-code-block .cm-content");
      const lineHeight = (await page.locator(".cm-line").first().boundingBox())!.height;

      await selectInLine(page, 0, 80);
      const visible = await page.evaluate(() => {
        const line = document.querySelector(".cm-line.cm-activeLine");
        const selection = document.querySelector(".cm-selectionBackground");
        return Boolean(selection?.getBoundingClientRect().width) && (!line || getComputedStyle(line).backgroundColor === "rgba(0, 0, 0, 0)");
      });
      check(visible, `${name}: code selection is hidden behind the active line`);

      await page.locator(".wm-code-comment-toolbar [data-toolbar-item=comment]").dispatchEvent("pointerdown");
      await page.locator(".wm-comment-popover textarea").fill("a note");
      await page.getByRole("button", { name: "Comment", exact: true }).last().click();
      await page.waitForSelector(".cm-line .wm-annotation-highlight");
      await page.waitForSelector(".cm-line .wm-annotation-count");
      await page.locator(".cm-selectionBackground").waitFor({ state: "detached" });
      check(!(await page.locator(".cm-selectionBackground").count()), `${name}: the commented code stayed selected after saving`);
      check((await page.locator(".cm-line").first().boundingBox())!.height === lineHeight, `${name}: the comment badge changed the code line height`);

      for (const target of [".cm-line .wm-annotation-highlight", ".cm-line .wm-annotation-count"]) {
        await page.locator(target).first().click();
        await page.locator(".wm-comment-popover").waitFor({ state: "visible" });
        await page.locator(".wm-comment-popover").getByRole("button", { name: "Cancel" }).click();
        await page.locator(".wm-comment-popover").waitFor({ state: "hidden" });
      }
      const thread = ((await daemon.service.read(grant.documentId)).annotations.threads as DerivedThread[])[0]!;
      await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'human', threadId: thread.id, body: 'Received follow-up' });
      await page.locator('.wm-thread-count').filter({ hasText: /^2$/ }).waitFor({ state: 'attached' });
      await page.locator('.cm-line .wm-annotation-highlight').first().click();
      check(await page.locator('.wm-annotation-rail').getAttribute('data-open') === 'true', `${name}: received code thread did not open the drawer`);
      check(!(await page.locator('.wm-thread-popover').count()), `${name}: received code thread opened a popover`);
      check(await page.locator('.cm-content').evaluate(node => node === document.activeElement), `${name}: code editor does not own focus`);
      const caret = () => page.evaluate(() => {
        const selection = getSelection()!, node = selection.anchorNode!;
        const line = node.parentElement!.closest('.cm-line')!;
        const range = document.createRange(); range.setStart(line, 0); range.setEnd(node, selection.anchorOffset);
        return { line: [...document.querySelectorAll('.cm-line')].indexOf(line), offset: range.toString().length };
      });
      const before = await caret();
      await page.keyboard.press('ArrowRight');
      const within = await caret();
      check(within.line === 0 && within.offset === before.offset + 1, `${name}: caret did not move within the commented passage`);
      check(await page.locator('.cm-line .wm-annotation-highlight.is-selected').count() === 1, `${name}: moving within the passage deselected its thread`);
      check(await page.locator('.wm-thread-card.is-active .wm-thread-summary').getAttribute('aria-expanded') === 'true', `${name}: moving within the passage collapsed its thread`);
      await page.keyboard.press('ArrowDown');
      check((await caret()).line === 1, `${name}: caret did not leave the commented line`);
      await page.waitForFunction(() => !document.querySelector('.wm-annotation-highlight.is-selected, .wm-thread-card.is-active'));
      check(await page.locator('.wm-thread-summary').getAttribute('aria-expanded') === 'false', `${name}: leaving the passage did not collapse its thread`);
      console.log(`${name}: code selection, highlight, badge, received drawer and nested caret deselection passed`);
    } finally {
      await browser.close();
    }
  }
} finally {
  await daemon.stop();
  await rm(root, { recursive: true, force: true });
}
