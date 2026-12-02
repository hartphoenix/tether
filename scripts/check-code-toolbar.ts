import "./no-system-browser";
/** Desktop code blocks: compact controls, individual hover/focus labels, real actions. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { builtInDesign, tetherDesign } from '../src/shared/themes';
import { interfaceScaleFactor } from '../src/shared/interface-scale';

if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
      timeout: 240_000, killSignal: 'SIGKILL',
    });
    assert.equal(await child.exited, 0, `${engine} code toolbar checks failed`);
  }
  process.exit(0);
}
assert(['chromium', 'webkit'].includes(process.env.ENGINE));
const root = await mkdtemp('/tmp/tether-codebar-');
const out = process.env.OUT_DIR;
if (out) await mkdir(out, { recursive: true });
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(root, 'runtime'), configDir: join(root, 'config') }), web: await createWebBundleResponder() });
const browser = await (process.env.ENGINE === 'chromium' ? chromium : webkit).launch();
const custom = { ...tetherDesign(false), id: 'custom-codebar', name: 'Codebar sage' };
custom.colors.primary = '#385c40'; custom.colors.selected = '#d6e8d9'; custom.colors.annotation = '#e5ad5b';
custom.colors.background = '#f4f7ef'; custom.colors.surface = '#e9eee4';
try {
  await daemon.ready;
  const path = join(root, 'codebar.md');
  await writeFile(path, '# Code controls\n\n```mermaid\nflowchart LR\n A[Read] --> B[Review]\n```\n\n```ts\nconst answer = 42;\n```\n');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
  await page.bringToFront();
  const blocks = page.locator('.milkdown-code-block');
  const diagram = blocks.first(), code = blocks.nth(1);
  await diagram.locator('.wm-mermaid svg').waitFor();
  await diagram.locator('.wm-visual-note.tether-tool-button').waitFor();
  // Narrow only the document blocks; the desktop viewport and host stay unchanged.
  await page.addStyleTag({ content: '#editor[data-wm-designed] .ProseMirror { max-width: 900px; } .milkdown .milkdown-code-block { width: var(--test-code-width); max-width: 100%; box-sizing: border-box; }' });
  for (const theme of ['tether', 'tether-dark', 'paseo-midnight', 'custom-codebar'] as const) {
    await page.evaluate(async ({ theme, custom }) => {
      const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme, saveTheme: custom }) });
      if (!response.ok) throw Error('Theme update failed');
    }, { theme, custom });
    const design = builtInDesign(theme) ?? custom;
    await page.waitForFunction(background => document.documentElement.style.getPropertyValue('--wm-color-background') === background, design.colors.background);
    for (const scale of [.8, 1, 1.8]) {
      await page.evaluate(async uiScale => {
        const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uiScale }) });
        if (!response.ok) throw Error('Scale update failed');
      }, scale);
      await page.waitForFunction(factor => Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) === factor, interfaceScaleFactor(scale));
      for (const width of [320, 720]) {
        await page.evaluate(width => document.documentElement.style.setProperty('--test-code-width', `${width}px`), width);
        for (const [block, count] of [[diagram, 5], [code, 2]] as const) {
          assert(Math.abs((await block.boundingBox())!.width - width) < .1, 'Fixture must exercise the requested block width');
          const buttons = block.locator('.tools button.tether-tool-button');
          assert.equal(await buttons.count(), count);
          const geometry = await buttons.evaluateAll(buttons => buttons.map(button => {
            const box = button.getBoundingClientRect(), toolbar = button.closest('.tools')!.getBoundingClientRect();
            const icon = button.querySelector('svg')!.getBoundingClientRect();
            const texts = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
            let textWidth = 0;
            while (texts.nextNode()) {
              if (texts.currentNode.parentElement?.closest('.tether-pill, svg')) continue;
              const range = document.createRange(); range.selectNode(texts.currentNode);
              textWidth += range.getBoundingClientRect().width;
            }
            return { x: box.x, y: box.y, right: box.right, width: box.width, height: box.height, toolbar: { left: toolbar.left, right: toolbar.right }, icon: { width: icon.width, left: icon.left, right: icon.right }, textWidth };
          }));
          for (const [index, box] of geometry.entries()) {
            const label = `${theme} ${scale} ${width} button ${index}`;
            assert(Math.abs(box.width - 32 * interfaceScaleFactor(scale)) < .1, `${label}: wrong control size`);
            assert(Math.abs(box.height - box.width) < .1 && Math.abs(box.y - geometry[0]!.y) < .1, `${label}: wrapped control`);
            assert(box.x >= box.toolbar.left - .1 && box.right <= box.toolbar.right + .1, `${label}: toolbar overflow`);
            assert(box.icon.width > 0 && box.icon.left >= box.x && box.icon.right <= box.right, `${label}: clipped icon`);
            assert(Math.abs(box.icon.width - 18 * interfaceScaleFactor(scale)) < .1, `${label}: icon did not scale`);
            assert.equal(box.textWidth, 0, `${label}: inline label still occupies space`);
            if (index) assert(box.x >= geometry[index - 1]!.right, `${label}: overlapping controls`);
          }
          for (const button of await buttons.all()) {
            const label = await button.getAttribute('aria-label'); assert(label);
            assert.equal(await button.getAttribute('title'), null);
            await button.hover();
            const pill = button.locator('.tether-pill'); await pill.waitFor();
            assert.equal(await pill.textContent(), label);
            assert.equal(await page.locator('.tether-pill:visible').count(), 1, 'Only the hovered control exposes its label');
            assert.equal(await pill.evaluate(node => node.matches(':popover-open')), true);
            await page.mouse.move(5, 5); await pill.waitFor({ state: 'hidden' });
          }
          // Start at the language control, then use actual Tab navigation through the row.
          await buttons.first().focus();
          for (let index = 0; index < count; index++) {
            const button = buttons.nth(index);
            assert.equal(await button.evaluate(node => node === document.activeElement), true);
            await button.locator('.tether-pill').waitFor();
            assert.equal(await page.locator('.tether-pill:visible').count(), 1, 'Only the focused control exposes its label');
            assert.equal(await button.locator('.tether-pill').textContent(), await button.getAttribute('aria-label'));
            if (index < count - 1) await page.keyboard.press('Tab');
          }
          await page.keyboard.press('Escape');
          assert.equal(await page.locator('.tether-pill:visible').count(), 0);
          await buttons.last().evaluate(node => (node as HTMLElement).blur());
          await buttons.first().focus();
          await buttons.last().hover();
          assert.equal(await page.locator('.tether-pill:visible').count(), 1, 'Hover replaces an earlier keyboard tooltip');
          await page.mouse.move(5, 5);
          await buttons.first().evaluate(node => (node as HTMLElement).blur());
        }
        if (out && process.env.ENGINE === 'chromium' && scale === 1.8) {
          await diagram.locator('.preview-toggle-button').hover();
          await page.screenshot({ path: join(out, `${theme}-${width}.png`), animations: 'disabled' });
          await page.mouse.move(5, 5);
        }
      }
    }
    console.log(`PASS ${process.env.ENGINE} ${theme}: 320/720px blocks × 80/100/180% interface; hover and keyboard labels`);
  }
  await diagram.getByRole('button', { name: 'Edit', exact: true }).click();
  await diagram.locator('.cm-content').waitFor();
  const hide = diagram.getByRole('button', { name: 'Hide', exact: true });
  await hide.hover(); assert.equal(await hide.locator('.tether-pill').textContent(), 'Hide');
  await hide.click(); await diagram.locator('.cm-content').waitFor({ state: 'hidden' });
  const viewer = page.locator('.wm-diagram-viewer');
  const closeWithEscape = async (action: string) => {
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' }).catch(cause => {
      throw new Error(`${action}: Escape did not close the viewer`, { cause });
    });
  };
  await diagram.getByRole('button', { name: 'Expand diagram' }).click();
  await viewer.waitFor();
  await closeWithEscape('Expand diagram');
  await diagram.getByRole('button', { name: 'Add note', exact: true }).click();
  // Note prepares/captures asynchronously. Escape before it is ready races
  // selection startup and tests ordinary viewer dismissal instead of cancellation.
  await page.locator('.wm-diagram-viewer.is-selecting-region').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.wm-diagram-viewer:not(.is-selecting-region)').waitFor();
  assert(await viewer.isVisible(), 'Note: cancelling selection must keep the viewer open');
  assert.equal(await viewer.locator('.wm-diagram-controls').getByRole('button', { name: 'Add note', exact: true }).getAttribute('aria-pressed'), 'false');
  await closeWithEscape('Note after cancelling selection');
  await code.locator('.language-button').click();
  await code.locator('.language-list-item').filter({ hasText: /^JavaScript$/ }).click();
  await code.getByRole('button', { name: 'Language: JavaScript', exact: true }).waitFor();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { document.documentElement.dataset.copied = text; } } }));
  await code.getByRole('button', { name: 'Copy', exact: true }).click();
  assert.match(await page.locator('html').getAttribute('data-copied') ?? '', /const answer = 42;/);
  assert.deepEqual(errors, []);
  console.log(`PASS ${process.env.ENGINE}: preview/source, Expand Escape closes, Add note Escape cancels then closes, language change, copy`);
} finally {
  await browser.close(); await daemon.stop(); await rm(root, { recursive: true, force: true });
}
