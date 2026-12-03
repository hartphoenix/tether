import "./no-system-browser";
import { checkDrawerConsistency } from '../tests/browser/drawer-consistency';
import { checkFolioLayout } from '../tests/browser/folio-layout';
import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';
import assert from 'node:assert/strict';
import { checkDrawerSettingsHostOpen } from './fixtures/folio-settings-open';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import { controlRecentsLaunch } from '../src/server/lifecycle';
import { runCli } from '../src/cli/main';
import { builtInDesign, type CustomTheme } from '../src/shared/themes';

const engineName = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9);
if (!engineName) {
  for (const name of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`], { stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await child.exited, 0, `${name} Folio drawer failed`);
  }
  process.exit(0);
}
const engine = engineName === 'webkit' ? webkit : chromium;
const directory = await mkdtemp('/tmp/tether-folio-drawer-');
const config = resolveConfig({ profile: 'test', configDir: join(directory, 'config'), runtimeDir: join(directory, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), startupGraceMs: 600_000, opener: async () => {} });
const browser = await engine.launch();
const screenshots = process.env.TETHER_FOLIO_SCREENSHOTS;
try {
  await daemon.ready;
  const paths = ['one', 'two'].map(name => join(directory, `${name}.md`));
  // An agent gets a Go button by adding a document while its Paseo host is connected.
  daemon.hostTurns.lease("local", "host", "fixture");
  for (const [index, path] of paths.entries()) {
    await writeFile(path, `# Document ${index + 1}\n\nA paragraph for review.\n`);
    const result = await runCli(['add', path, '--name', `Agent ${index + 1}`], { config, env: { PASEO_AGENT_ID: `agent-${index + 1}`, TETHER_PASEO_HOST_ID: 'host' } });
    assert.equal(result.exitCode, 0);
  }
  const extraAgent = await runCli(['add', paths[0]!], { config, env: { PASEO_AGENT_ID: 'agent-2', TETHER_PASEO_HOST_ID: 'host' } });
  assert.equal(extraAgent.exitCode, 0);
  const grants = await Promise.all(paths.map(path => daemon.service.open(path)));
  const target = { host: 'paseo', workspaceId: 'workspace-one', hostId: 'host' };
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
  context.setDefaultTimeout(12000);
  const page = await context.newPage();
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto((await daemon.launchView(grants[0]!.documentId, target)).url);
  await page.locator('.ProseMirror').waitFor();
  await page.evaluate(async () => {
    for (const text of ['design', 'review', 'docs', 'archive', 'workspace', 'long-project-name']) {
      for (const action of ['save', 'set-active']) {
        const response = await fetch('folio/api/filters', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, text, active: false }) });
        if (!response.ok) throw Error('Cannot seed saved filters');
      }
    }
  });
  await page.evaluate(async staleId => {
    const options = await (await fetch('api/folio-options')).json();
    localStorage.setItem(options.stateKey, JSON.stringify({ currentDocument: staleId }));
  }, grants[1]!.documentId);
  const editorBefore = await page.locator('.ProseMirror').boundingBox();
  await page.locator('#toggle-folio').click();
  const drawer = page.locator('#folio-drawer');
  await drawer.locator('.file').first().waitFor();
  assert.equal(await drawer.locator('.file').count(), 2);
  const checkMenuEscape = async (surface: typeof drawer) => {
    const trigger = surface.getByRole('button', { name: 'Folio menu', exact: true });
    await trigger.click();
    assert(await surface.locator('.menu.open button').first().evaluate(node => node === document.activeElement), 'Opening Folio menu focuses its first item');
    await surface.locator('.menu.open button').first().press('Escape');
    assert.equal(await surface.locator('.menu.open').count(), 0, 'Escape closes Folio menu');
    assert(await trigger.evaluate(node => node === document.activeElement), 'Escape restores Folio menu trigger focus');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
  };
  await checkMenuEscape(drawer);
  assert.equal(await page.locator('#toggle-folio').getAttribute('aria-expanded'), 'true', 'Menu Escape retains reader Folio');

  assert.equal(await drawer.locator('.is-current').getAttribute('data-document-id'), grants[0]!.documentId, 'Reader identity wins over stale workspace selection');
  const dots = drawer.locator(`[data-document-id="${grants[0]!.documentId}"] .wm-turn-agent:not([hidden]) .wm-turn-button`);
  assert.equal(await dots.count(), 2);
  assert.equal(await drawer.locator('.wm-turn-button[title]').count(), 0, 'Compact Go buttons have no native tooltip');
  await drawer.evaluate(async el => { await new Promise(requestAnimationFrame); await Promise.all(el.getAnimations().map(a => a.finished)); });
  await page.mouse.move(1100, 0);
  const beforeDot = (await dots.first().boundingBox())!;
  await dots.last().hover();
  const samples = await dots.first().evaluate(async node => {
    const frames = [];
    for (let i = 0; i < 15; i++) {
      const rect = node.getBoundingClientRect(), row = node.closest('.file-row')!.getBoundingClientRect();
      frames.push({ x: rect.x, center: rect.y + rect.height / 2, rowCenter: row.y + row.height / 2 });
      await new Promise(requestAnimationFrame);
    }
    return frames;
  });
  assert(samples.every(sample => Math.abs(sample.center - sample.rowCenter) < 1), 'Neighbor dots stay vertically centered throughout expansion');
  assert(samples.at(-1)!.x < beforeDot.x - 2, 'Neighbor dots slide horizontally to make room');
  await page.mouse.move(1100, 0);
  const resize = page.getByRole('separator', { name: 'Folio width', exact: true });
  const factorNow = () => page.evaluate(() => Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')));
  const waitForDrawer = async (expected: string, condition: Promise<unknown>) => {
    await condition.catch(async cause => {
      const state = await page.evaluate(async () => {
        const box = document.querySelector('#folio-drawer')?.getBoundingClientRect();
        const scale = getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale');
        const resizeWidth = document.querySelector('[aria-label="Folio width"]')?.getAttribute('aria-valuenow');
        const captions = [...document.querySelectorAll('#folio-drawer .wm-turn-caption')].map(node => node.textContent);
        const prefs = await fetch('api/preferences', { signal: AbortSignal.timeout(1000) })
          .then(response => response.json())
          .then(({ folioWidth, uiScale }) => ({ folioWidth, uiScale }))
          .catch(error => ({ error: String(error) }));
        return { viewportWidth: innerWidth, drawerWidth: box?.width, scale, resizeWidth, captions, prefs };
      }).catch(error => ({ error: String(error) }));
      throw new Error(`Folio drawer wait for ${expected}. State ${JSON.stringify(state)}`, { cause });
    });
  };
  const savedWidth = (width: number) => waitForDrawer(`saved width ${width}`,
    page.waitForFunction(async width => (await (await fetch('api/preferences')).json()).folioWidth === width, width));
  await drawer.evaluate(async el => { await new Promise(requestAnimationFrame); await Promise.all(el.getAnimations().map(a => a.finished)); });
  await resize.focus(); await page.keyboard.press('ArrowRight');
  await savedWidth(376);
  const factor = await factorNow();
  const edge = (await resize.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 100); await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 64 * factor, edge.y + 100);
  assert(Math.abs((await drawer.boundingBox())!.width - 440 * factor) < 1, `Folio tracks the pointer immediately in scaled pixels: ${JSON.stringify({ factor, edge, bounds: await drawer.boundingBox(), value: await resize.getAttribute('aria-valuenow') })}`);
  await page.mouse.up(); await savedWidth(440);
  await page.reload(); await page.locator('.ProseMirror').waitFor(); await page.locator('#toggle-folio').click();
  await resize.waitFor();
  await drawer.evaluate(async el => { await new Promise(requestAnimationFrame); await Promise.all(el.getAnimations().map(a => a.finished)); });
  assert.equal(await resize.getAttribute('aria-valuenow'), '440', 'Folio width survives reader reload');
  assert(Math.abs((await drawer.boundingBox())!.width - 440 * await factorNow()) < 1);
  // Cancel a captured drag without saving the preview width.
  const restoredEdge = (await resize.boundingBox())!;
  await page.mouse.move(restoredEdge.x + 3, restoredEdge.y + 100); await page.mouse.down();
  await page.mouse.move(restoredEdge.x - 50, restoredEdge.y + 100);
  await resize.dispatchEvent('pointercancel'); await page.mouse.up();
  assert.equal(await resize.getAttribute('aria-valuenow'), '440');
  const dragTo = async (x: number) => {
    const edge = (await resize.boundingBox())!;
    await page.mouse.move(edge.x + edge.width / 2, edge.y + 100); await page.mouse.down();
    await page.mouse.move(x, edge.y + 100); await page.mouse.up();
  };
  await dragTo(2000); await savedWidth(640);
  assert.equal(await resize.getAttribute('aria-valuenow'), '640', 'Folio maximum');
  await dragTo(-100); await savedWidth(280);
  assert.equal(await resize.getAttribute('aria-valuenow'), '280', 'Folio minimum');
  await resize.dblclick(); await savedWidth(360);
  await checkFolioLayout(page, drawer);
  assert.equal(await page.locator('#toggle-folio .lucide-book-open').count(), 1);
  const originalScale = await page.evaluate(() => document.documentElement.style.getPropertyValue('--wm-ui-scale'));
  const setInterfaceScale = async (uiScale: number) => {
    // Persist the requested scale so live preference updates cannot restore the old one mid-measurement.
    await page.evaluate(async uiScale => {
      const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ uiScale }) });
      if (!response.ok) throw Error('Cannot set interface scale');
      dispatchEvent(new Event('online'));
    }, uiScale);
    await waitForDrawer(`interface scale ${uiScale}`,
      page.waitForFunction(factor => Math.abs(Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) - factor) < 0.000001, interfaceScaleFactor(uiScale)));
  };
  for (const scale of [interfaceScale.min, 1, interfaceScale.max, 1 / interfaceScale.base]) {
    const factor = interfaceScaleFactor(scale);
    await setInterfaceScale(scale);
    await waitForDrawer(`scaled width ${360 * factor}`,
      page.waitForFunction(factor => Math.abs(document.querySelector('#folio-drawer')!.getBoundingClientRect().width - 360 * factor) < 1, factor));
    assert.equal(await resize.getAttribute('aria-valuemin'), '280');
    assert.equal(await resize.getAttribute('aria-valuemax'), '640');
    await drawer.locator('.organization > summary').click();
    // Measure usable widths after the opening scale animation, not an intermediate frame.
    await drawer.locator('.organization-panel').evaluate(async node => {
      await new Promise(requestAnimationFrame);
      await Promise.all(node.getAnimations().map(animation => animation.finished));
    });
    const { bounds, panel, select, computedScale, panelScale, animations } = await drawer.evaluate(root => {
      const menu = root.querySelector<HTMLElement>('.organization-panel')!;
      return { bounds: root.getBoundingClientRect().toJSON(), panel: menu.getBoundingClientRect().toJSON(),
        select: menu.querySelector('select')!.getBoundingClientRect().toJSON(),
        computedScale: getComputedStyle(root).getPropertyValue('--wm-ui-scale'), panelScale: getComputedStyle(menu).scale,
        animations: menu.getAnimations().map(animation => ({ state: animation.playState, time: animation.currentTime })) };
    });
    const diagnostic = JSON.stringify({ factor, bounds, panel, select, computedScale, panelScale, animations });
    assert(Math.abs(Number(computedScale) - factor) < 0.000001, `Reader retains the requested scale: ${diagnostic}`);
    assert(bounds && panel && select && panel.width >= 240 * factor && select.width >= 200 * factor, `View options retain usable control widths: ${diagnostic}`);
    assert(panel.x >= bounds.x && panel.x + panel.width <= bounds.x + bounds.width + 1, `View options fit the drawer: ${diagnostic}`);
    await drawer.getByRole('combobox', { name: 'Sort', exact: true }).selectOption('name');
    await drawer.getByRole('combobox', { name: 'Group', exact: true }).selectOption('directory');
    await drawer.getByRole('button', { name: 'Open threads', exact: true }).click();
    assert.equal(await drawer.locator('.file').count(), 0);
    await drawer.getByRole('button', { name: 'Open threads', exact: true }).click();
    assert.equal(await drawer.locator('.file').count(), 2);
    await drawer.getByRole('combobox', { name: 'Sort', exact: true }).selectOption('opened');
    await drawer.getByRole('combobox', { name: 'Group', exact: true }).selectOption('none');
    await drawer.locator('.organization > summary').click();
    if (scale === interfaceScale.max) {
      await dragTo(2000); await savedWidth(640);
      await page.setViewportSize({ width: 800, height: 800 });
      await waitForDrawer('width clamped to 721 px',
        page.waitForFunction(() => document.querySelector('#folio-drawer')!.getBoundingClientRect().width <= 721));
      assert(Math.abs((await drawer.boundingBox())!.width - 720) < 1, 'Folio clamps to available desktop viewport');
      await savedWidth(640);
      await page.setViewportSize({ width: 1200, height: 800 });
      await waitForDrawer(`restored width ${640 * factor}`,
        page.waitForFunction(factor => Math.abs(document.querySelector('#folio-drawer')!.getBoundingClientRect().width - 640 * factor) < 1, factor));
      await resize.dblclick(); await savedWidth(360);
    }
  }
  await setInterfaceScale(Number(originalScale) / interfaceScale.base);
  assert.deepEqual(await page.locator('.ProseMirror').boundingBox(), editorBefore, 'Folio overlays without moving the canvas');
  assert.equal(await drawer.locator('.wm-turn-button').count(), 5, 'Three registrations and one hidden empty slot per row');
  const row = drawer.locator(`[data-document-id="${grants[1]!.documentId}"]`);
  const go = row.locator('.wm-turn-agent:not([hidden]) .wm-turn-button');
  await go.hover();
  await page.locator('.tether-pill--cursor:visible').filter({ hasText: 'Agent 2' }).waitFor();
  await go.click({ button: 'right' });
  const menu = page.locator('.wm-agent-menu');
  await menu.waitFor();
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), ['Godouble-click', 'Add another agent', 'Rename agent…', 'Remove agent', 'Copy role takeover prompt'], 'Folio retains the approved document-management menu');
  const rename = page.waitForRequest(request => request.url().endsWith('/folio/api/identities/rename'));
  await menu.getByRole('menuitem', { name: 'Rename agent…' }).click();
  await page.getByRole('textbox', { name: 'Agent name', exact: true }).fill('Second agent');
  await page.getByRole('textbox', { name: 'Agent name', exact: true }).press('Enter');
  await page.locator('.wm-agent-rename').waitFor({ state: 'detached' });
  assert.equal((await rename).postDataJSON().documentId, grants[1]!.documentId);
  await go.filter({ has: page.locator('svg') }).waitFor();
  assert.equal(daemon.service.store.identities.resolve(['paseo:agent-2'])[0]!.name, 'Second agent');
  await waitForDrawer('two captions named Second agent',
    page.waitForFunction(() => [...document.querySelectorAll('#folio-drawer .wm-turn-caption')].filter(node => node.textContent === 'Second agent').length === 2));

  // The shared role also lives on the first document; a menu Go must use that row.
  await dots.last().click();
  const menuSend = page.waitForResponse(response => response.url().endsWith('/folio/api/turn'));
  await menu.getByRole('menuitem', { name: 'Go', exact: true }).click();
  const menuSent = await menuSend;
  assert.equal(menuSent.status(), 200);
  assert.equal(menuSent.request().postDataJSON().documentId, grants[0]!.documentId);
  await go.press('Shift+F10'); await menu.waitFor(); await page.keyboard.press('Escape');
  let presses = 0;
  page.on('request', request => { if (request.url().endsWith('/folio/api/turn')) presses++; });
  await go.click();
  await menu.waitFor();
  assert.equal(presses, 0, 'Single click opens the menu without Go');
  assert.equal(await menu.locator('.tether-menu-hint').textContent(), 'double-click');
  const send = page.waitForResponse(response => response.url().endsWith('/folio/api/turn'));
  await go.dblclick();
  const sent = await send; assert.equal(presses, 1); assert.equal(await menu.count(), 0); assert.equal(sent.status(), 200); assert.equal(sent.request().postDataJSON().documentId, grants[1]!.documentId);
  // Host placement is covered by check-folio-module; a successful handoff must not select its destination here.
  await page.route('**/folio/api/open', route => route.fulfill({ json: { opened: true } }));
  const opened = page.waitForResponse(response => response.url().endsWith('/folio/api/open'));
  await row.locator('.file').click();
  assert.equal((await opened).status(), 200);
  await page.unroute('**/folio/api/open');
  assert.equal(await drawer.locator('.is-current').getAttribute('data-document-id'), grants[0]!.documentId, 'Opening another host pane does not change this reader');
  console.log(`PASS ${engineName}: row agent actions`);
  // Shared workspace state survives moving to another document and differs in another workspace.
  await drawer.locator('[data-folio-id="filter"]').fill('Document 2');
  const second = await context.newPage();
  await second.goto((await daemon.launchView(grants[1]!.documentId, target)).url); await second.locator('.ProseMirror').waitFor(); await second.locator('#toggle-folio').click();
  await second.locator('#folio-drawer .file').waitFor();
  assert.equal(await second.locator('[data-folio-id="filter"]').inputValue(), 'Document 2');
  assert.equal(await second.locator('#folio-drawer .is-current').getAttribute('data-document-id'), grants[1]!.documentId, 'Each reader marks its own document');
  await second.locator('[data-folio-id="filter"]').fill('Document');
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-folio-id="filter"]')?.value === 'Document');
  await second.close();
  const other = await context.newPage(); await other.goto((await daemon.launchView(grants[1]!.documentId, { ...target, workspaceId: 'other' })).url); await other.locator('.ProseMirror').waitFor(); await other.locator('#toggle-folio').click();
  await other.locator('#folio-drawer .file').first().waitFor(); assert.equal(await other.locator('[data-folio-id="filter"]').inputValue(), ''); await other.close();
  await page.bringToFront();
  await drawer.locator('[data-folio-id="filter-clear"]').click();
  await drawer.locator('[data-folio-id="more"]').click(); await drawer.locator('[data-folio-id="select"]').click();
  await row.locator('.file-check').check();
  await page.reload(); await page.locator('.ProseMirror').waitFor(); await page.locator('#toggle-folio').click(); await row.locator('.file-check').waitFor(); assert(await row.locator('.file-check').isChecked());
  await drawer.locator('[data-folio-id="finish-selection"]').click();
  // Drawer and standalone share archive state and the archive glyph never becomes restore.
  await drawer.getByRole('button', { name: 'Archive', exact: true }).click();
  assert.equal(await drawer.locator('[data-view="archive"] .lucide-archive').count(), 1);
  const standalone = await context.newPage(); await standalone.goto((await controlRecentsLaunch(config, target)).url);
  await standalone.locator('[data-view="archive"][aria-pressed="true"]').waitFor();
  assert.equal(await standalone.locator('.is-current').count(), 0);
  assert.equal(await standalone.getByRole('separator', { name: 'Folio width' }).count(), 0, 'Standalone Folio has no drawer resizer');
  await standalone.getByRole('button', { name: 'Active', exact: true }).click();
  await drawer.locator('[data-view="active"][aria-pressed="true"]').waitFor();
  const standaloneGo = standalone.locator('.wm-turn-agent[data-state="ready"]:not([hidden]) .wm-turn-button').first();
  let standaloneSends = 0;
  await checkMenuEscape(standalone.locator('.tether-folio'));
  await checkDrawerConsistency(page, engineName!, process.env.TETHER_DRAWER_SCREENSHOTS, standalone);
  standalone.on('request', request => { if (request.url().endsWith('/api/turn')) standaloneSends++; });
  await standaloneGo.click();
  await standalone.locator('.wm-agent-menu').waitFor();
  assert.equal(standaloneSends, 0);
  const standaloneSend = standalone.waitForResponse(response => response.url().endsWith('/api/turn'));
  await standaloneGo.dblclick();
  assert.equal((await standaloneSend).status(), 200);
  assert.equal(standaloneSends, 1);
  assert.equal(await standalone.locator('.wm-agent-menu').count(), 0);

  await writeFile(paths[1]!, '# Document 2\n\nAn agent changed this paragraph.\n');
  const changed = await daemon.service.read(grants[1]!.documentId);
  await daemon.service.appendEvent({ type: "note",  documentId: grants[1]!.documentId, actor: 'paseo:agent-2', body: 'Please review this change.', anchor: { exact: 'An agent changed this paragraph.', prefix: '', suffix: '', projectionStart: 11, projectionEnd: 43, bodyRevision: changed.bodyRevision }, expectedBodyRevision: changed.bodyRevision, operationId: 'folio-screenshot-note' });
  await runCli(["add", paths[1]!], { config, env: {} });
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await row.locator('.attention').waitFor();
  assert(await row.locator('.folio-threads').evaluate(node => node === node.parentElement!.lastElementChild), 'Threads badge follows agents at the row edge');
  const custom: CustomTheme = { ...builtInDesign('tether')!, id: 'custom-folio', name: 'Folio plum', colors: { ...builtInDesign('tether')!.colors, background: '#f7f1fa', primary: '#713a82', annotation: '#a84667', selected: '#dec6eb' } };
  if (screenshots && engineName === 'chromium') {
    await mkdir(screenshots, { recursive: true });
    const sidebarPage = await context.newPage();
    const sidebarUrl = new URL('/sidebar-fixture', standalone.url()).href;
    await sidebarPage.route(sidebarUrl, route => route.fulfill({ contentType: 'text/html', body: `<iframe src="${standalone.url()}" style="width:360px;height:760px;border:0"></iframe>` }));
    await sidebarPage.goto(sidebarUrl);
    const sidebar = sidebarPage.frameLocator('iframe');
    await sidebar.locator('.file').first().waitFor();
    for (const theme of ['tether', 'tether-dark', 'paseo-claude', custom.id] as const) {
      await page.evaluate(async value => { const result = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }); if (!result.ok) throw Error('Theme save failed'); }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
      const colors = theme === custom.id ? custom.colors : builtInDesign(theme)!.colors;
      await page.waitForFunction(background => document.documentElement.style.getPropertyValue('--wm-color-background') === background, colors.background);
      await page.screenshot({ path: join(screenshots, `${theme}-drawer.png`) });
      await dots.last().hover();
      await dots.last().evaluate(async el => { await new Promise(requestAnimationFrame); await Promise.all(el.getAnimations().map(a => a.finished)); });
      await page.screenshot({ path: join(screenshots, `${theme}-agents-hover.png`) });
      await dots.last().click();
      await page.locator('.wm-agent-menu').waitFor();
      await page.screenshot({ path: join(screenshots, `${theme}-agent-menu.png`) });
      await page.keyboard.press('Escape');

      await page.mouse.move(1100, 0);
      await dragTo(440 * await factorNow());
      await resize.focus();
      await page.screenshot({ path: join(screenshots, `${theme}-resized.png`) });
      await resize.dblclick(); await savedWidth(360);
      await drawer.locator('.organization > summary').click();
      await page.screenshot({ path: join(screenshots, `${theme}-options.png`) });
      await drawer.locator('.organization > summary').click();
      await drawer.locator('[data-folio-id="more"]').click();
      await drawer.locator('[data-folio-id="app-menu"]').evaluate(async node => {
        await new Promise(requestAnimationFrame);
        await Promise.all(node.getAnimations().map(animation => animation.finished));
      });
      await page.screenshot({ path: join(screenshots, `${theme}-menu.png`) });
      await drawer.locator('[data-folio-id="select"]').click();
      await drawer.locator('[data-folio-id="batch-bar"]').evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
      await page.screenshot({ path: join(screenshots, `${theme}-batch.png`) });
      await drawer.locator('[data-folio-id="finish-selection"]').click();
      await standalone.evaluate(() => dispatchEvent(new Event("online")));
      await standalone.waitForFunction(background => document.documentElement.style.getPropertyValue('--wm-color-background') === background, colors.background);
      await standalone.screenshot({ path: join(screenshots, `${theme}-standalone.png`) });
      await sidebar.locator('html').evaluate(() => dispatchEvent(new Event('online')));
      await sidebarPage.frames().find(frame => frame.parentFrame())!.waitForFunction(background => document.documentElement.style.getPropertyValue('--wm-color-background') === background, colors.background);
      const sidebarAgent = sidebar.locator('.wm-turn-agent:not([hidden]) .wm-turn-button').first();
      await sidebarAgent.locator('..').locator('.wm-turn-caption').evaluate(node => { node.textContent = 'Long sidebar path or agent caption '.repeat(20); });
      await sidebarAgent.hover();
      await sidebar.locator('.tether-pill--cursor:visible').evaluate(async node => {
        await new Promise(requestAnimationFrame);
        const rect = node.getBoundingClientRect();
        if (rect.left < 7 || rect.right > innerWidth - 7) throw Error('Sidebar pill escaped its frame');
      });
      await sidebarPage.screenshot({ path: join(screenshots, `${theme}-sidebar-hover.png`) });
    }
    await sidebarPage.close();
  }
  await standalone.close();
  await drawer.locator('[data-folio-id="more"]').click();
  const browserSettings = page.waitForEvent('popup');
  await drawer.locator('[data-app-action="settings"]').click();
  const settingsPage = await browserSettings;
  await settingsPage.getByRole('heading', { name: 'Settings', exact: true }).waitFor();
  await settingsPage.close();
  const panelPage = await context.newPage();
  const panelLaunch = new URL((await daemon.launchView(grants[0]!.documentId, target)).url);
  panelLaunch.searchParams.set('surface', 'panel');
  await panelPage.goto(panelLaunch.href);
  await panelPage.locator('.ProseMirror').waitFor();
  await panelPage.locator('#toggle-folio').click();
  await checkDrawerSettingsHostOpen(panelPage);
  await panelPage.close();
  const reopened = await context.newPage();
  const seen = reopened.waitForResponse(response => response.url().endsWith('/api/seen') && response.ok());
  await reopened.goto((await daemon.launchView((await daemon.service.open(paths[1]!)).documentId, target)).url);
  await reopened.locator('.ProseMirror').waitFor();
  await reopened.locator('.ProseMirror').click();
  await seen;
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await row.evaluate(node => node.classList.contains('is-unread')).then(async unread => {
    if (unread) await page.waitForFunction(id => !document.querySelector(`[data-document-id="${id}"]`)?.classList.contains('is-unread'), grants[1]!.documentId);
  });
  await reopened.close();
  // A local Codex without a listener stays unavailable, but its full reason is readable on the dot.
  const reason = 'The agent is not listening; run tether wait';
  const added = await fetch(`${daemon.origin}/control/add`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ doc: `id:${grants[1]!.documentId}`, agent: 'codex:reason-fixture', hostId: 'tether:terminal' }) });
  assert.equal(added.status, 200);
  await page.evaluate(() => dispatchEvent(new Event('online')));
  const unavailableDot = drawer.locator('.wm-turn-agent[data-state="unavailable"] .wm-turn-button').last();
  await unavailableDot.waitFor();
  assert.equal(await unavailableDot.getAttribute('title'), null);
  await unavailableDot.hover();
  const hint = page.locator('.wm-turn-hint:visible').filter({ hasText: reason });
  await hint.waitFor();
  await hint.evaluate(node => {
    const box = node.getBoundingClientRect();
    if (node.scrollWidth > node.clientWidth || box.left < 0 || box.right > innerWidth) throw Error('Unavailable reason is clipped');
  });
  await unavailableDot.click();
  await page.locator('.wm-agent-menu .tether-menu-heading').filter({ hasText: reason }).waitFor();
  // A press is never refused, even for an unavailable agent: the host delivers it when it can.
  assert.equal(await page.getByRole('menuitem', { name: 'Go', exact: true }).isDisabled(), false);
  await page.keyboard.press('Escape');
  await drawer.getByRole('button', { name: 'Hide Folio' }).click();
  assert.equal(await page.locator('#toggle-folio').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(errors, []);
  console.log(`PASS ${engineName}: drawer overlay, row agents/Go/rename/keyboard, workspace state, selection restoration, standalone parity and themes`);
} finally { await browser.close(); await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
