import "./no-system-browser";
import { checkFolioLayout } from '../tests/browser/folio-layout';
import { checkFolioHostOpen } from './fixtures/folio-host-open';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { createWebBundleResponder } from '../src/web/bundle';
import { folioHtml, folioTheme } from '../src/web/folio-page';
import { isFolioBridgeSource } from '../integrations/paseo/client/web-folio';
import type { mountFolio } from '../src/web/folio';

// As in the canvas/Settings checks, isolate engines from Bun 1.3.9's mixed-browser GC teardown.
const engineName = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9);
if (!engineName) {
  for (const name of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`], { stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await child.exited, 0, `${name}: Folio checks failed`);
  }
  process.exit(0);
}
assert(['chromium', 'webkit'].includes(engineName), `Unknown Folio engine: ${engineName}`);

const assets = await createWebBundleResponder();
const fixture = await Bun.build({ entrypoints: ['./scripts/fixtures/folio-module.ts'], target: 'browser' });
assert(fixture.success, fixture.logs.map(String).join('\n'));
const fixtureJs = fixture.outputs.find(output => output.path.endsWith('.js'))!;
const reads = new Map<string, number>();
const files = [{ id: 'one', name: 'One', path: '/one.md', machine: { id: 'machine', name: 'Studio', qualifyPaths: false }, view: 'active', agents: [{ agentId: 'agent', receiverId: 'receiver', name: 'Reviewer', icon: null, colorSlot: 1, state: 'idle' }], unread: true, seen: null }, { id: 'two', name: 'Two', path: '/two.md', machine: { id: 'machine', name: 'Studio', qualifyPaths: false }, view: 'active', agents: [], unread: false, seen: null }];
const snapshot = () => ({ sequence: 1, files, filters: ['design', 'review', 'docs', 'archive', 'workspace', 'long-project-name'].map(text => ({ text, active: false })), retention: { mode: 'forever' } });
// The Folio's event socket, as the service opens it: its files and appearance on connect.
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, websocket: {
  open(socket) { socket.send(JSON.stringify({ type: 'folio', snapshot: snapshot() })); socket.send(JSON.stringify({ type: 'preferences', preferences: folioTheme() })); },
  message() {},
}, async fetch(request, bun) {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/api/events')) {
    reads.set(path, (reads.get(path) ?? 0) + 1);
    return bun.upgrade(request) ? undefined : new Response(null, { status: 426 });
  }
  if (path.startsWith('/assets/')) return assets(request);
  if (path === '/folio/' || path === '/r/test/') return new Response(folioHtml({ serviceControls: false, embedded: path === '/r/test/' }), { headers: { 'content-type': 'text/html' } });
  if (path === '/fixture.js') return new Response(fixtureJs, { headers: { 'content-type': 'text/javascript' } });
  if (path === '/instances') return new Response('<!doctype html><link rel="stylesheet" href="/assets/folio.css"><style>body{display:grid;grid-template-columns:1fr 1fr;gap:80px}#outside{grid-column:1/-1}#left,#right{height:650px;min-width:0}</style><input id="outside"><div id="left"></div><div id="right"></div><script type="module" src="/fixture.js"></script>', { headers: { 'content-type': 'text/html' } });
  if (path.endsWith("/filters")) await Bun.sleep(100);
  reads.set(path, (reads.get(path) ?? 0) + 1);
  return Response.json({ ...snapshot(), preferences: folioTheme() });
} });
try {
  const shell = await (await fetch(new URL('/folio/', server.url))).text();
  assert(!shell.includes('id="list"'), 'The module must render the list');
  assert(shell.includes('src="/assets/folio.js"'));
  assert(!/<script(?![^>]*\b(?:src|application\/json)\b)[^>]*>\s*\S/.test(shell), 'No inline behavior');
  for (const name of ['folio.js', 'folio.css', 'folio-browser.js']) {
    const response = await fetch(new URL('/assets/' + name, server.url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store', 'Stable boot assets must revalidate across builds');
  }
  for (const engine of [chromium, webkit].filter(engine => engine.name() === engineName)) {
    const browser = await engine.launch();
    try {
      await checkFolioHostOpen(browser, assets);
      // A failed entry, imported chunk, or stylesheet must leave an actionable page.
      for (const blocked of ['**/assets/folio.js', '**/assets/chunk-*.js', '**/assets/folio.css', '**/assets/folio-browser.js']) {
        const failed = await browser.newPage();
        let aborted = 0;
        await failed.route(blocked, route => { aborted++; return route.abort(); });
        await failed.goto(new URL('/folio/', server.url).href, { waitUntil: 'networkidle' });
        assert(aborted > 0, `Failure fixture must actually block ${blocked}`);
        assert(await failed.locator('#folio-boot').isVisible());
        assert(await failed.getByRole('link', { name: 'Reload Tether' }).isVisible());
        assert.equal(await failed.locator('.file').count(), 0);
        await failed.unroute(blocked);
        await failed.getByRole('link', { name: 'Reload Tether' }).click();
        await failed.locator('.file').first().waitFor();
        assert.equal(await failed.locator('#folio-boot').count(), 0);
        await failed.close();
      }
      const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto(new URL('/folio/', server.url).href);
      await page.locator('.file').first().waitFor();
      assert.equal(await page.locator('.file').count(), 2);
      await page.evaluate(() => localStorage.setItem('tether.folio.view.v1', JSON.stringify({ currentDocument: 'one' })));
      await page.reload();
      await page.locator('.file').first().waitFor();
      await checkFolioLayout(page, page.locator('.tether-folio'));
      await page.goto(new URL('/r/test/', server.url).href);
      await page.locator('.file').first().waitFor();
      const bridgeMessage = page.waitForEvent('console', message => message.text().startsWith('tether:open-browser:'));
      await page.locator('#more').click();
      await page.locator('[data-app-action="settings"]').click();
      const message = await bridgeMessage;
      assert.equal(message.text(), 'tether:open-browser:' + new URL('/r/test/settings', server.url).href);
      assert.equal(new URL(message.location().url).pathname, '/assets/folio-browser.js');
      assert(isFolioBridgeSource(new URL(message.location().url), new URL(page.url()), 'folio'));
      assert(isFolioBridgeSource(new URL(message.location().url), new URL('/s/test/', server.url), 'reader'));
      await page.goto(new URL('/instances', server.url).href);
      await page.waitForFunction(() => 'mountFolio' in window);
      await page.evaluate(() => {
        const win = window as unknown as { mountFolio: typeof mountFolio; disposeLeft: () => void; disposeRight: () => void };
        win.disposeLeft = win.mountFolio(document.getElementById('left')!, { apiBase: '/left/api', stateKey: 'left-workspace', serviceControls: false });
        win.disposeRight = win.mountFolio(document.getElementById('right')!, { apiBase: '/right/api', stateKey: 'right-workspace', serviceControls: false });
      });
      await page.locator('#right .file').first().waitFor();
      const references = await page.evaluate(() => {
        const problems: string[] = [];
        const ids = [...document.querySelectorAll('[id]')].map(node => node.id);
        if (ids.length !== new Set(ids).size) problems.push('Duplicate IDs');
        for (const root of document.querySelectorAll('.tether-folio')) {
          for (const label of root.querySelectorAll<HTMLLabelElement>('label[for]')) {
            if (!label.control || !root.contains(label.control)) problems.push(`${root.id}: incorrect label control`);
          }
          for (const node of root.querySelectorAll('[for],[list],[aria-labelledby],[aria-describedby],[aria-controls]')) {
            for (const attribute of ['for', 'list', 'aria-labelledby', 'aria-describedby', 'aria-controls']) {
              for (const id of (node.getAttribute(attribute) ?? '').split(/\s+/).filter(Boolean)) {
                if (!root.contains(document.getElementById(id))) problems.push(`${root.id}: unresolved ${attribute}=${id}`);
              }
            }
          }
        }
        return problems;
      });
      assert.deepEqual(references, [], 'Labels and all accessible references must belong to their instance');
      await page.locator('#left .file').first().click({ button: 'right' });
      assert.equal(await page.locator('.menu.open').count(), 1);
      await page.locator('#right .file').first().click({ button: 'right' });
      assert.equal(await page.locator('.menu.open').count(), 1, 'Changing mount must close the previous menu');
      const menuButtons = page.locator('#right .menu.open button:not([hidden]):not(:disabled)');
      assert(await menuButtons.nth(0).evaluate(node => node === document.activeElement));
      await page.keyboard.press('ArrowDown');
      assert(await menuButtons.nth(1).evaluate(node => node === document.activeElement), 'One ArrowDown advances exactly once');
      await page.locator('#outside').focus();
      await page.keyboard.press('ArrowDown');
      assert(await page.locator('#outside').evaluate(node => node === document.activeElement), 'Other host controls keep their keys');
      // WebKit drops the click's clipboard permission if the write starts after the snapshot fetch.
      await page.evaluate(() => {
        const w = window as any; w.clip = { inClick: false, wrote: null as null | boolean, text: '' };
        document.addEventListener('click', () => { w.clip.inClick = true; setTimeout(() => { w.clip.inClick = false; }); }, true);
        navigator.clipboard.write = async (items: ClipboardItems) => { w.clip.wrote = w.clip.inClick; w.clip.text = await (await items[0]!.getType('text/plain')).text(); };
      });
      await page.locator('#right .file').first().click({ button: 'right' });
      await page.locator('.menu.open [data-action="copy-path"]').click();
      await page.waitForFunction(() => (window as any).clip.text);
      assert.equal(await page.evaluate(() => (window as any).clip.wrote), true, 'Copy file path starts the clipboard write inside the click');
      assert.match(await page.evaluate(() => (window as any).clip.text), /\.md$/);
      for (const id of ['left', 'right']) {
        await page.locator(`#${id} .file`).first().focus();
        await page.keyboard.press('Shift+F10');
        assert.equal(await page.locator('.menu.open').count(), 1, 'Keyboard menu switching also closes the previous mount');
      }
      const consumed = await page.locator('#right').evaluate(root => {
        root.setAttribute('hidden', '');
        const event = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
        root.querySelector('button')!.dispatchEvent(event);
        root.removeAttribute('hidden');
        return event.defaultPrevented;
      });
      assert(!consumed, 'Hidden mounts must not consume keys');
      await page.locator('#left [data-folio-id="filter"]').fill('One');
      assert.equal(await page.locator('#left .file').count(), 1);
      assert.equal(await page.locator('#right .file').count(), 2);
      await page.locator('#left [data-folio-id="select"]').evaluate((button: HTMLButtonElement) => button.click());
      await page.locator('#left .file-check').last().check();
      assert(await page.locator('#left').evaluate(node => node.classList.contains('selecting')));
      assert(!await page.locator('#right').evaluate(node => node.classList.contains('selecting')));
      assert.equal(await page.locator('#outside').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(255, 255, 255)', 'Folio layout must not style its neighbors');
      await page.evaluate(() => (window as unknown as { disposeLeft: () => void }).disposeLeft());
      const stopped = reads.get('/left/api/events');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForTimeout(80);
      assert.equal(reads.get('/left/api/events'), stopped, 'Unmount must remove wake listeners');
      assert.equal(await page.locator('#left').textContent(), '');
      await page.evaluate(() => {
        const win = window as unknown as { mountFolio: typeof mountFolio; disposeLeft: () => void };
        win.disposeLeft = win.mountFolio(document.getElementById('left')!, { apiBase: '/left/api', stateKey: 'left-workspace', serviceControls: false });
      });
      await page.locator('#left .file').waitFor();
      assert.equal(await page.locator('#left [data-folio-id="filter"]').inputValue(), 'One');
      assert.equal(await page.locator('#right [data-folio-id="filter"]').inputValue(), '');
      // Aborting a save must not let its completion touch an unmounted root.
      await page.locator('#left [data-folio-id="filter-save"]').click();
      await page.evaluate(() => { const win = window as unknown as { disposeLeft: () => void; disposeRight: () => void }; win.disposeLeft(); win.disposeRight(); });
      await page.waitForTimeout(150);
      assert.deepEqual(errors, []);
      await page.evaluate(() => {
        const win = window as unknown as { mountFolio: typeof mountFolio; disposeLeft: () => void };
        win.disposeLeft = win.mountFolio(document.getElementById('left')!, { apiBase: '/left/api', stateKey: 'drawer-workspace', drawer: true, importPackages: false, serviceControls: false });
      });
      await page.locator('#left .file').first().waitFor();
      assert(await page.locator('#left [data-app-action="import"]').isHidden());
      assert(await page.locator('#left [data-app-action="restart"]').isHidden());
      await page.locator('#left [data-folio-id="more"]').click();
      const settingsPopup = page.waitForEvent('popup');
      await page.locator('#left [data-app-action="settings"]').click();
      const settingsPopupPage = await settingsPopup;
      await settingsPopupPage.waitForURL('**/settings');
      await settingsPopupPage.close();
      await page.evaluate(() => (window as unknown as { disposeLeft: () => void }).disposeLeft());
      await page.close();
      console.log(`PASS ${engine.name()}: boot failure/retry, actual bridge provenance, unique ID references, isolated menu keys, scoped state and disposal`);
    } finally { await browser.close(); }
  }
} finally { server.stop(); }
