import "./no-system-browser";
import { chromium, webkit, type Page } from 'playwright';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { runCli } from '../src/cli/main';

const root = await mkdtemp(join(tmpdir(), 'tether-suspension-'));
const config = resolveConfig({ profile: 'suspension-test', configDir: join(root, 'config'), runtimeDir: join(root, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), opener: async () => {} });
const check = (value: unknown, message: string) => { if (!value) throw Error(message); };
const hostState = (page: Page, visible: boolean) => page.evaluate(state => {
  (window as any).__tetherHostState = state;
  dispatchEvent(new Event('tether-host-state'));
}, { visible });
try {
  await daemon.ready;
  const path = join(root, 'document.md');
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    await writeFile(path, '# Suspension\n\n' + Array.from({ length: 70 }, (_, i) => `Paragraph ${i}: reading position and retained state.\n\n`).join(''));
    const browser = await engine.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
      const requests: string[] = [];
      page.on('request', request => { const endpoint = new URL(request.url()).pathname.split('/api/')[1]; if (endpoint) requests.push(endpoint); });
      const isEventSocket = (socket: { url(): string }) => new URL(socket.url()).pathname.endsWith('/api/events');
      let eventSockets = 0;
      page.on('websocket', socket => { if (isEventSocket(socket)) eventSockets++; });
      await page.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
      await page.locator('.ProseMirror').waitFor();
      await page.waitForFunction(() => !document.querySelector('#editor')?.hasAttribute('inert'));
      await page.evaluate(() => { document.querySelector('.wm-document-scroll')!.scrollTop = 1500; });
      await page.waitForTimeout(2200);
      const initialScroll = await page.locator('.wm-document-scroll').evaluate(el => el.scrollTop);
      const draftWrites = requests.filter(x => x === 'draft').length;
      await page.waitForTimeout(3200);
      check(requests.filter(x => x === 'draft').length === draftWrites, `${name}: unchanged reader kept writing drafts`);
      const socketsBeforeHide = eventSockets;
      await hostState(page, false);
      await page.waitForTimeout(400);
      const hiddenStart = requests.length;
      await page.waitForTimeout(8000);
      check(requests.length === hiddenStart, `${name}: hidden reader made requests: ${requests.slice(hiddenStart)}`);
      const hiddenEdit = 'Paragraph changed while hidden.';
      await appendFile(path, `\n${hiddenEdit}\n`);
      const started = Date.now();
      await hostState(page, true);
      await page.waitForFunction(scroll => document.querySelector('.wm-document-scroll')?.scrollTop === scroll, initialScroll);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const resumeMs = Date.now() - started;
      try {
        await Promise.all([
          eventSockets > socketsBeforeHide ? undefined : page.waitForEvent('websocket', { predicate: isEventSocket, timeout: 5000 }),
          page.waitForFunction(text => document.querySelector('.ProseMirror')?.textContent?.includes(text), hiddenEdit, { timeout: 5000 }),
        ]);
      } catch (cause) {
        throw Error(`${name}: reader did not revalidate on return`, { cause });
      }
      console.log(`${name}: reader quiet while hidden; unchanged drafts deduplicated; retained scroll=${initialScroll}; warm visible check=${resumeMs}ms`);
      await page.close();

      const result = await runCli(['folio', '--url', '--host', 'browser'], { config });
      if (!result.response.ok) throw Error('Folio launch failed: ' + JSON.stringify(result.response));
      const launch = result.response.data as { url: string };
      const folio = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      const folioRequests: string[] = [];
      let sockets = 0;
      folio.on('request', request => { const endpoint = new URL(request.url()).pathname.split('/api/')[1]; if (endpoint) folioRequests.push(endpoint); });
      folio.on('websocket', socket => { if (isEventSocket(socket)) sockets++; });
      await folio.goto(launch.url);
      await folio.locator('#filter').waitFor();
      await folio.waitForFunction(() => !document.querySelector('#add')?.hasAttribute('disabled'));
      await folio.waitForTimeout(300);
      check(sockets === 1, `${name}: Folio did not hold one event socket (${sockets})`);
      await folio.locator('#filter').fill('preserve this filter');
      // Idle and visible, past every interval the Folio once polled on (30 s Folio, 60 s updates): no request.
      await folio.clock.install();
      const idleStart = folioRequests.length;
      await folio.clock.fastForward(90_000);
      await folio.waitForTimeout(300);
      check(folioRequests.length === idleStart, `${name}: idle Folio made requests: ${folioRequests.slice(idleStart)}`);
      await hostState(folio, false);
      await folio.waitForTimeout(200);
      const folioHiddenStart = folioRequests.length;
      await folio.clock.fastForward(90_000);
      await folio.waitForTimeout(100);
      check(folioRequests.length === folioHiddenStart && sockets === 1, `${name}: hidden Folio requested state`);
      // Returning to view connects again; the service scans the files afresh and sends them.
      await hostState(folio, true);
      await folio.waitForTimeout(500);
      check(sockets === 2, `${name}: Folio did not reconnect on return`);
      check(folioRequests.length === folioHiddenStart, `${name}: Folio asked over HTTP on return: ${folioRequests.slice(folioHiddenStart)}`);
      check(await folio.locator('#filter').inputValue() === 'preserve this filter', `${name}: filter lost on return`);
      check(!folioRequests.includes('presence'), `${name}: Folio asked for presence`);
      console.log(`${name}: Folio idle and hidden made no requests; return reconnected once and retained filters`);
      await folio.close();
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
