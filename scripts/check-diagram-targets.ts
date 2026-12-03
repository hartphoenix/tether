import "./no-system-browser";
/** Viewer-drawn node targets remain current across drawer scaling and real reflow. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit, type Locator } from 'playwright';
import type { DerivedThread } from '../src/core/annotation-ledger';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';

if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit', timeout: 180_000, killSignal: 'SIGKILL',
    });
    assert.equal(await child.exited, 0, `${engine} targeted diagram checks failed`);
  }
  process.exit(0);
}
const scratch = await mkdtemp('/tmp/tether-diagram-targets-');
await mkdir(join(scratch, 'config'));
await writeFile(join(scratch, 'config', 'preferences.json'), JSON.stringify({ theme: 'tether', uiScale: 1, interfaceScaleVersion: 1, defaultDocumentZoom: 175 }));
const daemon = createDaemon({ config: resolveConfig({ profile: 'test', runtimeDir: join(scratch, 'runtime'), configDir: join(scratch, 'config') }), web: await createWebBundleResponder() });
const browser = await (process.env.ENGINE === 'webkit' ? webkit : chromium).launch();
try {
  await daemon.ready;
  const path = join(scratch, 'targeted-diagram.md');
  // The reported document's diagram, copied into an isolated reader/store.
  const body = '# Targeted diagram\n\n```mermaid\nflowchart LR\n  A[Draft] --> B[Review and test]\n  B --> C[Publish]\n```\n';
  await writeFile(path, body);
  const grant = await daemon.service.open(path);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto((await daemon.launchView(grant.documentId)).url);
  const canvasSvg = page.locator('.milkdown-code-block .wm-pele svg');
  await canvasSvg.waitFor(); await page.evaluate(() => document.fonts.ready);
  await page.locator('.milkdown-code-block .wm-visual-note').click();
  const viewer = page.locator('dialog.wm-diagram-viewer');
  await page.locator('dialog.is-selecting-region').waitFor();
  const viewerSvg = viewer.locator('.wm-diagram-stage > svg:not(.wm-region-overlay)');
  const a = (await viewerSvg.locator('.pele-node[data-id="A"]').boundingBox())!;
  const b = (await viewerSvg.locator('.pele-node[data-id="B"]').boundingBox())!;
  assert(b.x > a.x + a.width, 'Wide copied fixture must lay out left to right');
  await page.mouse.move(a.x - 6, Math.min(a.y, b.y) - 6); await page.mouse.down();
  await page.mouse.move(b.x + b.width + 6, Math.max(a.y + a.height, b.y + b.height) + 6, { steps: 5 }); await page.mouse.up();
  await viewer.getByRole('textbox', { name: 'Note', exact: true }).fill('Two nodes drawn in the viewer');
  await viewer.locator('.wm-region-composer').getByRole('button', { name: 'Add note', exact: true }).click();
  await viewer.getByText('Saved', { exact: true }).waitFor();
  const created = ((await daemon.service.read(grant.documentId)).annotations.threads as DerivedThread[])[0]!;
  const visual = created.anchor.visual;
  assert(visual);
  const targets = visual.targets;
  assert(targets);
  assert(targets.includes('pele-node:A'));
  assert(targets.includes('pele-node:B'));
  assert(!targets.includes('pele-node:C'));
  assert(visual.targetBox, 'Free drawing must persist a target box');
  const id = created.id;
  const region = (scope: Locator) => scope.locator(`.wm-visual-region[data-thread-id="${id}"]`);
  const canvas = page.locator('#editor');
  const cardAnchor = page.locator(`#annotations .wm-thread-card[data-thread-id="${id}"] .wm-thread-anchor`);
  const close = async () => { await viewer.getByRole('button', { name: 'Close', exact: true }).click(); await viewer.waitFor({ state: 'detached' }); };
  const coversNodes = async (scope: Locator) => {
    await region(scope).waitFor();
    const box = (await region(scope).boundingBox())!;
    for (const target of ['A', 'B']) {
      const node = (await scope.locator(`.pele-node[data-id="${target}"]`).boundingBox())!;
      assert(box.x <= node.x + 1 && box.y <= node.y + 1 && box.x + box.width >= node.x + node.width - 1 && box.y + box.height >= node.y + node.height - 1, `Region must enclose node ${target}`);
    }
  };
  const viewerState = async () => {
    await viewer.locator('.wm-region-select:not([disabled])').waitFor();
    await viewer.locator(`.wm-thread-card[data-thread-id="${id}"]`).waitFor();
    return { regions: await region(viewer).count(), stale: !await viewer.locator('.wm-thread-anchor').evaluate(node => (node as HTMLElement).hidden), redraw: await viewer.locator('.wm-thread-card .wm-thread-redraw').isVisible() };
  };
  const current = { regions: 1, stale: false, redraw: false };
  await close(); await coversNodes(canvas);
  const wideBox = await canvasSvg.getAttribute('viewBox');
  const rail = page.locator('#annotations .wm-annotation-rail');
  for (const open of [true, false, true]) {
    if (await rail.getAttribute('data-open') !== String(open)) await page.locator('#note').click();
    await page.waitForTimeout(500); // Observe through drawer motion and layout debounce.
    assert.equal(await canvasSvg.getAttribute('viewBox'), wideBox, 'Drawer movement must not reflow the copied diagram');
    await coversNodes(canvas);
    assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), true);
  }
  await region(canvas).locator('button').click();
  assert.deepEqual(await viewerState(), current, 'Wide viewer must match canvas before any reply');
  await coversNodes(viewer); await close();
  await page.setViewportSize({ width: 800, height: 900 });
  await page.waitForFunction(() => {
    const a = document.querySelector('#editor .pele-node[data-id="A"]')?.getBoundingClientRect();
    const c = document.querySelector('#editor .pele-node[data-id="C"]')?.getBoundingClientRect();
    return a && c && c.y > a.bottom && Math.abs(a.x + a.width / 2 - c.x - c.width / 2) < 2;
  });
  assert.notEqual(await canvasSvg.getAttribute('viewBox'), wideBox, 'Genuine narrow viewport must reflow');
  await coversNodes(canvas);
  assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), true, 'Targeted canvas region must remain current after reflow');
  await region(canvas).locator('button').click();
  const beforeReply = await viewerState();
  assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), true, 'Document card must stay current while viewer holds the SVG');
  // Keep the pre-reply observation: a reply must not be needed to repair matching.
  const reply = viewer.locator('.wm-thread-card.is-active textarea');
  await reply.fill('Reply must not change region matching');
  await viewer.locator('.wm-thread-card.is-active').getByRole('button', { name: 'Reply', exact: true }).click();
  await viewer.locator('.wm-thread-details').getByText('Reply must not change region matching', { exact: true }).waitFor();
  const afterReply = await viewerState();
  console.log(`${process.env.ENGINE} narrow viewer: ${JSON.stringify({ beforeReply, afterReply })}`);
  assert.deepEqual(beforeReply, current, 'Reflowed targeted viewer must match canvas before any reply');
  assert.deepEqual(afterReply, current);
  await coversNodes(viewer); await close(); await coversNodes(canvas);
  assert.equal(await cardAnchor.evaluate(node => (node as HTMLElement).hidden), true);
  const saved = ((await daemon.service.read(grant.documentId)).annotations.threads as DerivedThread[])[0]!;
  assert.equal(saved.replies.length, 1);
  assert.equal(saved.replies[0]!.body, 'Reply must not change region matching');
  assert.deepEqual(saved.anchor, created.anchor, 'Viewing/replying must not redraw the region');
  assert.equal(saved.anchorHistory.length, 0);
  assert.equal((await daemon.service.read(grant.documentId)).annotations.threads.length, 1);
  assert.equal(await readFile(path, 'utf8'), body);
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`PASS ${process.env.ENGINE}: viewer-drawn targets, drawer stability, real reflow, canvas/card/viewer agreement before and after reply`);
} finally { await browser.close(); await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
