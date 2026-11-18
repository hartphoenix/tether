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
  await writeFile(join(directory, 'fixture.png'), await Bun.file('src/web/favicon.png').bytes());
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [engineName, engine] of Object.entries({ chromium, webkit })) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(12000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      const path = join(directory, `${engineName}.md`);
      const imageMarkdown = '\n![Fixture](fixture.png)\n';
      await writeFile(path, '# Agent menus\n\nA paragraph for review.\n' + imageMarkdown);
      const cli = async (args: string[]) => {
        const result = await runCli(args, { config, env: { PASEO_AGENT_ID: engineName, TETHER_PASEO_HOST_ID: 'host' } });
        assert.equal(result.exitCode, 0, JSON.stringify(result.response));
      };
      await cli(['turn', 'register', path, '--label', 'Legacy document label', '--actor', `Builder ${engineName}`]);
      const grant = await daemon.service.open(path);
      const body = await daemon.service.read(grant.documentId);
      await daemon.service.appendEvent({ type: "comment",  documentId: grant.documentId, actor: `paseo:${engineName}`, body: 'The agent menu is available from every signature.',
        anchor: { exact: 'A paragraph for review.', prefix: '', suffix: '', projectionStart: 12, projectionEnd: 35, bodyRevision: body.bodyRevision }, expectedBodyRevision: body.bodyRevision, operationId: 'comment' });
      await page.goto((await daemon.launchView(grant.documentId, { host: 'paseo', hostId: 'host', workspaceId: 'workspace' })).url);
      await page.locator('.ProseMirror').waitFor();
      const inventoryLease = daemon.hostTurns.lease('local', 'host', 'fixture');
      daemon.hostTurns.reportInventory('local', 'host', inventoryLease.token, { workspaces: [{ id: 'workspace', projectId: 'project' }], agents: [
        { id: `paseo:${engineName}`, name: 'Registered', workspaceId: 'workspace', projectId: 'project' },
        { id: 'paseo:unregistered', name: 'Available builder', workspaceId: 'workspace', projectId: 'project' },
      ] });
      await page.locator('#comment').click();
      await page.locator('.wm-thread-summary').click();
      const signature = page.locator(`.wm-message-author[data-author-id="paseo:${engineName}"]`).first();
      await signature.filter({ hasText: `Builder ${engineName}` }).waitFor();
      const menu = page.locator('.wm-agent-menu');
      const assertMenu = async (author = true) => {
        await menu.waitFor();
        await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.wm-agent-menu')!).opacity) === 1);
        assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), author ? ['Go', 'Rename agent…'] : ['Go', 'Add another agent', 'Rename agent…', 'Remove agent', 'Copy role takeover prompt']);
        for (const [label, icon] of (author ? [['Rename agent…', 'pencil']] : [['Add another agent', 'bot-plus-b'], ['Rename agent…', 'pencil'], ['Remove agent', 'bot-off'], ['Copy role takeover prompt', 'copy-slash']])) {
          assert.equal(await menu.getByRole('menuitem', { name: label, exact: true }).locator('.lucide-' + icon).count(), 1);
        }
        assert.equal(await menu.locator('.tether-agent-menu-badge svg').count(), 1);
        assert.equal(await menu.locator('.tether-menu-hint').count(), 0, 'Double-click hint belongs only in Folio');
        assert.equal(await page.locator('.wm-context-menu').count(), 0);
      };
      await page.locator('.wm-turn-button:visible').first().click({ button: 'right' });
      await menu.getByRole('menuitem', { name: 'Add another agent', exact: true }).click();
      await menu.getByRole('menuitem', { name: 'Copy prompt', exact: true }).waitFor();
      assert.equal(await menu.getByRole('menuitem', { name: 'New agent in this workspace', exact: true }).count(), 1);
      await menu.getByRole('menuitem', { name: 'Available builder', exact: true }).click();
      assert.equal(daemon.hostTurns.agents(grant.documentId!).some(a => a.agentId === 'paseo:unregistered'), false, 'sending a handoff must not register its recipient');
      assert(daemon.hostTurns.snapshot('local', 'host').signals.some(s => s.handoff && s.agentId === 'paseo:unregistered'));
      for (const target of [signature, signature.locator('.tether-author-dot'), page.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button'), page.locator('.wm-turn-caption').filter({ hasText: `Builder ${engineName}` })]) {
        await target.click({ button: 'right' }); await assertMenu(await target.evaluate(el => !el.matches('.wm-turn-button, .wm-turn-caption'))); await page.keyboard.press('Escape');
      }
      await page.locator('.wm-thread-summary').click();
      await page.locator('.wm-thread-actor .tether-author-dot').click({ button: 'right' }); await assertMenu(); await page.keyboard.press('Escape');
      await page.locator('.wm-thread-summary').click();
      await signature.focus(); await page.keyboard.press('Shift+F10'); await assertMenu();
      await page.keyboard.press('End'); assert.equal(await page.locator(':focus').textContent(), 'Rename agent…');
      await page.keyboard.press('Home'); assert.equal(await page.locator(':focus').textContent(), 'Go');
      await page.keyboard.press('Escape'); assert(await signature.evaluate(el => document.activeElement === el));
      await signature.press('ContextMenu'); await assertMenu();
      await page.getByRole('menuitem', { name: 'Rename agent…' }).click();
      await page.getByRole('textbox', { name: 'Agent name', exact: true }).fill(`Renamed ${engineName}`);
      await page.getByRole('textbox', { name: 'Agent name', exact: true }).press('Enter');
      await signature.filter({ hasText: `Renamed ${engineName}` }).waitFor();
      // A completed host turn attributes incoming wording to the same role.
      const lease = daemon.hostTurns.lease('local', 'host', 'fixture');
      const sent = await daemon.turnOperation('send', { path, agentId: `paseo:${engineName}`, operationId: `change-${engineName}` }, true) as any;
      await daemon.turnOperation('adapter', { action: 'claim', hostId: 'host', token: lease.token, signalId: sent.signalId });
      await daemon.turnOperation('adapter', { action: 'accepted', hostId: 'host', token: lease.token, signalId: sent.signalId });
      await writeFile(path, '# Agent menus\n\nA revised paragraph for review.\n' + imageMarkdown);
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
        if (screenshots && engineName === 'chromium') {
          daemon.hostTurns.lease('local', 'host', 'fixture');
          await page.keyboard.press('Escape');
          await page.locator('.wm-turn-button:visible').first().click({ button: 'right' });
          await menu.getByRole('menuitem', { name: 'Add another agent', exact: true }).click();
          await menu.getByRole('menuitem', { name: 'Copy prompt', exact: true }).waitFor();
          await page.screenshot({ path: join(screenshots, `${theme}-add-agent.png`) });
        }

        await page.keyboard.press('Escape');
        await page.waitForTimeout(550);
        await page.locator('.tether-review-inserted').first().click({ button: 'right' });
        const heading = page.locator('.wm-menu-attribution');
        await heading.filter({ hasText: `Renamed ${engineName}` }).waitFor();
        await heading.click({ button: 'right' }); await assertMenu();
        if (screenshots && engineName === 'chromium') await page.screenshot({ path: join(screenshots, `${theme}-change-author.png`) });
        await page.keyboard.press('Escape');
        assert(await page.locator('.ProseMirror').evaluate(el => document.activeElement === el));
        await page.waitForTimeout(550);
        await page.locator('.tether-review-inserted').first().click({ button: 'right' });
        await heading.focus(); await heading.press('Shift+F10'); await assertMenu(); await page.keyboard.press('Escape');
        assert(await page.locator('.ProseMirror').evaluate(el => document.activeElement === el));
        // A context gesture on another agent must not count as a second tap on the last change.
        await signature.click({ button: 'right' }); await assertMenu(); await page.keyboard.press('Escape');
        assert.equal(await page.locator('.tether-review-before').count(), 0);
      }
      // Both ways of replacing the change menu preserve editor focus through rename.
      for (const gesture of ['pointer', 'keyboard']) for (const finish of ['cancel', 'save']) {
        await page.waitForTimeout(550);
        await page.locator('.tether-review-inserted').first().click({ button: 'right' });
        const heading = page.locator('.wm-menu-attribution');
        if (gesture === 'pointer') await heading.click({ button: 'right' });
        else { await heading.focus(); await heading.press('Shift+F10'); }
        await menu.getByRole('menuitem', { name: 'Rename agent…' }).click();
        const input = page.getByRole('textbox', { name: 'Agent name', exact: true });
        if (finish === 'cancel') await input.press('Escape');
        else { await input.fill(`Renamed ${engineName} ${gesture}`); await input.press('Enter'); }
        await page.locator('.wm-agent-rename').waitFor({ state: 'detached' });
        assert(await page.locator('.ProseMirror').evaluate(el => document.activeElement === el));
      }
      // Real modal image viewer and its real drawer, including an agent reply.
      await page.locator('.milkdown-image-block').hover();
      await page.locator('.milkdown-image-block .wm-visual-comment').click();
      const dialog = page.locator('dialog.wm-diagram-viewer');
      await page.waitForFunction(() => document.querySelector('.wm-region-overlay')?.getAttribute('style')?.includes('pointer-events: auto'));
      const box = (await dialog.locator('.wm-region-overlay').boundingBox())!;
      await page.mouse.move(box.x + box.width * .1, box.y + box.height * .1);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * .6, box.y + box.height * .7, { steps: 5 });
      await page.mouse.up();
      await dialog.getByRole('textbox', { name: 'Comment', exact: true }).fill('Inspect this region');
      await dialog.locator('.wm-region-composer').getByRole('button', { name: 'Comment', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.wm-visual-status')?.textContent === 'Saved');
      await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
      const snapshot = await daemon.service.read(grant.documentId);
      const visual = (snapshot.annotations.threads as import('../src/core/index').DerivedThread[]).find(t => t.anchor.visual)!;
      const replyPath = join(directory, 'reply.txt'); await writeFile(replyPath, 'An agent reply in the image drawer.');
      await cli(['reply', path, visual.id, '--actor', 'Builder', '--body-file', replyPath, '--operation-id', `visual-reply-${engineName}`]);
      await page.evaluate(() => dispatchEvent(new Event('online')));
      const badge = page.locator('.milkdown-image-block .wm-visual-badge');
      await badge.filter({ hasText: '2' }).waitFor(); await badge.click();
      const viewerSignature = dialog.locator('.wm-message-author[data-author-id]').filter({ hasText: `Renamed ${engineName} keyboard` });
      await viewerSignature.waitFor();
      for (const target of [viewerSignature, viewerSignature.locator('.tether-author-dot')]) {
        await target.click({ button: 'right' }); await assertMenu();
        assert(await menu.evaluate(el => el.parentElement?.matches('dialog[open]')));
        assert(await menu.getByRole('menuitem').first().evaluate(el => document.activeElement === el));
        await menu.getByRole('menuitem', { name: 'Rename agent…' }).click();
        const input = dialog.getByRole('textbox', { name: 'Agent name', exact: true });
        assert(await input.evaluate(el => document.activeElement === el));
        await input.press('Escape');
        assert(await viewerSignature.evaluate(el => document.activeElement === el));
        assert(await dialog.isVisible());
      }
      await viewerSignature.press('Shift+F10'); await assertMenu();
      await menu.getByRole('menuitem', { name: 'Rename agent…' }).click();
      await dialog.getByRole('textbox', { name: 'Agent name', exact: true }).fill(`Renamed ${engineName}`);
      await dialog.getByRole('textbox', { name: 'Agent name', exact: true }).press('Enter');
      await dialog.locator('.wm-agent-rename').waitFor({ state: 'detached' });
      await page.waitForFunction(name => [...document.querySelectorAll('dialog .wm-message-author')].some(el => el.textContent === name && document.activeElement === el), `Renamed ${engineName}`);
      await dialog.locator('.wm-thread-summary').click();
      const dot = dialog.locator('.wm-thread-actor .tether-author-dot');
      const previewAuthor = dialog.locator('.wm-thread-actor[data-author-id]');
      await dot.click({ button: 'right' }); await assertMenu(); await page.keyboard.press('Escape');
      assert(await previewAuthor.evaluate(el => document.activeElement === el)); assert(await dialog.isVisible());
      await previewAuthor.press('ContextMenu'); await assertMenu();
      await menu.getByRole('menuitem', { name: 'Rename agent…' }).click();
      await dialog.getByRole('textbox', { name: 'Agent name', exact: true }).fill(`Dot renamed ${engineName}`);
      await dialog.getByRole('textbox', { name: 'Agent name', exact: true }).press('Enter');
      await page.waitForFunction(name => document.activeElement?.matches('dialog .wm-thread-actor[data-author-id]') && document.activeElement.textContent === name, `Dot renamed ${engineName}`);
      await previewAuthor.press('ContextMenu'); await assertMenu();
      // Programmatic close must dispose overlays and their document listeners.
      await dialog.evaluate(el => (el as HTMLDialogElement).close());
      await dialog.waitFor({ state: 'detached' }); assert.equal(await menu.count(), 0);
      await badge.click(); await dialog.locator('.wm-thread-card.is-active').waitFor();
      await dialog.locator('.wm-message-author').filter({ hasText: `Dot renamed ${engineName}` }).press('ContextMenu');
      await menu.getByRole('menuitem', { name: 'Rename agent…' }).click();
      await dialog.evaluate(el => el.remove());
      await dialog.waitFor({ state: 'detached' }); assert.equal(await page.locator('.wm-agent-rename').count(), 0);
      await signature.click({ button: 'right' });
      const goResponse = page.waitForResponse(response => response.url().endsWith('/api/turn'));
      await menu.getByRole('menuitem', { name: 'Go', exact: true }).click();
      const goSent = await goResponse;
      assert.equal(goSent.status(), 200);
      assert.equal(goSent.request().postDataJSON().agentId, 'paseo:' + engineName);
      // Losing Go leaves a historical author renameable.
      await page.locator('.wm-turn-caption').filter({hasText: `Dot renamed ${engineName}`}).click({ button: 'right' });
      await menu.getByRole('menuitem', { name: 'Remove agent', exact: true }).click();
      await page.locator('.wm-turn-agent[data-state="none"]').waitFor({ state: 'visible' });
      await signature.click({ button: 'right' });
      assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Rename agent…']);
      assert.equal(daemon.service.store.identities.resolve([`paseo:${engineName}`])[0]!.name, `Dot renamed ${engineName}`);
      assert.deepEqual(errors, []);
      console.log(`PASS ${engineName}: signatures/dots/Go, keyboard, rename, change-heading focus, modal viewer names/dots/rename/cleanup, historical agent and four themes`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
