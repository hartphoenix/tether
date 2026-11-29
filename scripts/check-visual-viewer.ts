/** Shared viewer controls, filters and region selection against a disposable real reader. */
import assert from 'node:assert/strict';
import { checkBatchLayout } from '../tests/browser/batch-layout';
import { checkBatchMotion } from '../tests/browser/batch-motion';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { createAnchor, type DerivedThread } from '../src/core/annotation-ledger';
import { markdownProjectionDetails } from '../src/server/quote-anchor';
import { builtInDesign, tetherDesign } from '../src/shared/themes';
import type { captureVisual } from '../src/web/visual-capture';
// Keep browser processes and persisted theme/preferences independent. On macOS,
// WebKit can exit during startup after Chromium closes in the same Bun process.
if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
    });
    const code = await child.exited;
    if (code) process.exit(code);
  }
  process.exit(0);
}
const scratch = await mkdtemp('/tmp/tether-visual-viewer-');
const daemon = createDaemon({ config: resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') }), web: await createWebBundleResponder() });
const bundle = await Bun.build({ entrypoints: ['src/web/visual-capture.ts'], target: 'browser', format: 'esm' });
assert(bundle.success);
const captureScript = (await bundle.outputs[0]!.text()).replace(/export\s*\{[^}]*\};?\s*$/, '') + '\nwindow.captureVisual=captureVisual;';
const out = process.env.OUT_DIR;
const custom = { ...tetherDesign(false), id: 'custom-viewer-sage' as const, name: 'Viewer sage' };
custom.colors.primary = '#385c40'; custom.colors.selected = '#d6e8d9'; custom.colors.background = '#f4f7ef'; custom.colors['surface-low'] = '#e9eee4';
try {
  await daemon.ready;
  if (out) await mkdir(out, { recursive: true });
  const imageBytes = await Bun.file('docs/assets/tether-banner-light.png').bytes();
  const sourceRevision = 'sha256:' + createHash('sha256').update(imageBytes).digest('hex');
  await writeFile(join(scratch, 'image.png'), imageBytes);
  for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]] as const) {
    if (process.env.ENGINE && process.env.ENGINE !== engineName) continue;
    const browser = await engine.launch();
    try {
      const path = join(scratch, `${engineName}.md`);
      const markdown = '# Visual review\n\n![Banner](image.png)\n\n```mermaid\nflowchart LR\n A[Draft] --> B[Review] --> C[Publish]\n```\n';
      await writeFile(path, markdown);
      const grant = await daemon.service.open(path);
      const snapshot = await daemon.service.read(grant.documentId);
      const { projection, blocks } = markdownProjectionDetails(snapshot.body);
      // The reader's Content-Security-Policy (19da6e2) refuses inline scripts; this test injects its capture helper.
      const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, bypassCSP: true });
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(45000);
      const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto((await daemon.launchView(grant.documentId)).url);
      await page.locator('.wm-mermaid svg').waitFor();
      await page.addScriptTag({ content: captureScript });
      await page.evaluate(() => Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }));
      const ids: Record<string, string[]> = {};
      for (const kind of ['image', 'mermaid'] as const) {
        const block = blocks.find(b => b.kind === kind)!;
        const capture: Awaited<ReturnType<typeof captureVisual>> = await page.evaluate(async kind => {
          const source = document.querySelector(kind === 'image' ? '.milkdown-image-block img' : '.wm-mermaid svg')!;
          if (source instanceof HTMLImageElement) await source.decode();
          return (window as any).captureVisual(source);
        }, kind);
        ids[kind] = [];
        for (let index = 0; index < 3; index++) {
          const result = await daemon.service.appendEvent({ type: "comment",  documentId: grant.documentId, actor: 'assistant', body: `${kind} ${index}: Please review this region.`, expectedBodyRevision: snapshot.bodyRevision,
            currentVisualRevision: capture.layoutRevision, evidenceData: capture.png,
            anchor: { ...createAnchor(projection, block.start, block.end, snapshot.bodyRevision),
              visual: { version: 1, kind, source: block.source, occurrences: 1, ...capture, ...(kind === 'image' ? { sourceRevision } : {}), region: { x: .05 + index * .3, y: .2, width: .2, height: .6 } } } });
          const thread = (result.annotations.threads as DerivedThread[]).at(-1)!;
          ids[kind]!.push(thread.id);
          if (index === 2) await daemon.service.appendEvent({ type: "resolve",  documentId: grant.documentId, actor: 'human', threadId: thread.id });
        }
      }
      const seen = await daemon.service.read(grant.documentId);
      await daemon.service.markSeen(grant.documentId, { bodyRevision: seen.bodyRevision, threadSequence: seen.annotations.maxSequence });
      for (const kind of ['image', 'mermaid']) for (const id of ids[kind]!.slice(0, 2)) {
        await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'assistant', threadId: id, body: `${kind}: New agent activity` });
      }
      // Reload only after startup traffic finishes; the suite keeps every page error.
      await page.waitForLoadState('networkidle');
      await page.reload();
      await page.locator('.wm-mermaid svg').waitFor();
      for (const theme of ['tether', 'tether-dark', 'paseo-midnight', custom.id] as const) {
        const design = theme === custom.id ? custom : builtInDesign(theme)!;
        await page.evaluate(async mutation => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
          if (!response.ok) throw Error('Theme save failed');
        }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
        await page.waitForFunction(color => document.documentElement.style.getPropertyValue('--wm-color-background') === color, design.colors.background);
        for (const kind of ['image', 'mermaid'] as const) {
          const [first, second, resolved] = ids[kind]!;
          if (kind === 'image') await page.locator(`.milkdown-image-block .wm-visual-region[data-thread-id="${first}"] button`).click();
          else await page.getByRole('button', { name: 'Expand diagram', exact: true }).click();
          const viewer = page.locator('dialog.wm-diagram-viewer');
          const rail = viewer.locator('.wm-annotation-rail');
          const region = (id: string) => viewer.locator(`.wm-visual-region[data-thread-id="${id}"]`);
          const card = (id: string) => rail.locator(`.wm-thread-card[data-thread-id="${id}"]`);
          const filter = rail.getByRole('button', { name: 'Filter threads', exact: true });
          const chip = (name: string) => rail.locator('.wm-thread-filter-states').getByRole('button', { name, exact: true });
          await region(first!).waitFor();
          assert.equal(await rail.locator('.wm-thread-card').count(), 2, 'Viewer must scope threads to this visual and default to Open');
          await page.waitForTimeout(300);
          await checkBatchMotion(page, rail);
          const tools = await viewer.locator('.wm-diagram-controls button').evaluateAll(buttons => buttons.map(b => ({ shared: b.classList.contains('tether-tool-button'), label: b.getAttribute('aria-label'), icon: Boolean(b.querySelector('svg')) })));
          assert.equal(tools.length, 5); assert(tools.every(b => b.shared && b.label && b.icon));
          assert.equal(await viewer.locator('.wm-region-select svg[data-tether-icon="comment"]').count(), 1, 'Viewer Comment must use the shared lined bubble');
          // Rectangles and badges both open the same card; selection follows card clicks.
          await region(first!).click({ position: { x: 5, y: 10 } });
          assert(await card(first!).evaluate(el => el.classList.contains('is-active')));
          assert(await region(first!).evaluate(el => el.classList.contains('is-selected')));
          const palette = await region(first!).evaluate(el => {
            const probe = document.createElement('span'); probe.className = 'tether-highlight is-selected';
            probe.style.background = 'color-mix(in srgb, var(--tether-highlight-active) 35%, transparent)'; document.body.append(probe);
            const computed = getComputedStyle(el), expected = getComputedStyle(probe);
            const same = computed.backgroundColor === expected.backgroundColor && computed.boxShadow === expected.boxShadow;
            const badge = getComputedStyle(el.querySelector('button')!).backgroundColor;
            probe.style.background = 'var(--tether-annotation)'; const amber = getComputedStyle(probe).backgroundColor;
            probe.remove(); return { same, amber, badge };
          });
          assert(palette.same, 'Selected region must share highlight color and glow'); assert.equal(palette.badge, palette.amber);
          assert(await card(first!).getByRole('button', { name: 'Resolve', exact: true }).isVisible());
          assert(!await card(first!).getByRole('button', { name: 'Reselect', exact: true }).isVisible(), 'Current regions must not offer Redraw on the card');
          assert.equal(await card(first!).locator('.wm-inline-edit').count(), 0);
          // Holding the press catches controls moving away on focus before click.
          assert.equal(await card(first!).locator('.tether-reply.is-active').count(), 0);
          await card(first!).getByRole('button', { name: 'Resolve', exact: true }).click({ delay: 120 });
          await card(first!).waitFor({ state: 'detached' });
          assert.equal((await daemon.service.thread(grant.documentId, first!)).thread.status, 'resolved');
          await filter.click(); await chip('Resolved').click();
          await region(first!).locator('button').click();
          assert.equal(await card(first!).locator('.tether-reply.is-active').count(), 0);
          await card(first!).getByRole('button', { name: 'Reopen', exact: true }).click({ delay: 120 });
          await card(first!).waitFor({ state: 'detached' });
          assert.equal((await daemon.service.thread(grant.documentId, first!)).thread.status, 'open');
          await filter.click(); await region(first!).locator('button').click();
          await card(first!).locator('.wm-thread-details [data-author-id]').first().click({ button: 'right' });
          await viewer.locator('.wm-agent-menu').getByRole('menuitem', { name: 'Rename agent…', exact: true }).waitFor();
          await page.keyboard.press('Escape');
          assert(await viewer.isVisible(), 'Dismissing the agent menu closed the viewer');
          await card(second!).locator('.wm-thread-summary').click();
          assert(await region(second!).evaluate(el => el.classList.contains('is-selected')));
          assert(!await region(first!).evaluate(el => el.classList.contains('is-selected')));
          await filter.click();
          assert.deepEqual(await rail.locator('.wm-thread-filter-states button').allTextContents(), ['Open', 'Resolved', 'All']);
          await chip('Resolved').click(); await card(resolved!).waitFor(); await region(resolved!).waitFor();
          assert.equal(await rail.locator('.wm-thread-card').count(), 1);
          await region(resolved!).locator('button').click();
          assert(await region(resolved!).evaluate(el => el.classList.contains('is-selected')));
          assert(await card(resolved!).getByRole('button', { name: 'Reopen', exact: true }).isVisible());
          await chip('All').click();
          const search = rail.getByRole('textbox', { name: 'Filter threads or authors' });
          await search.fill(`${kind} 1`); assert.equal(await rail.locator('.wm-thread-card').count(), 1);
          await search.fill(''); await region(first!).locator('button').click();
          const reply = card(first!).getByRole('textbox', { name: /^Reply to / });
          await reply.fill('Keep this draft');
          await search.fill(`${kind} 1`); await search.fill(''); await region(first!).locator('button').click();
          assert.equal(await reply.inputValue(), 'Keep this draft');
          assert(await card(first!).evaluate(node => node.classList.contains('is-selected') && node.classList.contains('is-attention')));
          assert(await card(second!).evaluate(node => node.classList.contains('is-attention')));
          assert.equal(await card(resolved!).evaluate(node => getComputedStyle(node).boxShadow), 'none');
          await page.waitForTimeout(300);
          await rail.locator('.wm-annotation-rail-scroll').evaluate(node => { node.scrollTop = 0; });
          if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-${kind}-drawer.png`) });
          await reply.fill(`Reply from ${theme}`);
          await card(first!).getByRole('button', { name: 'Reply', exact: true }).click();
          await card(first!).locator('.wm-thread-details').getByText(`Reply from ${theme}`, { exact: true }).waitFor({ state: 'attached' });
          const stored = await daemon.service.thread(grant.documentId, first!);
          assert.equal(stored.thread.replies.at(-1)?.body, `Reply from ${theme}`);
          await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
          await card(second!).getByRole('checkbox').check();
          await checkBatchLayout(rail);
          if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-${kind}-batch.png`) });
          await rail.locator('.wm-thread-batch-bar').getByRole('button', { name: 'Resolve', exact: true }).click();
          await page.waitForFunction(id => document.querySelector(`.wm-visual-drawer [data-thread-id="${id}"]`)?.classList.contains('is-resolved'), second);
          await rail.locator('.wm-thread-batch-bar').waitFor({ state: 'hidden' });
          await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
          await card(second!).getByRole('checkbox').check();
          await rail.locator('.wm-thread-batch-bar').getByRole('button', { name: 'Reopen', exact: true }).click();
          await page.waitForFunction(id => !document.querySelector(`.wm-visual-drawer [data-thread-id="${id}"]`)?.classList.contains('is-resolved'), second);
          await rail.locator('.wm-thread-batch-bar').waitFor({ state: 'hidden' });
          await filter.click(); await region(resolved!).waitFor({ state: 'detached' });
          await rail.getByRole('button', { name: 'Hide threads', exact: true }).click();
          await rail.waitFor({ state: 'hidden' });
          await region(second!).locator('button').click(); await rail.waitFor();
          assert.equal(await filter.getAttribute('aria-expanded'), 'false');
          // New region composer uses the same field/actions and pointer shortcut as text comments.
          const comment = viewer.locator('.wm-diagram-controls').getByRole('button', { name: 'Comment', exact: true });
          await comment.click();
          await page.waitForFunction(() => document.querySelector('dialog')?.classList.contains('is-selecting-region'));
          const bounds = (await viewer.locator('.wm-region-overlay').boundingBox())!;
          await page.mouse.move(bounds.x + bounds.width * .1, bounds.y + bounds.height * .1); await page.mouse.down();
          await page.mouse.move(bounds.x + bounds.width * .4, bounds.y + bounds.height * .5); await page.mouse.up();
          const composer = viewer.locator('.wm-region-composer.tether-comment-surface'); await composer.waitFor();
          await composer.getByRole('textbox').fill('A new region note');
          const submit = composer.getByRole('button', { name: 'Comment', exact: true }); await submit.hover();
          await page.locator('.tether-pill--hint').waitFor();
          await page.waitForTimeout(300);
          if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-${kind}-composer.png`) });
          await composer.getByRole('button', { name: 'Cancel', exact: true }).click();
          await viewer.getByRole('button', { name: 'Close', exact: true }).click(); await viewer.waitFor({ state: 'detached' });
        }
        console.log(`PASS ${engineName} ${theme}: image/diagram shared toolbar, regions, filters, batch, replies, drafts and composer`);
      }
      assert.equal(await Bun.file(path).text(), markdown, 'Visual review must not rewrite the document');
      // Image revisions use the same earlier-card action and cancellable redraw path.
      await writeFile(join(scratch, 'image.png'), await Bun.file('src/web/favicon.png').bytes());
      await page.waitForLoadState('networkidle'); await page.reload();
      await page.locator('.milkdown-image-block .wm-visual-fallback').click();
      const imageViewer = page.locator('dialog.wm-diagram-viewer');
      await imageViewer.locator('.wm-thread-card.is-active .wm-thread-redraw').click();
      await page.locator('dialog.is-selecting-region').waitFor();
      await page.keyboard.press('Escape');
      assert(await imageViewer.isVisible(), 'Cancelling image redraw must keep the viewer open');
      await imageViewer.getByRole('button', { name: 'Close', exact: true }).click();
      // A viewer opened directly has no initial thread. Redraw must follow the
      // stale card selected later, rather than whichever thread opened a prior viewer.
      const beforeChange = await daemon.service.read(grant.documentId);
      await daemon.service.saveBody({ documentId: grant.documentId, body: markdown.replace('A[Draft]', 'A[Updated draft]'), expectedBodyRevision: beforeChange.bodyRevision, expectedLocationVersion: grant.locationVersion });
      await page.waitForLoadState('networkidle'); await page.reload();
      await page.locator('.wm-mermaid svg').waitFor();
      await page.getByRole('button', { name: 'Expand diagram', exact: true }).click();
      const staleViewer = page.locator('dialog.wm-diagram-viewer');
      const target = ids.mermaid![1]!;
      await staleViewer.locator(`.wm-thread-card[data-thread-id="${target}"] .wm-thread-summary`).click();
      await staleViewer.locator('.wm-thread-card.is-active .wm-thread-anchor-status').getByText('The saved region no longer matches this visual.', { exact: true }).waitFor();
      assert.equal(await staleViewer.locator('.wm-visual-status').textContent(), '');
      await staleViewer.locator('.wm-diagram-controls').getByRole('button', { name: 'Reselect', exact: true }).waitFor();
      const redraw = staleViewer.locator(`.wm-thread-card[data-thread-id="${target}"]`).getByRole('button', { name: 'Reselect', exact: true });
      await redraw.waitFor();
      assert.equal(await redraw.locator('svg.lucide-square-dashed-mouse-pointer').count(), 1);
      assert(await redraw.evaluate(button => button.closest('.wm-thread-anchor') === button.closest('.wm-thread-details')?.firstElementChild), 'Redraw must be in the anchor area at the top of the card');
      assert.equal(await staleViewer.getAttribute('data-thread-id'), target);
      await page.waitForTimeout(300);
      if (out && engineName === 'chromium') await page.screenshot({ path: join(out, 'earlier-region.png') });
      if (out && engineName === 'chromium') for (const theme of ['tether', 'tether-dark', 'paseo-midnight', custom.id] as const) {
        await page.evaluate(async theme => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme }) });
          if (!response.ok) throw Error('Theme save failed');
        }, theme);
        const design = theme === custom.id ? custom : builtInDesign(theme)!;
        await page.waitForFunction(color => document.documentElement.style.getPropertyValue('--wm-color-background') === color, design.colors.background);
        await redraw.waitFor(); await page.waitForTimeout(300);
        await page.screenshot({ path: join(out, `${theme}-earlier-card.png`) });
      }
      await redraw.click();
      await page.waitForFunction(() => document.querySelector('dialog')?.classList.contains('is-selecting-region'));
      const bounds = (await staleViewer.locator('.wm-region-overlay').boundingBox())!;
      await page.mouse.move(bounds.x + bounds.width * .3, bounds.y + bounds.height * .2); await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width * .6, bounds.y + bounds.height * .8); await page.mouse.up();
      await staleViewer.getByText('Saved', { exact: true }).waitFor();
      assert.equal((await daemon.service.thread(grant.documentId, target)).thread.anchorHistory.length, 1);
      assert.equal((await daemon.service.thread(grant.documentId, ids.mermaid![0]!)).thread.anchorHistory.length, 0, 'Redraw changed the wrong thread');
      await staleViewer.getByRole('button', { name: 'Close', exact: true }).click();

      // A card must open a diagram before its first lazy mount, and after teardown.
      const beforeLazy = await daemon.service.read(grant.documentId);
      const lazyBody = '# Offscreen navigation\n\n' + 'Context before the diagram.\n\n'.repeat(65) + beforeLazy.body;
      await daemon.service.saveBody({ documentId: grant.documentId, body: lazyBody, expectedBodyRevision: beforeLazy.bodyRevision, expectedLocationVersion: grant.locationVersion });
      await page.waitForLoadState('networkidle'); await page.reload();
      await page.locator('.ProseMirror').waitFor();
      assert.equal(await page.locator('#editor .wm-mermaid > svg').count(), 0, 'Fixture must start with an unmounted diagram');
      const documentRail = page.locator('#annotations .wm-annotation-rail');
      // The view restores its open drawer after the reload (spec, Stop 2, November 27); a click before then would close it.
      await page.waitForFunction(() => document.querySelector('#annotations .wm-annotation-rail')?.getAttribute('data-open') === 'true');
      const earlierId = ids.mermaid![0]!;
      const documentCard = documentRail.locator(`.wm-thread-card[data-thread-id="${earlierId}"]`);
      await documentCard.locator('.wm-thread-summary').click();
      const lazyViewer = page.locator('dialog.wm-diagram-viewer');
      await lazyViewer.waitFor();
      assert.equal(await lazyViewer.getAttribute('data-thread-id'), earlierId);
      await lazyViewer.locator('.wm-thread-card.is-active .wm-thread-redraw').waitFor();
      await lazyViewer.getByRole('button', { name: 'Close', exact: true }).click();
      await page.evaluate(() => { document.querySelector('.wm-document-scroll')!.scrollTop = 0; });
      await page.locator('#editor .milkdown-code-block-placeholder').waitFor({ state: 'attached', timeout: 10000 });
      assert.equal(await page.locator('#editor .wm-mermaid > svg').count(), 0);
      await documentCard.getByRole('button', { name: 'Reselect', exact: true }).click();
      await page.locator('dialog.wm-diagram-viewer.is-selecting-region').waitFor();
      assert.equal(await lazyViewer.getAttribute('data-thread-id'), earlierId);
      await lazyViewer.getByRole('button', { name: 'Close', exact: true }).click();
      assert.equal(await Bun.file(path).text(), lazyBody, 'Navigation and cancelling redraw must not write the document');
      assert.equal((await daemon.service.thread(grant.documentId, earlierId)).thread.anchorHistory.length, 0, 'Opening redraw must not change the region');

      assert.deepEqual(errors, []);
      console.log(`PASS ${engineName}: card redraw, lazy first mount/remount, selected target and write-free review`);
      await page.close();
    } catch (error) {
      const message = String(error).replace(/https?:\/\/\S+/g, '<test URL>');
      console.error(message);
      throw new Error(message);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
