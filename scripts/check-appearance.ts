import "./no-system-browser";
import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';
import { chromium, webkit } from 'playwright';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRecentsLaunch } from '../src/server/lifecycle';
import { createWebBundleResponder } from '../src/web/bundle';

// Bun can terminate WebKit during GC after Chromium closes in the same process.
// Isolate engine lifecycles, as in the Settings surface check, and bound cleanup hangs.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
      timeout: 120_000, killSignal: 'SIGKILL',
    });
    const code = await child.exited;
    if (code !== 0) throw new Error(`${engine}: appearance check failed (exit ${code}; 120s process deadline)`);
  }
  process.exit(0);
}
if (!['chromium', 'webkit'].includes(process.env.TETHER_CHECK_ENGINE)) throw new Error('Unknown appearance check engine');

const scratch = await mkdtemp(join(tmpdir(), 'tether-appearance-'));
const config = resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), opener: async () => {} });
const check = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
const original = '# Appearance\n\nA paragraph.\n';
try {
  await daemon.ready;
  for (const [name, type] of Object.entries({ chromium, webkit })) {
    if (process.env.TETHER_CHECK_ENGINE && process.env.TETHER_CHECK_ENGINE !== name) continue;
    console.log(`${name}: starting appearance checks`);
    const browser = await type.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const reader = await context.newPage(), folio = await context.newPage(), library = await context.newPage();
      const errors: string[] = [];
      // WebKit reports requests cancelled during reload as access-control errors.
      reader.on('pageerror', error => { if (name === 'webkit' && /\/api\/draft due to access control checks/.test(error.message)) return; errors.push(error.message); }); folio.on('pageerror', error => errors.push(error.message));
      reader.setDefaultTimeout(12000); folio.setDefaultTimeout(12000); library.setDefaultTimeout(12000);
      library.on('pageerror', error => errors.push(error.message));
      const path = join(scratch, `${name}.md`);
      await writeFile(path, original);
      const launch = (await daemon.launchView((await daemon.service.open(path)).documentId));
      await reader.goto(launch.url);
      await reader.locator('.ProseMirror').waitFor();
      await folio.goto((await controlRecentsLaunch(config)).url);
      await folio.goto(new URL('settings', folio.url()).href);
      await folio.locator('#freshness').waitFor({ state: 'hidden' });
      await library.goto((await controlRecentsLaunch(config)).url);
      await library.locator('#freshness').waitFor({ state: 'hidden' });
      const openSettings = async () => {
        await folio.locator('#settings-dialog').waitFor({ state: 'visible' });
        // Settings wait for the service's values before they can be changed.
        await folio.locator('#ui-scale:enabled').waitFor();
        await folio.evaluate(() => document.fonts.ready);
      };
      const scale = async (value: number) => folio.locator('#ui-scale').evaluate((el, value) => { (el as HTMLInputElement).value = String(value); el.dispatchEvent(new Event('input')); }, value);
      const bodySize = await reader.locator('.ProseMirror').evaluate(el => getComputedStyle(el).fontSize);
      const settingsGeometry = () => folio.locator('#settings-dialog').evaluate(dialog => {
        return [dialog, ...dialog.querySelectorAll('#settings-title, .settings-section, #ui-scale, #settings-save')].map(node => {
          const box = node.getBoundingClientRect();
          return { x: box.x, width: box.width, height: box.height, font: getComputedStyle(node).fontSize };
        });
      });
      const sameGeometry = async (before: unknown) => {
        const after = await settingsGeometry();
        check(JSON.stringify(after) === JSON.stringify(before), `settings layout resized during preview: ${JSON.stringify({ before, after })}`);
      };
      await openSettings();
      const geometry = await settingsGeometry();
      const initialScale = await reader.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale'));
      const libraryFont = await library.locator('.tether-folio').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const pinned = await folio.locator('#settings-dialog').evaluate(el => getComputedStyle(el).fontSize);
      await scale(150);
      await folio.screenshot({ path: join(tmpdir(), `tether-${name}-settings.png`) });
      await reader.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(1.5)));
      check(await folio.locator('#settings-dialog').evaluate(el => getComputedStyle(el).fontSize) === pinned, 'settings resized during preview');
      await sameGeometry(geometry);
      await library.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
      await library.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, await reader.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')));
      check(Math.abs(await library.locator('.tether-folio').evaluate(el => parseFloat(getComputedStyle(el).fontSize)) - libraryFont * 1.5) < .01, 'Folio live preview');
      check(Math.abs(await reader.locator('.milkdown-top-bar').evaluate(el => el.getBoundingClientRect().height) - 44 * Math.max(1, interfaceScaleFactor(1.5))) < .05, 'reader live preview');
      check(await reader.locator('.ProseMirror').evaluate(el => getComputedStyle(el).fontSize) === bodySize, 'interface scale changed document content');
      await folio.locator('#settings-cancel').click();
      await reader.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(1)));
      await sameGeometry(geometry);
      await library.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
      await library.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, initialScale);
      await openSettings(); await scale(145);
      await reader.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(1.45)));
      await folio.reload(); await folio.locator('#ui-scale').waitFor();
      await reader.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(1)));
      await reader.locator('#note').click();
      const resize = reader.getByRole('separator', { name: 'Threads width' });
      await resize.focus(); const resized = reader.waitForResponse(response => response.url().endsWith('api/preferences') && response.request().method() === 'PUT'); await reader.keyboard.press('ArrowLeft');
      await reader.waitForFunction(() => document.querySelector('.wm-rail-resizer')?.getAttribute('aria-valuenow') === '316');
      await resized;
      check(JSON.parse(await readFile(config.preferencesPath, 'utf8')).railWidth === 316, 'rail width persisted');
      await reader.reload();
      // The view restores its open drawer after the reload (spec, Stop 2, November 27); a click would close it.
      await reader.waitForFunction(() => document.querySelector('.wm-annotation-rail')?.getAttribute('data-open') === 'true');
      check(await reader.getByRole('separator', { name: 'Threads width' }).getAttribute('aria-valuenow') === '316', 'rail restored after reload');
      await reader.locator('#note').click();
      await openSettings(); await scale(125); await folio.locator('#settings-save').click();
      await folio.waitForFunction(() => !(document.querySelector('#settings-save') as HTMLButtonElement).disabled);
      check(JSON.parse(await readFile(config.preferencesPath, 'utf8')).uiScale === 1.25, 'scale persisted');
      await reader.reload(); await reader.locator('.ProseMirror').waitFor();
      check(await reader.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) === String(interfaceScaleFactor(1.25)), 'reader restored scale');
      await folio.reload(); await folio.locator('#freshness').waitFor({ state: 'hidden' }); await openSettings();
      check(await folio.locator('#ui-scale').inputValue() === '125', 'Settings restored saved scale');
      check(parseFloat(await folio.locator('#settings-dialog').evaluate(el => getComputedStyle(el).fontSize)) === parseFloat(pinned) * 1.25, 'Settings pins the saved scale after reload');
      const savedGeometry = await settingsGeometry();
      await scale(100); await sameGeometry(savedGeometry); await folio.locator('#settings-save').click(); await folio.waitForFunction(() => !(document.querySelector('#settings-save') as HTMLButtonElement).disabled);
      // A preview lasts while its owner's socket is open, with nothing renewing it, and ends when a crash closes the socket.
      await folio.evaluate(async () => {
        const socket = new WebSocket(new URL('api/events?previewOwner=crashed-test', location.href).href.replace(/^http/, 'ws'));
        await new Promise(resolve => { socket.onopen = resolve; });
        (window as unknown as { crashed: WebSocket }).crashed = socket;
        await fetch('api/preferences-preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner: 'crashed-test', uiScale: .8 }) });
      });
      await reader.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(interfaceScale.min)));
      if (name === 'chromium') {
        // Longer than the 15-second lease the preview once had.
        await Bun.sleep(16_000);
        check(await reader.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) === String(interfaceScaleFactor(interfaceScale.min)), 'preview ended while its socket was open');
      }
      await folio.evaluate(() => (window as unknown as { crashed: WebSocket }).crashed.close());
      await reader.waitForFunction(expected => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(1)), { timeout: 5000 });
      console.log(`${name}: appearance and preview checks passed`);
      await reader.evaluate(async () => { await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ railWidth: 300 }) }); });
      check(errors.length === 0, errors.join('\n'));
      console.log(`PASS ${name}: live scale, cancel, persistence, expiry`);
      await context.close();
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
