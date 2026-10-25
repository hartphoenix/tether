import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { createWebBundleResponder } from '../src/web/bundle';
import { folioHtml, folioTheme } from '../src/web/folio-page';
import type { mountFolio } from '../src/web/folio';

const assets = await createWebBundleResponder();
const fixture = await Bun.build({ entrypoints: ['./scripts/fixtures/folio-module.ts'], target: 'browser' });
assert(fixture.success, fixture.logs.map(String).join('\n'));
const fixtureJs = fixture.outputs.find(output => output.path.endsWith('.js'))!;
const reads = new Map<string, number>();
const files = [{ id: 'one', name: 'One', path: '/one.md', view: 'active', agents: [{ agentId: 'agent', receiverId: 'receiver', name: 'Reviewer', icon: null, colorSlot: 1, state: 'idle' }], unread: true, seen: null }, { id: 'two', name: 'Two', path: '/two.md', view: 'active', agents: [], unread: false, seen: null }];
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path.startsWith('/assets/')) return assets(request);
  if (path === '/folio/') return new Response(folioHtml({ serviceControls: false }), { headers: { 'content-type': 'text/html' } });
  if (path === '/fixture.js') return new Response(fixtureJs, { headers: { 'content-type': 'text/javascript' } });
  if (path === '/instances') return new Response('<!doctype html><link rel="stylesheet" href="/assets/folio.css"><input id="outside"><div id="left"></div><div id="right"></div><script type="module" src="/fixture.js"></script>', { headers: { 'content-type': 'text/html' } });
  if (path.endsWith("/filters")) await Bun.sleep(100);
  reads.set(path, (reads.get(path) ?? 0) + 1);
  return Response.json({ sequence: 1, files, filters: [], retention: { mode: 'forever' }, preferences: folioTheme() });
} });
try {
  const shell = await (await fetch(new URL('/folio/', server.url))).text();
  assert(!shell.includes('id="list"'), 'The module must render the list');
  assert(shell.includes('src="/assets/folio.js"'));
  assert(!/<script(?![^>]*\b(?:src|application\/json)\b)[^>]*>\s*\S/.test(shell), 'No inline behavior');
  for (const name of ['folio.js', 'folio.css']) {
    const response = await fetch(new URL('/assets/' + name, server.url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store', 'Stable boot assets must revalidate across builds');
  }
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto(new URL('/folio/', server.url).href);
      await page.locator('.file').first().waitFor();
      assert.equal(await page.locator('.file').count(), 2);
      await page.goto(new URL('/instances', server.url).href);
      await page.waitForFunction(() => 'mountFolio' in window);
      await page.evaluate(() => {
        const win = window as unknown as { mountFolio: typeof mountFolio; disposeLeft: () => void; disposeRight: () => void };
        win.disposeLeft = win.mountFolio(document.getElementById('left')!, { apiBase: '/left/api', stateKey: 'left-workspace', serviceControls: false });
        win.disposeRight = win.mountFolio(document.getElementById('right')!, { apiBase: '/right/api', stateKey: 'right-workspace', serviceControls: false });
      });
      await page.locator('#right .file').first().waitFor();
      await page.locator('#left #filter').fill('One');
      assert.equal(await page.locator('#left .file').count(), 1);
      assert.equal(await page.locator('#right .file').count(), 2);
      await page.locator('#left #select').evaluate((button: HTMLButtonElement) => button.click());
      await page.locator('#left .file-check').last().check();
      assert(await page.locator('#left').evaluate(node => node.classList.contains('selecting')));
      assert(!await page.locator('#right').evaluate(node => node.classList.contains('selecting')));
      assert.equal(await page.locator('#outside').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(255, 255, 255)', 'Folio layout must not style its neighbors');
      await page.evaluate(() => (window as unknown as { disposeLeft: () => void }).disposeLeft());
      const stopped = reads.get('/left/api/snapshot');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(80);
      assert.equal(reads.get('/left/api/snapshot'), stopped, 'Unmount must remove wake listeners');
      assert.equal(await page.locator('#left').textContent(), '');
      await page.evaluate(() => {
        const win = window as unknown as { mountFolio: typeof mountFolio; disposeLeft: () => void };
        win.disposeLeft = win.mountFolio(document.getElementById('left')!, { apiBase: '/left/api', stateKey: 'left-workspace', serviceControls: false });
      });
      await page.locator('#left .file').waitFor();
      assert.equal(await page.locator('#left #filter').inputValue(), 'One');
      assert.equal(await page.locator('#right #filter').inputValue(), '');
      // Aborting a save must not let its completion touch an unmounted root.
      await page.locator('#left #filter-save').click();
      await page.evaluate(() => { const win = window as unknown as { disposeLeft: () => void; disposeRight: () => void }; win.disposeLeft(); win.disposeRight(); });
      await page.waitForTimeout(150);
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`PASS ${engine.name()}: bundled standalone mount, scoped API/state/DOM, remount and disposal`);
    } finally { await browser.close(); }
  }
} finally { server.stop(); }
