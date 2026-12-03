import "./no-system-browser";
/** Drawer movement scales diagrams; only the drawer-closed pane width selects a layout. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit, type Locator, type Page } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { createAnchor, type DerivedThread } from '../src/core/annotation-ledger';
import { markdownProjectionDetails } from '../src/server/quote-anchor';
import { builtInDesign, tetherDesign } from '../src/shared/themes';
import type { captureVisual } from '../src/web/visual-capture';

if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit', timeout: 240_000, killSignal: 'SIGKILL',
    });
    assert.equal(await child.exited, 0, `${engine} diagram layout checks failed`);
  }
  process.exit(0);
}
const scratch = await mkdtemp('/tmp/tether-diagram-layout-');
await mkdir(join(scratch, 'config'));
await writeFile(join(scratch, 'config', 'preferences.json'), JSON.stringify({ theme: 'tether', uiScale: 1, interfaceScaleVersion: 1, defaultDocumentZoom: 110 }));
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(scratch, 'runtime'), configDir: join(scratch, 'config') }), web: await createWebBundleResponder() });
const bundle = await Bun.build({ entrypoints: ['src/web/visual-capture.ts'], target: 'browser', format: 'esm' });
assert(bundle.success);
const captureScript = (await bundle.outputs[0]!.text()).replace(/export\s*\{[^}]*\};?\s*$/, '') + '\nwindow.captureVisual=captureVisual;';
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch();
const out = process.env.OUT_DIR;
const custom = { ...tetherDesign(false), id: 'custom-layout-sage' as const, name: 'Layout sage' };
custom.colors.primary = '#385c40'; custom.colors.selected = '#d6e8d9'; custom.colors.background = '#f4f7ef'; custom.colors['surface-low'] = '#e9eee4';
const layout = (svg: Locator) => svg.evaluate(node => ({
  viewBox: node.getAttribute('viewBox'),
  nodes: [...node.querySelectorAll('.pele-node')].map(n => [n.getAttribute('data-id'), n.getAttribute('transform')]),
}));
async function checkSelectionMask(page: Page, screenshot: (name: string) => Promise<void>, kind: string) {
  const viewer = page.locator('dialog.wm-diagram-viewer');
  const source = viewer.locator('.wm-diagram-stage > svg:not(.wm-region-overlay), .wm-diagram-stage > img');
  const before = await source.evaluate(node => (window as any).captureVisual(node));
  await viewer.getByRole('button', { name: 'Add note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.wm-diagram-viewer')?.classList.contains('is-selecting-region'));
  const assertMask = async () => {
    await page.waitForFunction(() => {
      const source = document.querySelector('.wm-diagram-stage > svg:not(.wm-region-overlay), .wm-diagram-stage > img')!;
      const overlay = document.querySelector('.wm-region-overlay')!;
      const a = source.getBoundingClientRect(), b = overlay.getBoundingClientRect();
      return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
    });
    const colors = await source.evaluate(node => {
      const probe = document.createElement('div');
      node.parentElement!.append(probe);
      const drawer = getComputedStyle(document.querySelector('.wm-visual-drawer .wm-annotation-rail')!).backgroundColor;
      probe.style.background = 'var(--tether-bg)';
      const page = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { drawer, page, outside: getComputedStyle(node.parentElement!).backgroundColor, inside: getComputedStyle(node).backgroundColor };
    });
    assert.notEqual(colors.page, colors.drawer, 'Fixture must distinguish page and drawer colors');
    assert.equal(colors.outside, colors.drawer, 'Unselectable viewer space must match the threads drawer');
    assert.equal(colors.inside, colors.page, 'Selectable source must retain the page background');
  };
  await assertMask();
  assert.equal((await source.evaluate(node => (window as any).captureVisual(node))).layoutRevision, before.layoutRevision, 'Selection mask changed capture identity');
  await screenshot(`${kind}-selection-mask`);
  await viewer.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await assertMask();
  await viewer.getByRole('button', { name: 'Fit', exact: true }).click();
  await assertMask();
  // The margin is visibly masked and does not start a selection.
  await viewer.locator('.wm-diagram-stage').click({ position: { x: 2, y: 2 } });
  assert.equal(await viewer.locator('.wm-region-composer').count(), 0);
  await page.keyboard.press('Escape');
  assert(await viewer.isVisible(), 'Cancelling selection must keep the viewer open');
  assert.equal(await viewer.evaluate(node => node.classList.contains('is-selecting-region')), false);
  assert.equal(await viewer.locator('.wm-diagram-stage').evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)', 'Mask remained after cancellation');
}
try {
  await daemon.ready;
  await Bun.write(join(scratch, 'local.png'), Bun.file('src/web/favicon.png'));
  if (out) await mkdir(out, { recursive: true });
  for (const theme of ['tether', 'tether-dark', 'paseo-midnight', custom.id] as const) {
    const path = join(scratch, `${theme}.md`);
    const body = '# Stable diagram layout\n\n```mermaid\nflowchart LR\n A[Repeated first diagram node with long wording] --> B[Repeated second diagram node with long wording]\n B --> C[Repeated third diagram node with long wording]\n```\n\n![Local](local.png)\n';
    await writeFile(path, body);
    const grant = await daemon.service.open(path);
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
    page.setDefaultTimeout(15000);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto((await daemon.launchView(grant.documentId)).url); await page.bringToFront();
    await page.locator('.wm-pele svg').waitFor();
    await page.evaluate(async ({ theme, custom }) => {
      const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme, saveTheme: custom }) });
      if (!response.ok) throw Error('Theme update failed');
    }, { theme, custom });
    const design = builtInDesign(theme) ?? custom;
    await page.waitForFunction(background => document.documentElement.style.getPropertyValue('--wm-color-background') === background, design.colors.background);
    await page.evaluate(() => document.fonts.ready);
    const captureUrl = new URL('/__check/diagram-capture.js', page.url()).href;
    // script-src forbids inline scripts (src/server/csp.ts, 19da6e2); the check serves its capture script from the page's origin.
    await page.route(captureUrl, route => route.fulfill({ contentType: 'application/javascript', body: captureScript }));
    await page.addScriptTag({ url: captureUrl });
    const canvasSvg = page.locator('.milkdown-code-block .wm-pele svg');
    const horizontal = () => page.waitForFunction(() => {
      const a = document.querySelector('.milkdown-code-block .pele-node[data-id="A"]')?.getBoundingClientRect();
      const c = document.querySelector('.milkdown-code-block .pele-node[data-id="C"]')?.getBoundingClientRect();
      return a && c && c.x > a.right && Math.abs(a.y + a.height / 2 - c.y - c.height / 2) < 2;
    });
    await horizontal().catch(cause => { throw new Error('Wide fixture did not render horizontally', { cause }); });
    const captured: Awaited<ReturnType<typeof captureVisual>> = await canvasSvg.evaluate(node => (window as any).captureVisual(node));
    const snapshot = await daemon.service.read(grant.documentId);
    const { projection, blocks } = markdownProjectionDetails(body), block = blocks[0]!;
    const result = await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: 'assistant', body: 'Keep this region current while opening threads.', expectedBodyRevision: snapshot.bodyRevision,
      currentVisualRevision: captured.layoutRevision, evidenceData: captured.png,
      anchor: { ...createAnchor(projection, block.start, block.end, snapshot.bodyRevision), visual: {
        version: 1, kind: 'mermaid', source: block.source, occurrences: 1, ...captured,
        // No element targets: a changed layout must actually become stale.
        region: { x: .1, y: .15, width: .55, height: .7 },
      } },
    });
    const thread = (result.annotations.threads as DerivedThread[])[0]!;
    assert(!thread.anchor.visual!.targets);
    const region = page.locator(`.milkdown-code-block .wm-visual-region[data-thread-id="${thread.id}"]`);
    const rail = page.locator('#annotations .wm-annotation-rail');
    const cardAnchor = page.locator(`#annotations .wm-thread-card[data-thread-id="${thread.id}"] .wm-thread-anchor`);
    await region.waitFor();
    const baseline = await layout(canvasSvg), originalWidth = (await canvasSvg.boundingBox())!.width;
    await canvasSvg.evaluate(node => { (window as any).layoutSvg = node; });
    const screenshot = async (name: string) => { if (out && process.env.ENGINE === 'chromium') await page.screenshot({ path: join(out, `${theme}-${name}.png`), animations: 'disabled' }); };
    const assertCurrent = async () => {
      await region.waitFor();
      assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), true, 'Document card marked unchanged layout stale');
      assert.equal(await page.locator('.milkdown-code-block .wm-visual-fallback').count(), 0);
    };
    await screenshot('wide-closed');
    for (const open of [true, false, true]) {
      await page.locator('#note').click();
      await page.waitForFunction(open => document.querySelector('#annotations .wm-annotation-rail')?.getAttribute('data-open') === String(open), open);
      // Observe beyond the drawer transition and relayout debounce: none of these
      // frames may replace the SVG or change its intrinsic geometry.
      const stable = await page.evaluate(() => new Promise<boolean>(resolve => {
        const svg = (window as any).layoutSvg as SVGSVGElement, viewBox = svg.getAttribute('viewBox');
        const until = performance.now() + 500;
        const check = () => {
          if (!svg.isConnected || svg !== document.querySelector('.milkdown-code-block .wm-pele svg') || svg.getAttribute('viewBox') !== viewBox) return resolve(false);
          if (performance.now() >= until) resolve(true); else requestAnimationFrame(check);
        }; check();
      }));
      assert(stable, `Drawer ${open ? 'opening' : 'closing'} replaced/reflowed the SVG`);
      assert.deepEqual(await layout(canvasSvg), baseline);
      await assertCurrent();
      const actualWidth = (await canvasSvg.boundingBox())!.width;
      if (open) assert(actualWidth < originalWidth - 10, 'Drawer should scale the drawing to fit');
      else assert(Math.abs(actualWidth - originalWidth) < 1, 'Closing drawer should restore display width');
    }
    await screenshot('wide-open');
    // Canvas and viewer must use the same layout and agree on this untargeted region.
    await region.locator('button').click();
    const viewer = page.locator('dialog.wm-diagram-viewer');
    await viewer.locator('.wm-thread-card.is-active').waitFor();
    assert.deepEqual(await layout(viewer.locator('.wm-diagram-stage > svg:not(.wm-region-overlay)')), baseline);
    assert.equal(await viewer.locator('.wm-thread-anchor').evaluate(node => (node as HTMLElement).hidden), true);
    assert.equal(await viewer.getByRole('button', { name: 'Reselect', exact: true }).isVisible(), false);
    await checkSelectionMask(page, screenshot, 'diagram');
    await page.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });
    await assertCurrent();
    if (await rail.getAttribute('data-open') === 'true') await page.locator('#note').click();
    // This is a narrow desktop window, not a phone viewport or a drawer-induced width.
    await page.setViewportSize({ width: 800, height: 900 });
    await page.waitForFunction(() => {
      const a = document.querySelector('.milkdown-code-block .pele-node[data-id="A"]')?.getBoundingClientRect();
      const c = document.querySelector('.milkdown-code-block .pele-node[data-id="C"]')?.getBoundingClientRect();
      return a && c && c.y > a.bottom && Math.abs(a.x + a.width / 2 - c.x - c.width / 2) < 2;
    }).catch(cause => { throw new Error('Narrow desktop window did not reflow the diagram vertically', { cause }); });
    const narrow = await layout(canvasSvg); assert.notDeepEqual(narrow, baseline);
    const fallback = page.locator('.milkdown-code-block .wm-visual-fallback');
    await fallback.waitFor();
    assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), false, 'Document card must recognize genuine reflow');
    await screenshot('narrow');
    await fallback.click(); await viewer.locator('.wm-thread-card.is-active').waitFor();
    assert.deepEqual(await layout(viewer.locator('.wm-diagram-stage > svg:not(.wm-region-overlay)')), narrow);
    await viewer.locator('.wm-thread-card .wm-thread-redraw').waitFor();
    await page.setViewportSize({ width: 1100, height: 900 });
    // The viewer borrows the canvas SVG. Resize must not create a second layout
    // behind it and give the card a different match state from the viewer.
    await page.waitForTimeout(500);
    assert.equal(await canvasSvg.count(), 0, 'Resize rendered a competing canvas layout while its SVG was in the viewer');
    assert.deepEqual(await layout(viewer.locator('.wm-diagram-stage > svg:not(.wm-region-overlay)')), narrow);
    assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), false);
    await viewer.locator('.wm-thread-card .wm-thread-redraw').waitFor();
    await page.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });
    await horizontal(); await assertCurrent();
    assert.deepEqual(await layout(canvasSvg), baseline, 'Restoring wide pane should restore the wide layout');
    await page.locator('.milkdown-image-block img').click({ position: { x: 2, y: 2 } });
    await viewer.locator('.wm-region-select:not(:disabled)').waitFor();
    await checkSelectionMask(page, screenshot, 'image');
    await page.keyboard.press('Escape'); await viewer.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    assert.equal(await readFile(path, 'utf8'), body);
    await page.close();
    console.log(`PASS ${process.env.ENGINE} ${theme}: stable drawer layout, scaled display, narrow reflow, canvas/card/viewer region agreement`);
  }
} finally {
  await browser.close(); await daemon.stop(); await rm(scratch, { recursive: true, force: true });
}
