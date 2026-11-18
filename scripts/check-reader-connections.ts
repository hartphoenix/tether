import { interfaceScaleFactor } from '../src/shared/interface-scale';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import type { FolioSnapshot } from '../src/recents/service';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { PaseoHostAdapter } from '../src/hosts/paseo';
import { controlRecentsLaunch } from '../src/server/lifecycle';

// Isolate engines, as in the top-bar and Settings checks, so Bun cannot strand
// WebKit's launch after Chromium exits in the same runtime.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: 'inherit', stderr: 'inherit', timeout: 180_000, killSignal: 'SIGKILL',
    });
    assert.equal(await child.exited, 0, `${engine}: reader connection checks failed`);
  }
  process.exit(0);
}
assert(['chromium', 'webkit'].includes(process.env.TETHER_CHECK_ENGINE), 'Unknown reader connection check engine');

const directory = await realpath(await mkdtemp(join(tmpdir(), 'tether-connections-')));
const config = resolveConfig({ profile: 'test', configDir: join(directory, 'config'), runtimeDir: join(directory, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), hostAdapter: new PaseoHostAdapter({ enqueue: async () => {} }), opener: async () => {} });
try {
  await daemon.ready;
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    if (process.env.TETHER_CHECK_ENGINE !== name) continue;
    console.log(`${name}: starting reader connection checks`);
    const browser = await engine.launch();
    try {
      const context = await browser.newContext();
      context.setDefaultTimeout(8000);
      const protocol = join(directory, `${name}-protocol.md`), archived = join(directory, `${name}-archived.md`);
      await writeFile(protocol, '# Protocol\n'); await writeFile(archived, '# Archived\n');
      const seed = await context.newPage();
      await seed.goto((await daemon.launchView((await daemon.service.open(archived)).documentId)).url);
      await seed.locator('.ProseMirror').waitFor(); await seed.close();
      const folios = [];
      for (let i = 0; i < 3; i++) {
        const page = await context.newPage();
        await page.goto((await controlRecentsLaunch(config)).url);
        folios.push(page);
      }
      const status = await folios[0]!.evaluate(async path => (await fetch('api/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path, action: 'archive', confirmed: true }) })).status, archived);
      if (status !== 200) throw new Error(`Archive failed: ${status}`);
      const readers = [];
      for (let i = 0; i < 8; i++) {
        const path = join(directory, `${name}-reader-${i}.md`);
        await writeFile(path, `# Reader ${i}\n\n[Protocol](${name}-protocol.md)\n\n[[${name}-archived.md|Archived]]\n`);
        const page = await context.newPage();
        await page.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
        await page.locator('.ProseMirror').waitFor(); readers.push(page);
      }
      const reader = readers.at(-1)!;
      await reader.reload(); await reader.locator('.ProseMirror').waitFor();
      for (const label of ['Protocol', 'Archived']) {
        const [opened] = await Promise.all([context.waitForEvent('page'), reader.getByRole('link', { name: label, exact: true }).click()]);
        if (label === 'Archived') {
          const restore = opened.getByRole('button', { name: 'Restore', exact: true });
          await restore.waitFor({ state: 'visible' });
          assert.equal(await opened.locator('.ProseMirror').count(), 0, 'Archived reader opened before restoration consent');
          const snapshot: FolioSnapshot = await folios[0]!.evaluate(async () => (await fetch('api/snapshot', { signal: AbortSignal.timeout(4000) })).json());
          const entry = snapshot.files.find(file => file.path === archived);
          assert.equal(entry?.view, 'archive', 'Opening the confirmation restored the archived document');
          assert.equal(typeof entry?.archivedAt, 'number', 'Archive timestamp cleared before restoration consent');
          await restore.click();
        }
        await opened.locator('.ProseMirror').waitFor();
        if (!(await opened.locator('.ProseMirror').innerText()).includes(label)) throw new Error(`${label} did not open`);
      }
      for (const folio of folios) {
        const snapshot: FolioSnapshot = await folio.evaluate(async () => (await fetch('api/snapshot', { signal: AbortSignal.timeout(4000) })).json());
        if (!snapshot.files.some((file: { path: string }) => file.path.endsWith(`${name}-protocol.md`))) throw new Error('Folio did not update');
        const restored = snapshot.files.find(file => file.path === archived);
        assert.equal(restored?.view, 'active', 'Restored document missing from active Folio');
        assert.equal(restored?.archivedAt, null, 'Restoration did not clear the archive timestamp');
      }
      const uiScale = 1.25;
      await reader.evaluate(async uiScale => { await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uiScale }) }); }, uiScale);
      for (const [index, page] of [...readers, ...folios].entries()) {
        try {
          // Standalone Folio polls every 30 seconds; readers poll every 1.5 seconds.
          await page.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale').trim() === expected, String(interfaceScaleFactor(uiScale)), { timeout: index < readers.length ? 8000 : 40000 });
        } catch (cause) {
          const actual = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale').trim());
          throw new Error(`${name}: ${index < readers.length ? `reader ${index + 1}` : `Folio ${index - readers.length + 1}`} scale stayed ${actual}; expected ${interfaceScaleFactor(uiScale)}`, { cause });
        }
      }
      // Already-open clients from older builds must also relinquish their slots.
      await reader.evaluate(() => { for (let i = 0; i < 6; i++) new EventSource('api/theme-events'); });
      await reader.waitForTimeout(300);
      const responsive = await reader.evaluate(async () => (await fetch('api/preferences', { signal: AbortSignal.timeout(5000) })).ok);
      if (!responsive) throw new Error('Legacy streams blocked requests');
      console.log(`${name}: eight readers, three Folios, explicit archived-link restoration, new links, appearance updates, and legacy streams passed`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
