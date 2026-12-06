import "./no-system-browser";
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRecentsLaunch } from '../src/server/lifecycle';
import { createWebBundleResponder } from '../src/web/bundle';
import { builtInDesign, type CustomTheme } from '../src/shared/themes';
import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';

// Keep each engine in its own Bun runtime, as in the other Settings/top-bar checks.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: 'inherit', stderr: 'inherit', timeout: 180_000, killSignal: 'SIGKILL',
    });
    assert.equal(await child.exited, 0, `${engine}: interface scale checks failed`);
  }
  process.exit(0);
}
const name = process.env.TETHER_CHECK_ENGINE;
assert(name === 'chromium' || name === 'webkit');
const engine = name === 'chromium' ? chromium : webkit;
const scratch = await mkdtemp(join(tmpdir(), 'tether-scale-'));
const output = process.env.TETHER_SCALE_SCREENSHOTS;
const assets = await createWebBundleResponder();
const browser = await engine.launch();
const near = (actual: number, expected: number, label: string) => assert(Math.abs(actual - expected) < .05, `${label}: ${actual} != ${expected}`);
try {
  if (output) await mkdir(output, { recursive: true });
  for (const [scenario, old] of [['fresh', null], ['old-85', .85], ['old-100', 1]] as const) {
    const config = resolveConfig({ profile: 'test', configDir: join(scratch, scenario, 'config'), runtimeDir: join(scratch, scenario, 'runtime') });
    if (old !== null) {
      await mkdir(config.configDir, { recursive: true });
      await writeFile(config.preferencesPath, JSON.stringify({ fontSizingVersion: 1, theme: 'tether', uiScale: old }));
    }
    const expected = old === null ? 1 : old / interfaceScale.base;
    const factor = interfaceScaleFactor(expected);
    const daemon = createDaemon({ config, web: assets, opener: async () => {} });
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    context.setDefaultTimeout(15000);
    try {
      await daemon.ready;
      const path = join(scratch, `${scenario}.md`), body = '# Interface scale\n\nDocument text keeps its size.\n';
      await writeFile(path, body);
      const reader = await context.newPage();
      await reader.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
      await reader.locator('.ProseMirror').waitFor();
      const controlWidth = async () => (await reader.locator('#source').boundingBox())!.width;
      near(await controlWidth(), 32 * factor, `${scenario} rendered size`);
      const bodySize = await reader.locator('.ProseMirror').evaluate(el => getComputedStyle(el).fontSize);
      await reader.locator('#zoom').click();
      const scale = reader.locator('#zoom-menu').getByRole('slider', { name: 'Interface scale', exact: true });
      assert.equal(await scale.inputValue(), String(Math.round(expected * 100)));
      assert.equal(await scale.getAttribute('min'), '80'); assert.equal(await scale.getAttribute('max'), '180');
      assert.equal(await reader.locator('#zoom-slider').inputValue(), '100');
      assert.equal(await reader.locator('#zoom-menu').getByRole('slider', { name: 'Note text', exact: true }).inputValue(), '16');
      const settings = await context.newPage();
      await settings.goto((await controlRecentsLaunch(config)).url);
      const previews: unknown[] = [];
      settings.on('request', request => { if (request.url().endsWith('/api/preferences-preview')) previews.push(request.postDataJSON()); });
      await settings.goto(new URL('settings', settings.url()).href);
      await settings.locator('#ui-scale:enabled').waitFor();
      assert.equal(await settings.locator('#ui-scale').inputValue(), String(Math.round(expected * 100)));
      assert.equal(await settings.locator('#ui-scale').getAttribute('min'), '80');
      assert.equal(await settings.locator('#ui-scale').getAttribute('max'), '180');
      near(await settings.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale'))), factor, 'Settings initial scale');
      // Settings previews only a change, never on its own; an untouched Save keeps the unrounded migrated value.
      const saved = settings.waitForRequest(request => request.url().endsWith('/api/preferences') && request.method() === 'POST');
      await settings.locator('#settings-save').click();
      assert.equal((await saved).postDataJSON().uiScale, expected, 'Settings save quantized the saved size');
      assert.deepEqual(previews, [], 'Settings previewed without a change');
      await settings.waitForFunction(() => document.querySelector('#settings-feedback')?.textContent === 'Preferences saved.');
      const stored = JSON.parse(await readFile(config.preferencesPath, 'utf8'));
      assert.equal(stored.interfaceScaleVersion, 1); assert.equal(stored.uiScale, expected);
      near(await controlWidth(), 32 * factor, 'Untouched Settings save resized reader');
      assert.equal(await reader.locator('.ProseMirror').evaluate(el => getComputedStyle(el).fontSize), bodySize);
      if (scenario === 'fresh') {
        const custom: CustomTheme = { ...builtInDesign('tether')!, id: 'custom-scale-plum', name: 'Scale plum', colors: { ...builtInDesign('tether')!.colors, primary: '#713a82', selected: '#dec6eb', background: '#f7f1fa' } };
        for (const theme of ['tether', 'tether-dark', 'paseo-claude', custom.id] as const) {
          const design = theme === custom.id ? custom : builtInDesign(theme)!;
          await reader.evaluate(async value => {
            const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
            if (!response.ok) throw Error('Theme update failed');
          }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
          await reader.waitForFunction(background => document.documentElement.style.getPropertyValue('--wm-color-background') === background, design.colors.background);
          if (output && name === 'chromium') {
            await reader.evaluate(() => document.fonts.ready);
            await reader.screenshot({ path: join(output, `${theme}-reader-100.png`), animations: 'disabled' });
            await settings.reload();
            await settings.locator('#freshness').waitFor({ state: 'hidden' });
            await settings.waitForFunction(background => getComputedStyle(document.documentElement).getPropertyValue('--wm-color-background').trim() === background, design.colors.background);
            await settings.screenshot({ path: join(output, `${theme}-settings-100.png`), animations: 'disabled' });
          }
        }
      }
      await settings.close();
      await reader.reload(); await reader.locator('.ProseMirror').waitFor();
      near(await controlWidth(), 32 * factor, 'Reload changed saved size');
      assert.equal(await readFile(path, 'utf8'), body, 'Scale edited Markdown');
      console.log(`PASS ${name} ${scenario}: label ${Math.round(expected * 100)}%, physical ${factor}, exact preview/save/reload, independent document/note sizing`);
    } finally { await context.close(); await daemon.stop(); }
  }
} finally { await browser.close(); await rm(scratch, { recursive: true, force: true }); }
