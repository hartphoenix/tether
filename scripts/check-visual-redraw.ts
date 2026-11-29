/** Explicit document-card redraw survives lazy teardown and a layout becoming current again. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { createAnchor, type DerivedThread } from '../src/core/annotation-ledger';
import { markdownProjectionDetails } from '../src/server/quote-anchor';
import type { captureVisual } from '../src/web/visual-capture';

if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await child.exited, 0, `${engine} document-card redraw`);
  }
  process.exit(0);
}
const scratch = await mkdtemp('/tmp/tether-visual-redraw-');
await mkdir(join(scratch, 'config'));
await writeFile(join(scratch, 'config', 'preferences.json'), JSON.stringify({ theme: 'tether', uiScale: 1, interfaceScaleVersion: 1, railWidth: 275, defaultDocumentZoom: 110 }));
const daemon = createDaemon({ config: resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') }), web: await createWebBundleResponder() });
const bundle = await Bun.build({ entrypoints: ['src/web/visual-capture.ts'], target: 'browser', format: 'esm' });
assert(bundle.success);
const captureScript = (await bundle.outputs[0]!.text()).replace(/export\s*\{[^}]*\};?\s*$/, '') + '\nwindow.captureVisual=captureVisual;';
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch();
try {
  await daemon.ready;
  const path = join(scratch, 'redraw.md');
  const body = '# Offscreen redraw\n\n' + 'Context paragraph.\n\n'.repeat(100) + '```mermaid\nflowchart LR\n A[Repeated first diagram node with long wording] --> B[Repeated second diagram node with long wording]\n B --> C[Repeated third diagram node with long wording]\n```\n';
  await writeFile(path, body);
  const grant = await daemon.service.open(path), snapshot = await daemon.service.read(grant.documentId);
  // The reader's Content-Security-Policy (19da6e2) refuses inline scripts; this test injects its capture helper.
  const page = await browser.newPage({ viewport: { width: 1280, height: 700 }, bypassCSP: true });
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto((await daemon.launchView(grant.documentId)).url);
  await page.locator('.milkdown-code-block').scrollIntoViewIfNeeded();
  await page.locator('#editor .wm-mermaid > svg').waitFor();
  await page.addScriptTag({ content: captureScript });
  const capture: Awaited<ReturnType<typeof captureVisual>> = await page.evaluate(() => (window as any).captureVisual(document.querySelector('#editor .wm-mermaid > svg')));
  const originalBox = await page.locator('#editor .wm-mermaid > svg').getAttribute('viewBox');
  const wideRendering = await page.locator('#editor .wm-mermaid > svg').evaluate(svg => svg.outerHTML);
  const { projection, blocks } = markdownProjectionDetails(body), block = blocks[0]!;
  const ids: string[] = [];
  for (const label of ['Target region', 'Other region']) {
    const result = await daemon.service.appendEvent({ type: "comment",  documentId: grant.documentId, actor: 'assistant', body: label, expectedBodyRevision: snapshot.bodyRevision,
      currentVisualRevision: capture.layoutRevision, evidenceData: capture.png,
      anchor: { ...createAnchor(projection, block.start, block.end, snapshot.bodyRevision), visual: { version: 1, kind: 'mermaid', source: block.source, occurrences: 1, ...capture, region: { x: .1, y: .1, width: .3, height: .5 } } } });
    ids.push((result.annotations.threads as DerivedThread[]).at(-1)!.id);
  }
  await page.waitForLoadState('networkidle'); await page.reload();
  await page.locator('.ProseMirror').waitFor();
  const rail = page.locator('#annotations .wm-annotation-rail');
  if (await rail.getAttribute('data-open') !== 'true') await page.locator('#comment').click();
  const card = rail.locator(`.wm-thread-card[data-thread-id="${ids[0]}"]`);
  const viewer = page.locator('dialog.wm-diagram-viewer');
  await card.locator('.wm-thread-summary').click(); await viewer.waitFor();
  await viewer.getByRole('button', { name: 'Close', exact: true }).click(); await viewer.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 800, height: 700 });
  const redraw = card.getByRole('button', { name: 'Reselect', exact: true });
  await redraw.waitFor();
  assert.notEqual(await page.locator('#editor .wm-mermaid > svg').getAttribute('viewBox'), originalBox, 'Window width must make the targetless saved region stale');
  const teardown = async () => {
    await page.evaluate(() => { document.querySelector('.wm-document-scroll')!.scrollTop = 0; });
    await page.locator('#editor .milkdown-code-block-placeholder').waitFor({ state: 'attached', timeout: 12000 });
    assert.equal(await page.locator('#editor .wm-mermaid > svg').count(), 0);
    await redraw.waitFor({ timeout: 2000 }); // Last known stale state survives absent rendering.
  };
  await teardown();
  await redraw.click({ delay: 120 });
  await page.locator('dialog.is-selecting-region').waitFor();
  assert.equal(await viewer.getAttribute('data-thread-id'), ids[0]);
  // Cancel a redraw without changing its saved anchor or creating a comment.
  await viewer.locator('.wm-region-select').click();
  await page.waitForFunction(() => !document.querySelector('dialog')?.classList.contains('is-selecting-region'));
  await viewer.getByRole('button', { name: 'Close', exact: true }).click(); await viewer.waitFor({ state: 'detached' });
  assert.equal((await daemon.service.thread(grant.documentId, ids[0]!)).thread.anchorHistory.length, 0);
  assert.equal((await daemon.service.read(grant.documentId)).annotations.threads.length, 2);
  // Replay the real wide rendering at the click boundary. This deterministically
  // exercises reflow winning the race after stale classification but before open,
  // without relying on a particular engine's ResizeObserver scheduling.
  await redraw.evaluate((button, markup) => button.addEventListener('click', () => {
    const wide = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
    document.querySelector('#editor .wm-mermaid > svg')!.replaceWith(document.importNode(wide, true));
  }, { capture: true, once: true }), wideRendering);
  await redraw.click({ delay: 120 });
  await page.locator('dialog.is-selecting-region').waitFor();
  assert.equal(await viewer.locator('.wm-diagram-stage > svg:not(.wm-region-overlay)').getAttribute('viewBox'), originalBox);
  assert.equal(await viewer.getAttribute('data-thread-id'), ids[0]);
  assert.equal(await viewer.locator('.wm-region-select').getAttribute('aria-label'), 'Reselect');
  const bounds = (await viewer.locator('.wm-region-overlay').boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width * .2, bounds.y + bounds.height * .2); await page.mouse.down();
  const saved = page.waitForResponse(response => response.url().endsWith('/api/annotations/reanchor') && response.request().method() === 'POST');
  await page.mouse.move(bounds.x + bounds.width * .6, bounds.y + bounds.height * .8, { steps: 5 }); await page.mouse.up();
  assert.equal((await saved).status(), 200);
  await viewer.getByText('Saved', { exact: true }).waitFor();
  assert.equal((await daemon.service.thread(grant.documentId, ids[0]!)).thread.anchorHistory.length, 1);
  assert.equal((await daemon.service.thread(grant.documentId, ids[1]!)).thread.anchorHistory.length, 0);
  assert.equal((await daemon.service.read(grant.documentId)).annotations.threads.length, 2, 'Redraw must not create a new comment');
  await viewer.getByRole('button', { name: 'Close', exact: true }).click(); await viewer.waitFor({ state: 'detached' });
  await page.waitForFunction(id => document.querySelector(`#annotations [data-thread-id="${id}"] .wm-thread-anchor`)?.hasAttribute('hidden'), ids[0]);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.deepEqual(errors, []);
  console.log(`PASS ${process.env.ENGINE}: document-card redraw after teardown, restored layout, correct reanchor target, cancel and write-free body`);
} finally { await browser.close(); await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
