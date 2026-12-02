import "./no-system-browser";
/** Region identity belongs to a visual occurrence, even when its source is repeated. */
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { markdownProjectionDetails } from '../src/server/quote-anchor';
import type { DerivedThread } from '../src/core/annotation-ledger';

if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
    });
    assert.equal(await child.exited, 0, `${engine} visual identity`);
  }
  process.exit(0);
}
const scratch = await mkdtemp('/tmp/tether-visual-identity-');
const daemon = createDaemon({ config: resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') }), web: await createWebBundleResponder() });
const engine = process.env.ENGINE === 'webkit' ? webkit : chromium;
const browser = await engine.launch();
try {
  await daemon.ready;
  const png = await Bun.file('src/web/favicon.png').bytes();
  await writeFile(join(scratch, 'image.png'), png);
  await writeFile(join(scratch, 'other.png'), png);
  const diagram = '```mermaid\nflowchart LR\n A[Repeated first diagram node with long wording] --> B[Repeated second diagram node with long wording]\n B --> C[Repeated third diagram node with long wording]\n```';
  for (const [kind, visuals, selector] of [
    ['image', ['![1.00](image.png)', '![1.00](image.png)', '![1.00](other.png)'], '.milkdown-image-block'],
    ['mermaid', Array(4).fill(diagram), '.milkdown-code-block'],
  ] as const) {
    const path = join(scratch, `${kind}.md`);
    const body = '# Consecutive visuals\n\n' + visuals.join('\n\n') + '\n';
    await writeFile(path, body);
    const grant = await daemon.service.open(path);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto((await daemon.launchView(grant.documentId)).url);
    await page.locator('.ProseMirror').waitFor();
    const locations = markdownProjectionDetails(body).blocks;
    for (const index of [1, 2]) {
      const block = page.locator(selector).nth(index);
      await block.scrollIntoViewIfNeeded();
      await block.hover();
      await block.locator('.wm-visual-note').click();
      const dialog = page.locator('dialog.wm-diagram-viewer');
      await page.waitForFunction(() => document.querySelector('.wm-region-overlay')?.getAttribute('style')?.includes('pointer-events: auto'));
      const box = (await dialog.locator('.wm-region-overlay').boundingBox())!;
      await page.mouse.move(box.x + box.width * .1, box.y + box.height * .1);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * .6, box.y + box.height * .7, { steps: 5 });
      await page.mouse.up();
      const message = `${kind} occurrence ${index + 1}`;
      await dialog.getByRole('textbox', { name: 'Note', exact: true }).fill(message);
      const saved = page.waitForResponse(response => response.url().endsWith('/api/annotations') && response.request().method() === 'POST');
      await dialog.locator('.wm-region-composer').getByRole('button', { name: 'Add note', exact: true }).click();
      const response = await saved;
      assert.equal(response.status(), 200, `${message}: ${await response.text()}`);
      await dialog.getByText('Saved', { exact: true }).waitFor();
      const threads = (await daemon.service.read(grant.documentId)).annotations.threads as DerivedThread[];
      const thread = threads.find(t => t.note.body === message)!;
      assert(thread, 'Saved thread missing');
      assert.equal(thread.anchor.projectionStart, locations[index]!.start);
      assert.equal(thread.anchor.projectionEnd, locations[index]!.end);
      assert.equal(thread.anchor.visual!.source, locations[index]!.source);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }
    // A fresh reader must put both badges on their own occurrences and isolate their drawers.
    await page.close();
    const reopened = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    reopened.on('pageerror', e => errors.push(e.message));
    await reopened.goto((await daemon.launchView(grant.documentId)).url);
    await reopened.locator('.ProseMirror').waitFor();
    for (let index = 0; index < visuals.length; index++) {
      const block = reopened.locator(selector).nth(index);
      await block.scrollIntoViewIfNeeded();
      if (kind === 'mermaid') await block.locator('.wm-mermaid svg').waitFor();
      if (index === 1 || index === 2) {
        await block.locator('.wm-visual-badge').waitFor();
        assert.equal(await block.locator('.wm-visual-badge').count(), 1);
        await block.locator('.wm-visual-badge').click();
        const dialog = reopened.locator('dialog.wm-diagram-viewer');
        await dialog.locator('.wm-thread-card.is-active').waitFor();
        assert.equal(await dialog.locator('.wm-thread-card').count(), 1, 'Viewer mixed different visual occurrences');
        assert.match(await dialog.locator('.wm-thread-card').innerText(), new RegExp(`${kind} occurrence ${index + 1}`));
        await reopened.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
      } else assert.equal(await block.locator('.wm-visual-badge').count(), 0, 'Region attached to an occurrence without notes');
    }
    assert.equal(await readFile(path, 'utf8'), body, 'Region notes modified Markdown');
    assert.deepEqual(errors, []);
    await reopened.close();
    console.log(`PASS ${process.env.ENGINE} ${kind}: second/third occurrence, daemon anchors, fresh-reader badges and isolated drawers`);
  }
} finally {
  await browser.close();
  await daemon.stop();
  await rm(scratch, { recursive: true, force: true });
}
