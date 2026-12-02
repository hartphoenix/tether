import "./no-system-browser";
import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';
/** Desktop thread filter, batch mutation and header menu checks against a disposable daemon. */
import assert from 'node:assert/strict';
import { checkBatchLayout } from '../tests/browser/batch-layout';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { builtInDesign, tetherDesign } from '../src/shared/themes';
import { markdownProjection, markdownProjectionDetails } from '../src/server/quote-anchor';
import { createAnchor, type DerivedThread } from '../src/core/annotation-ledger';
import { encodePng } from '../src/documents/visual-png';

// Bun can stall WebKit after Chromium closes in the same process on macOS; run each engine in its own.
if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit' });
    if (await child.exited !== 0) throw new Error(`${engine} thread-control checks failed`);
  }
  process.exit(0);
}

const scratch = await mkdtemp(join(tmpdir(), 'tether-thread-controls-'));
let moves = 0;
const daemon = createDaemon({ pickMoveDirectory: async () => { moves++; return null; }, config: resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') }), web: await createWebBundleResponder() });
const out = process.env.OUT_DIR;
const custom = { ...tetherDesign(false), id: 'custom-thread-sage', name: 'Thread sage' };
custom.colors.primary = '#385c40'; custom.colors.selected = '#d6e8d9'; custom.colors.background = '#f4f7ef'; custom.colors['surface-low'] = '#e9eee4';
try {
  await daemon.ready;
  if (out) await mkdir(out, { recursive: true });
  for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]] as const) {
    if (process.env.ENGINE && process.env.ENGINE !== engineName) continue;
    const browser = await engine.launch();
    try {
      const path = join(scratch, `${engineName}.md`);
      await writeFile(path, '# Threads\n\nAlpha passage.\n\n' + 'Spacing paragraph.\n\n'.repeat(24) + 'Beta passage.\n\nGamma passage.\n\n' + 'More context.\n\n'.repeat(24));
      const grant = await daemon.service.open(path);
      const snapshot = await daemon.service.read(grant.documentId);
      for (const [exact, actor, body] of [['Alpha passage.', 'assistant', 'A question about zebras.'], ['Beta passage.', 'human', 'My own note.'], ['Gamma passage.', 'assistant', 'Completed work.']]) {
        const start = markdownProjection(snapshot.body).indexOf(exact!);
        await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: actor!, body: body!, expectedBodyRevision: snapshot.bodyRevision,
          anchor: { exact: exact!, prefix: '', suffix: '', projectionStart: start, projectionEnd: start + exact!.length, bodyRevision: snapshot.bodyRevision } });
      }
      const threads = async () => (await daemon.service.read(grant.documentId)).annotations.threads as DerivedThread[];
      const initial = await threads();
      const resolvedId = initial.find(thread => thread.anchor.exact === 'Gamma passage.')!.id;
      await daemon.service.appendEvent({ type: "resolve",  documentId: grant.documentId, actor: 'human', threadId: resolvedId });
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      page.setDefaultTimeout(15000);
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto((await daemon.launchView(grant.documentId)).url);
      await page.locator('.ProseMirror').waitFor();
      await page.locator('#note').click();
      const rail = page.locator('.wm-annotation-rail');
      const cards = rail.locator('.wm-thread-card');
      const filter = rail.getByRole('button', { name: 'Filter threads', exact: true });
      const batch = rail.getByRole('button', { name: 'Select threads', exact: true });
      const search = rail.getByRole('textbox', { name: 'Filter threads or authors' });
      const chip = (name: string) => rail.locator('.wm-thread-filter-states').getByRole('button', { name, exact: true });
      const count = async (expected: number) => {
        try { await page.waitForFunction(n => document.querySelectorAll('.wm-annotation-rail .wm-thread-card').length === n, expected); }
        catch (error) { throw new Error(`Expected ${expected} cards, got ${await cards.count()}`, { cause: error }); }
      };
      // A wall-clock delay can sample a hidden checkbox's negative offset while the
      // gutter is entering/exiting. Settle both ends before changing width or scale.
      const setBatchMode = async (enabled: boolean) => {
        assert.equal(await batch.getAttribute('aria-pressed'), String(!enabled), 'Unexpected batch state before toggle');
        await batch.click();
        await page.waitForFunction(enabled => {
          const rail = document.querySelector('.wm-annotation-rail')!;
          const heading = rail.querySelector('.wm-rail-heading')!;
          const checkbox = rail.querySelector('.wm-select-all')!;
          const style = getComputedStyle(checkbox);
          return rail.classList.contains('is-batch') === enabled
            && rail.querySelector('.wm-thread-batch')!.getAttribute('aria-pressed') === String(enabled)
            && style.visibility === (enabled ? 'visible' : 'hidden')
            && Number(style.opacity) === (enabled ? 1 : 0)
            && [heading, checkbox].every(node => node.getAnimations().every(animation => animation.playState === 'finished'));
        }, enabled);
        if (enabled) await checkBatchLayout(rail);
      };
      const resolvedHighlights = page.locator('.wm-annotation-resolved');
      await count(2);
      // State actions must survive a real pointer press without activating Reply.
      const actionId = initial.find(thread => thread.anchor.exact === 'Alpha passage.')!.id;
      const actionCard = rail.locator(`.wm-thread-card[data-thread-id="${actionId}"]`);
      await actionCard.locator('.wm-thread-summary').click();
      assert.equal(await actionCard.locator('.tether-reply.is-active').count(), 0);
      await actionCard.getByRole('button', { name: 'Resolve', exact: true }).click({ delay: 120 });
      await count(1);
      assert.equal((await threads()).find(thread => thread.id === actionId)!.status, 'resolved', 'Unfocused Resolve must reach the daemon');
      await filter.click(); await chip('Resolved').click();
      await actionCard.locator('.wm-thread-summary').click();
      assert.equal(await actionCard.locator('.tether-reply.is-active').count(), 0);
      await actionCard.getByRole('button', { name: 'Reopen', exact: true }).click({ delay: 120 });
      await count(1);
      await actionCard.waitFor({ state: 'detached' });
      assert.equal((await threads()).find(thread => thread.id === actionId)!.status, 'open', 'Unfocused Reopen must reach the daemon');
      await filter.click(); await count(2);
      assert.equal(await resolvedHighlights.count(), 0);
      await filter.click(); await count(2);
      assert.deepEqual(await rail.locator('.wm-thread-filter-states button').allTextContents(), ['Open', 'Resolved', 'All']);
      assert.equal(await chip('Open').getAttribute('aria-pressed'), 'true');
      assert.equal(await search.evaluate(node => getComputedStyle(node).outlineStyle), 'none', 'Search uses the shared field without a browser focus outline');
      await chip('All').click(); await count(3);
      assert(await resolvedHighlights.count() > 0, 'All must show resolved canvas highlights');
      await search.fill('ZEBRA'); await count(1);
      assert(await resolvedHighlights.count() > 0, 'List search must not erase resolved canvas context');
      await rail.getByRole('button', { name: 'Clear filter', exact: true }).click(); await count(3);
      await chip('Open').click(); await count(2);
      await chip('Resolved').click(); await count(1);
      assert(await resolvedHighlights.count() > 0);
      // Both resolved-visible modes use the same selection skin and card navigation.
      const resolvedHighlight = page.locator(`.wm-annotation-highlight[data-wm-annotation-id="${resolvedId}"]`);
      const resolvedCard = rail.locator(`[data-thread-id="${resolvedId}"]`);
      for (const mode of ['Resolved', 'All']) {
        await chip(mode).click();
        const idleColor = await resolvedHighlight.evaluate(node => getComputedStyle(node).backgroundColor);
        await resolvedHighlight.click();
        assert(await resolvedHighlight.evaluate(node => node.classList.contains('is-selected')));
        assert.notEqual(await resolvedHighlight.evaluate(node => getComputedStyle(node).backgroundColor), idleColor);
        assert.equal(await resolvedHighlight.evaluate(node => getComputedStyle(node).opacity), '1');
        await resolvedCard.locator('.wm-thread-summary').click(); // Collapse before navigating back.
        const scroller = page.locator('.wm-document-scroll');
        await scroller.evaluate(node => { node.scrollTop = 0; });
        const left = await scroller.evaluate(node => node.scrollLeft);
        await resolvedCard.locator('.wm-thread-summary').click();
        await page.waitForFunction(id => {
          const target = document.querySelector(`.wm-annotation-highlight[data-wm-annotation-id="${id}"]`)!.getBoundingClientRect();
          const viewport = document.querySelector('.wm-document-scroll')!.getBoundingClientRect();
          return Math.abs((target.top + target.bottom) / 2 - (viewport.top + viewport.bottom) / 2) < 2;
        }, resolvedId).catch(async error => {
          console.error(mode, await resolvedHighlight.boundingBox(), await scroller.boundingBox(), await scroller.evaluate(node => ({ top: node.scrollTop, height: node.scrollHeight })), await resolvedCard.getAttribute('class'));
          throw error;
        });
        assert.equal(await scroller.evaluate(node => node.scrollLeft), left, 'Card navigation must preserve horizontal position');
        await resolvedCard.locator('.wm-thread-summary').click();
      }
      const openId = initial.find(thread => thread.anchor.exact === 'Beta passage.')!.id;
      await rail.locator(`[data-thread-id="${openId}"] .wm-thread-summary`).click();
      await page.waitForFunction(id => {
        const target = document.querySelector(`.wm-annotation-highlight[data-wm-annotation-id="${id}"]`)!.getBoundingClientRect();
        const viewport = document.querySelector('.wm-document-scroll')!.getBoundingClientRect();
        return Math.abs((target.top + target.bottom) / 2 - (viewport.top + viewport.bottom) / 2) < 2;
      }, openId);
      await chip('Resolved').click();
      await page.locator(`.wm-annotation-highlight[data-wm-annotation-id="${initial.find(thread => thread.anchor.exact === 'Alpha passage.')!.id}"]`).click();
      await count(2);
      assert.equal(await chip('Open').getAttribute('aria-pressed'), 'true', 'A highlight must reveal a thread hidden by the list filter');
      assert.equal(await rail.locator('.wm-thread-card.is-active').count(), 1);
      await chip('Resolved').click();
      await search.fill('nothing matches'); await count(0);
      assert.equal(await rail.locator('.wm-empty-notes').textContent(), 'No threads match.');
      await filter.click(); await count(2);
      assert.equal(await resolvedHighlights.count(), 0);
      await filter.click(); await count(2);
      assert.equal(await search.inputValue(), '');
      assert.equal(await chip('Open').getAttribute('aria-pressed'), 'true');
      await chip('All').click(); await count(3);

      await setBatchMode(true);
      const bar = rail.locator('.wm-thread-batch-bar');
      assert(await bar.getByRole('button', { name: 'Resolve', exact: true }).isDisabled());
      await cards.first().getByRole('checkbox').check();
      assert(await rail.getByRole('checkbox', { name: 'Select all threads', exact: true }).evaluate((el: HTMLInputElement) => el.indeterminate));
      await rail.getByRole('checkbox', { name: 'Select all threads', exact: true }).check();
      assert.equal(await bar.getByRole('status').textContent(), '3 selected');
      await bar.getByRole('button', { name: 'Resolve', exact: true }).click();
      await bar.waitFor({ state: 'hidden' });
      assert((await threads()).every(thread => thread.status === 'resolved'), 'Batch Resolve must persist');
      await chip('Resolved').click(); await count(3);
      await setBatchMode(true);
      await rail.getByRole('checkbox', { name: 'Select all threads', exact: true }).check();
      assert(await bar.getByRole('button', { name: 'Resolve', exact: true }).isDisabled());
      await bar.getByRole('button', { name: 'Reopen', exact: true }).click();
      await bar.waitFor({ state: 'hidden' }); await count(0);
      assert((await threads()).every(thread => thread.status === 'open'), 'Batch Reopen must persist');
      await chip('All').click(); await count(3);

      // Zoom lives only in the reader toolbar; the drawer retains its file menu.
      assert.equal(await page.getByRole('button', { name: 'Thread zoom', exact: true }).count(), 0);
      assert.equal(await page.locator('.wm-thread-sizing-menu').count(), 0);
      await rail.getByRole('button', { name: 'File actions', exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.locator('.wm-file-menu').waitFor({ state: 'visible' });
      assert(await page.locator('.wm-file-menu').evaluate(menu => menu.contains(document.activeElement)));
      await page.keyboard.press('Escape');
      await page.locator('.wm-file-menu').waitFor({ state: 'hidden' });
      await rail.getByRole('button', { name: 'File actions', exact: true }).click();
      for (const name of ['Copy file path', 'Move file…', 'Export with annotations']) assert(await page.locator('.wm-file-menu').getByRole('button', { name, exact: true }).isVisible());
      const previousMoves = moves;
      const moved = page.waitForResponse(response => response.url().endsWith('/api/file/move'));
      await page.locator('.wm-file-menu').getByRole('button', { name: 'Move file…', exact: true }).click();
      await moved;
      assert.equal(moves, previousMoves + 1, 'Overflow must invoke the existing file move path');

      for (const theme of ['tether', 'tether-dark', 'paseo-midnight', 'custom-thread-sage'] as const) {
        const design = theme === 'custom-thread-sage' ? custom : builtInDesign(theme)!;
        await page.evaluate(async mutation => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
          if (!response.ok) throw Error('Theme save failed');
        }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
        await page.waitForFunction(colors => document.documentElement.style.getPropertyValue('--wm-color-background') === colors.background, design.colors);
        await setBatchMode(true); await cards.first().getByRole('checkbox').check();
        await page.waitForTimeout(220);
        if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-filters-batch.png`) });
        await setBatchMode(false);
        await rail.getByRole('button', { name: 'File actions', exact: true }).click();
        await page.locator('.wm-file-menu').waitFor({ state: 'visible' });
        await page.waitForTimeout(220);
        if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-overflow.png`) });
        await page.keyboard.press('Escape');
      }
      // Saved narrow drawers and interface zoom keep every header control reachable.
      for (const width of [228, 300, 440]) for (const scale of [interfaceScale.min, 1, interfaceScale.max, 1 / interfaceScale.base]) {
        await page.evaluate(({ width, scale }) => {
          document.querySelector<HTMLElement>('#workspace')!.style.setProperty('--wm-saved-rail-width', `${width}px`);
          document.documentElement.style.setProperty('--wm-ui-scale', String(scale));
        }, { width, scale: interfaceScaleFactor(scale) });
        await setBatchMode(true);
        const layout = await rail.locator('.wm-rail-header-row').evaluate(row => {
          const bounds = row.getBoundingClientRect();
          const title = document.createRange(); title.selectNodeContents(row.querySelector('h2')!);
          return { batch: row.closest('aside')!.classList.contains('is-batch'), margin: getComputedStyle(row.querySelector('.wm-rail-heading')!).marginLeft, visibility: getComputedStyle(row.querySelector('input')!).visibility, left: bounds.left, right: bounds.right, boxes: [title.getBoundingClientRect(), ...[...row.querySelectorAll('button,input')].map(node => node.getBoundingClientRect())]
            .map(box => ({ left: box.left, right: box.right, top: box.top, bottom: box.bottom })) };
        });
        for (const box of layout.boxes) assert(box.left >= layout.left - 1 && box.right <= layout.right + 1, `Header clipped at width=${width}, scale=${scale}: ${JSON.stringify(layout)}`);
        for (let i = 0; i < layout.boxes.length; i++) for (const other of layout.boxes.slice(i + 1)) {
          const box = layout.boxes[i]!;
          assert(box.right <= other.left + 1 || other.right <= box.left + 1 || box.bottom <= other.top + 1 || other.bottom <= box.top + 1, `Header controls overlap at width=${width}, scale=${scale}`);
        }
        await setBatchMode(false);
      }
      await page.evaluate(scale => {
        document.querySelector<HTMLElement>('#workspace')!.style.setProperty('--wm-saved-rail-width', '300px');
        document.documentElement.style.setProperty('--wm-ui-scale', String(scale));
      }, interfaceScaleFactor());

      // Closing either the filter or drawer resets all ephemeral filtering.
      await search.fill('zebra'); await chip('All').click();
      await rail.getByRole('button', { name: 'Hide threads', exact: true }).click();
      await page.locator('#note').click();
      assert.equal(await filter.getAttribute('aria-expanded'), 'false');
      await filter.click(); assert.equal(await search.inputValue(), '');
      assert.equal(await chip('Open').getAttribute('aria-pressed'), 'true');
      // Persist a resolved image region directly so this visibility check does not depend on drawing/capture.
      const pixels = encodePng({ width: 120, height: 80, data: new Uint8Array(120 * 80 * 4).fill(255) });
      const hash = 'sha256:' + createHash('sha256').update(pixels).digest('hex');
      await writeFile(join(scratch, 'region.png'), pixels);
      const visualPath = join(scratch, `${engineName}-region.md`);
      await writeFile(visualPath, '# Regions\n\n![Region](region.png)\n');
      const visualGrant = await daemon.service.open(visualPath);
      const visualDocument = await daemon.service.read(visualGrant.documentId);
      const { projection, blocks } = markdownProjectionDetails(visualDocument.body);
      const block = blocks[0]!;
      const created = await daemon.service.appendEvent({ type: "note",  documentId: visualGrant.documentId, actor: 'assistant', body: 'Resolved region',
        expectedBodyRevision: visualDocument.bodyRevision, currentVisualRevision: hash, evidenceData: pixels.toString('base64'),
        anchor: { ...createAnchor(projection, block.start, block.end, visualDocument.bodyRevision),
          visual: { version: 1, kind: 'image', source: 'region.png', occurrences: 1, sourceRevision: hash, layoutRevision: hash,
            evidence: hash, width: 120, height: 80, region: { x: .1, y: .1, width: .5, height: .5 } } } });
      const visualThread = (created.annotations.threads as DerivedThread[])[0]!;
      await daemon.service.appendEvent({ type: "resolve",  documentId: visualGrant.documentId, actor: 'human', threadId: visualThread.id });
      await page.goto((await daemon.launchView(visualGrant.documentId)).url);
      await page.locator('.milkdown-image-block img').waitFor();
      await page.locator('#note').click();
      const regions = page.locator('.milkdown-image-block .wm-visual-region');
      assert.equal(await regions.count(), 0);
      await filter.click(); await regions.waitFor({ state: 'detached' });
      await chip('Resolved').click(); await regions.waitFor();
      await chip('Open').click(); await regions.waitFor({ state: 'detached' });
      await chip('All').click(); await regions.waitFor();
      await filter.click(); await regions.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`PASS ${engineName}: filters, resolved canvas highlights/regions, batch Resolve/Reopen, exclusive header menus, four themes`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
