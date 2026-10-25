/** Desktop agent surfaces against an isolated daemon, in Chromium and WebKit. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { builtInDesign, type CustomTheme } from '../src/shared/themes';
import { runCli } from '../src/cli/main';

const directory = await mkdtemp('/tmp/tether-agent-menu-');
const config = resolveConfig({ profile: 'test', runtimeDir: join(directory, 'runtime'), configDir: join(directory, 'config') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), startupGraceMs: 600_000 });
const screenshots = process.env.TETHER_AGENT_MENU_SCREENSHOTS;
const custom: CustomTheme = { ...builtInDesign('tether')!, id: 'custom-agent-menu', name: 'Agent review plum', colors: { ...builtInDesign('tether')!.colors, primary: '#713a82', annotation: '#a84667', selected: '#dec6eb', background: '#f7f1fa' } };
try {
  await daemon.ready;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [engineName, engine] of Object.entries({ chromium, webkit })) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(12000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      const path = join(directory, `${engineName}.md`);
      await writeFile(path, '# Agent menus\n\nA paragraph for review.\n');
      const cli = async (args: string[]) => {
        const result = await runCli(args, { config, env: { PASEO_AGENT_ID: engineName, TETHER_PASEO_HOST_ID: 'host' } });
        assert.equal(result.exitCode, 0, JSON.stringify(result.response));
      };
      await cli(['turn', 'register', path, '--actor', `Builder ${engineName}`]);
      const grant = await daemon.service.open(path);
      const body = await daemon.service.read(grant);
      await daemon.service.appendComment({ session: grant, actor: `paseo:${engineName}`, body: 'The agent menu is available from every signature.',
        anchor: { exact: 'A paragraph for review.', prefix: '', suffix: '', projectionStart: 12, projectionEnd: 35, bodyRevision: body.bodyRevision }, expectedBodyRevision: body.bodyRevision, operationId: 'comment' });
      await page.goto(daemon.mintTicket(grant).url);
      await page.locator('.ProseMirror').waitFor();
      await page.locator('#comment').click();
      await page.locator('.wm-thread-summary').click();
      const signature = page.locator('.wm-message-author').first();
      await signature.filter({ hasText: `Builder ${engineName}` }).waitFor();
      const menu = page.locator('.wm-agent-menu');
      const assertMenu = async () => {
        await menu.waitFor();
        await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.wm-agent-menu')!).opacity) === 1);
        assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Rename agent…', 'Copy role takeover prompt', 'Add another agent']);
        assert.equal(await page.locator('.wm-context-menu').count(), 0);
      };
      for (const target of [signature, signature.locator('.wm-agent-icon'), page.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button'), page.locator('.wm-turn-caption').filter({ hasText: `Builder ${engineName}` })]) {
        await target.click({ button: 'right' }); await assertMenu(); await page.keyboard.press('Escape');
      }
      await page.locator('.wm-thread-summary').click();
      await page.locator('.wm-actor-dot').click({ button: 'right' }); await assertMenu(); await page.keyboard.press('Escape');
      await page.locator('.wm-thread-summary').click();
      await signature.focus(); await page.keyboard.press('Shift+F10'); await assertMenu();
      await page.keyboard.press('End'); assert.equal(await page.locator(':focus').textContent(), 'Add another agent');
      await page.keyboard.press('Home'); assert.equal(await page.locator(':focus').textContent(), 'Rename agent…');
      await page.keyboard.press('Escape'); assert(await signature.evaluate(el => document.activeElement === el));
      await signature.press('ContextMenu'); await assertMenu();
      await page.getByRole('menuitem', { name: 'Rename agent…' }).click();
      await page.getByRole('textbox', { name: 'Agent name', exact: true }).fill(`Renamed ${engineName}`);
      await page.getByRole('textbox', { name: 'Agent name', exact: true }).press('Enter');
      await signature.filter({ hasText: `Renamed ${engineName}` }).waitFor();
      // A completed host turn attributes incoming wording to the same role.
      const lease = daemon.hostTurns.lease('local', 'host', 'fixture');
      const sent = await daemon.turnOperation('send', { path, agentId: `paseo:${engineName}`, operationId: `change-${engineName}` }, 'local', true) as any;
      await daemon.turnOperation('adapter', { action: 'claim', hostId: 'host', token: lease.token, signalId: sent.signalId });
      await daemon.turnOperation('adapter', { action: 'accepted', hostId: 'host', token: lease.token, signalId: sent.signalId });
      await writeFile(path, '# Agent menus\n\nA revised paragraph for review.\n');
      await daemon.turnOperation('adapter', { action: 'completed', hostId: 'host', token: lease.token, signalId: sent.signalId });
      await page.evaluate(() => dispatchEvent(new Event('online')));
      await page.locator('.tether-review-inserted').first().waitFor();
      for (const theme of ['tether', 'tether-dark', 'paseo-claude', custom.id] as const) {
        const design = theme === custom.id ? custom : builtInDesign(theme)!;
        await page.evaluate(async value => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
          if (!response.ok) throw Error('Theme failed');
        }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
        await page.waitForFunction(colors => document.documentElement.style.getPropertyValue('--wm-color-background') === colors.background && document.documentElement.style.getPropertyValue('--wm-color-primary') === colors.primary, design.colors);
        await signature.click({ button: 'right' }); await assertMenu();
        if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-signature.png`) });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(550);
        await page.locator('.tether-review-inserted').first().click({ button: 'right' });
        const heading = page.locator('.wm-menu-attribution');
        await heading.filter({ hasText: `Renamed ${engineName}` }).waitFor();
        await heading.click({ button: 'right' }); await assertMenu();
        if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-change-author.png`) });
        await page.keyboard.press('Escape');
        await page.waitForTimeout(550);
        await page.locator('.tether-review-inserted').first().click({ button: 'right' });
        await heading.focus(); await heading.press('Shift+F10'); await assertMenu(); await page.keyboard.press('Escape');
        // A context gesture on another agent must not count as a second tap on the last change.
        await signature.click({ button: 'right' }); await assertMenu(); await page.keyboard.press('Escape');
        assert.equal(await page.locator('.tether-review-before').count(), 0);
      }
      // Losing Go leaves a historical author renameable and add-agent available.
      await cli(['turn', 'unregister', path]);
      await page.locator('.wm-turn-agent[data-state="none"]').waitFor({ state: 'visible' });
      await signature.click({ button: 'right' });
      assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Rename agent…', 'Add another agent']);
      assert.equal(daemon.service.store.identities.resolve([`paseo:${engineName}`])[0]!.name, `Renamed ${engineName}`);
      assert.deepEqual(errors, []);
      console.log(`PASS ${engineName}: signatures/dots/Go, keyboard, rename, change-heading replacement, historical agent and four themes`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
