import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, webkit, type Page } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRecentsLaunch } from '../src/server/lifecycle';
import { createWebBundleResponder } from '../src/web/bundle';
import { PaseoHostAdapter } from '../src/hosts/paseo';
import { builtInDesign, type CustomTheme } from '../src/shared/themes';

// Like check-settings-surfaces, isolate engines: Bun 1.3.9 can lose WebKit's
// process during GC after Chromium has closed in the same runtime.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine },
      stdout: 'inherit', stderr: 'inherit', timeout: 180_000, killSignal: 'SIGKILL',
    });
    assert.equal(await child.exited, 0, `${engine}: top-bar checks failed (180s deadline; signal ${child.signalCode ?? 'none'})`);
  }
  process.exit(0);
}
assert(['chromium', 'webkit'].includes(process.env.TETHER_CHECK_ENGINE), 'Unknown top-bar check engine');

// Real reader and disposable service: no native host, profile or live document changes.
const scratch = await mkdtemp(join(tmpdir(), 'tether-topbar-'));
const config = resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(),
  hostAdapter: new PaseoHostAdapter({ env: {}, enqueue: async () => {} }) });
const screenshots = process.env.TETHER_TOPBAR_SCREENSHOTS;
const custom: CustomTheme = { ...builtInDesign('tether')!, id: 'custom-topbar-plum', name: 'Top bar plum',
  colors: { ...builtInDesign('tether')!.colors, primary: '#713a82', annotation: '#a84667', selected: '#dec6eb', background: '#f7f1fa' } };
const near = (actual: number, expected: number, label: string) => assert(Math.abs(actual - expected) < 1, `${label}: ${actual} ≠ ${expected}`);
async function assertHostShortcuts(page: Page, context: string) {
  const before = await page.locator('.ProseMirror, .wm-source-editor .cm-content').allTextContents();
  for (const shortcut of ['Meta+e', 'Meta+b', 'Meta+Shift+b', 'Meta+[', 'Meta+]', ...Array.from({ length: 8 }, (_, i) => `Meta+Alt+${i + 1}`)]) {
    assert(await page.evaluate(() => (document.activeElement as HTMLElement)?.isContentEditable), `${context}: editor must have text focus`);
    const key = shortcut.split('+').at(-1)!;
    const code = /^[1-8]$/.test(key) ? `Digit${key}` : key === '[' ? 'BracketLeft' : key === ']' ? 'BracketRight' : `Key${key.toUpperCase()}`;
    await page.evaluate(() => {
      (window as any).hostKey = null;
      const receive = (event: KeyboardEvent) => {
        if (['Meta', 'Control', 'Alt', 'Shift'].includes(event.key)) return;
        window.removeEventListener('keydown', receive);
        (window as any).hostKey = { prevented: event.defaultPrevented, code: event.code };
        // Like Paseo, consume the forwarded shortcut before the browser's default action.
        event.preventDefault();
      };
      window.addEventListener('keydown', receive);
    });
    await page.keyboard.press(shortcut);
    assert.deepEqual(await page.evaluate(() => (window as any).hostKey), { prevented: false, code }, `${context}: ${shortcut} must reach the host unhandled`);
  }
  assert.deepEqual(await page.locator('.ProseMirror, .wm-source-editor .cm-content').allTextContents(), before, `${context}: host shortcuts must not edit content`);
}
async function assertLayout(page: Page) {
  const boxes = await page.evaluate(() => {
    const rect = (selector: string) => {
      const el = document.querySelector(selector)!;
      const r = el.getBoundingClientRect();
      assertVisible(el, selector);
      return { x: r.x, right: r.right, y: r.y, width: r.width, height: r.height };
    };
    function assertVisible(el: Element, selector: string) {
      if (!el.getBoundingClientRect().width) throw Error(`${selector} is hidden`);
    }
    return ['#source', '#theme', '#zoom', '.wm-overflow-trigger', '.top-bar-heading-button', '#comment'].map(rect);
  });
  for (let i = 1; i < boxes.length; i++) assert(boxes[i]!.x >= boxes[i - 1]!.right, 'Top-bar controls overlap or are reordered');
  assert(boxes[3]!.x - boxes[2]!.right > 20, 'No room between left and right groups');
  const root = await page.locator('#toolbar-controls').boundingBox();
  assert(root && boxes[5]!.right <= root.x + root.width, 'Threads outside integrated controls');
  assert(boxes[5]!.right <= page.viewportSize()!.width, 'Threads clipped at viewport edge');
  const badge = await page.locator('#pending-count').boundingBox();
  assert(!badge || badge.x + badge.width <= page.viewportSize()!.width + .5, 'Pending badge clipped at viewport edge');
  assert.equal(await page.locator('#toolbar-controls .top-bar-inner').count(), 1);
  assert.equal(await page.locator('#toolbar-controls #source').count(), 1);
}
async function assertMenuOnscreen(page: Page, selector: string) {
  const bounds = await page.locator(selector).boundingBox();
  assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize()!.width + 1, `${selector} clipped horizontally`);
}
async function assertExclusiveMenus(page: Page, phase: string) {
  const menus = [
    ['#theme', '#theme-menu'], ['#zoom', '#zoom-menu'],
    ['.wm-overflow-trigger', '.wm-tool-overflow-menu'],
    ['.top-bar-heading-button', '.top-bar-heading-dropdown'],
  ] as const;
  const visibleMenus = menus.map(([, menu]) => `${menu}:visible`).join(',');
  // Keyboard activation has no outside pointerdown: exclusivity must belong to the menus.
  for (const keyboard of [false, true]) {
    const open = async (trigger: string) => {
      if (keyboard) { await page.locator(trigger).focus(); await page.keyboard.press('Enter'); }
      else await page.locator(trigger).click();
    };
    for (const [firstTrigger, firstMenu] of menus) {
      for (const [nextTrigger, nextMenu] of menus) {
        if (firstTrigger === nextTrigger) continue;
        await page.keyboard.press('Escape');
        await open(firstTrigger);
        await page.locator(firstMenu).waitFor({ state: 'visible' });
        await open(nextTrigger);
        await page.locator(nextMenu).waitFor({ state: 'visible' });
        await page.locator(firstMenu).waitFor({ state: 'hidden' });
        assert.equal(await page.locator(visibleMenus).count(), 1, `${firstTrigger} → ${nextTrigger}: multiple menus open`);
        assert.equal(await page.locator(firstTrigger).getAttribute('aria-expanded'), 'false');
        assert.equal(await page.locator(nextTrigger).getAttribute('aria-expanded'), 'true');
        const focus = await page.locator(nextMenu).evaluate(menu => ({
          inside: menu.contains(document.activeElement), active: document.activeElement?.outerHTML.slice(0, 500),
        }));
        assert(focus.inside, `${phase} ${keyboard ? 'keyboard' : 'pointer'} ${firstTrigger} → ${nextTrigger}: focus left the new menu: ${JSON.stringify(focus)}`);
      }
    }
  }
  await page.keyboard.press('Escape');
}
async function assertThemeMenuUpdates(page: Page) {
  await page.locator('#theme').click();
  const choice = page.locator('#theme-menu [data-theme="tether-dark"]');
  await choice.focus();
  const original = await choice.elementHandle();
  const preferences = (mutation: object) => page.evaluate(async mutation => {
    const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
    if (!response.ok) throw Error('Preference update failed');
  }, mutation);
  await preferences({ uiScale: 1.05 });
  await page.waitForFunction(expected => document.documentElement.style.getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor(1.05)));
  assert(await original!.evaluate(item => item.isConnected && document.activeElement === item), 'Appearance update replaced or unfocused a theme action');
  const added = { ...custom, id: 'custom-focus-check', name: 'Focus check' };
  await preferences({ saveTheme: added });
  await page.locator(`#theme-menu [data-theme="${added.id}"]`).waitFor();
  assert(await choice.evaluate(item => document.activeElement === item), 'Adding a theme lost the focused action');
  await page.locator(`#theme-menu [data-edit-theme="${added.id}"]`).focus();
  await preferences({ saveTheme: { ...added, name: 'Renamed focus check' } });
  const renamed = page.locator('#theme-menu').getByRole('menuitem', { name: 'Edit Renamed focus check', exact: true });
  await renamed.waitFor();
  assert(await renamed.evaluate(item => document.activeElement === item), 'Renaming a theme lost its focused Edit action');
  await preferences({ deleteTheme: added.id });
  await renamed.waitFor({ state: 'detached' });
  assert(await page.locator('#theme-menu button').first().evaluate(item => document.activeElement === item), 'Removing a focused action did not retain menu focus');
  await preferences({ uiScale: 1 });
  await page.waitForFunction(expected => document.documentElement.style.getPropertyValue('--wm-ui-scale') === expected, String(interfaceScaleFactor()));
  assert(await page.locator('#theme-menu button').first().evaluate(item => document.activeElement === item), 'Appearance reset lost menu focus');
  await original!.dispose();
  await page.keyboard.press('Escape');
  await page.locator('#zoom').click();
  await preferences({ saveTheme: added });
  await page.locator(`#theme-menu [data-theme="${added.id}"]`).waitFor({ state: 'attached' });
  assert(await page.locator('#zoom-slider').evaluate(item => document.activeElement === item), 'Closed theme menu stole zoom focus');
  await preferences({ deleteTheme: added.id });
  await page.locator(`#theme-menu [data-theme="${added.id}"]`).waitFor({ state: 'detached' });
  assert(await page.locator('#zoom-slider').evaluate(item => document.activeElement === item), 'Theme deletion stole zoom focus');
  await page.keyboard.press('Escape');
}
async function assertUnifiedZoom(page: Page) {
  const menu = page.locator('#zoom-menu');
  await page.locator('#zoom').click();
  assert.deepEqual(await menu.getByRole('slider').evaluateAll(inputs => inputs.map(input => input.getAttribute('aria-label'))),
    ['Document zoom', 'Comment text', 'Interface scale']);
  const documentZoom = menu.getByRole('slider', { name: 'Document zoom', exact: true });
  const commentText = menu.getByRole('slider', { name: 'Comment text', exact: true });
  const interfaceScale = menu.getByRole('slider', { name: 'Interface scale', exact: true });
  const saveSlider = async (label: string, value: string) => {
    const saved = page.waitForResponse(response => response.url().endsWith('/api/preferences') && response.request().method() === 'PUT');
    await menu.getByRole('slider', { name: label, exact: true }).fill(value);
    assert((await saved).ok(), `${label} save failed`);
  };
  await documentZoom.fill('125');
  assert.equal(await page.locator('#zoom-label').textContent(), '125%');
  const bodySize = await page.locator('.ProseMirror').evaluate(el => getComputedStyle(el).fontSize);
  const controlWidth = (await page.locator('#source').boundingBox())!.width;
  await saveSlider('Comment text', '20');
  assert.equal(await commentText.evaluate(input => input.nextElementSibling!.textContent), '20px');
  assert.equal((await page.locator('#source').boundingBox())!.width, controlWidth, 'Comment text resized chrome');
  await saveSlider('Interface scale', '125');
  near((await page.locator('#source').boundingBox())!.width, controlWidth * 1.25, 'Interface scale resizes controls');
  assert.equal(await page.locator('.ProseMirror').evaluate(el => getComputedStyle(el).fontSize), bodySize, 'Appearance resized document text');
  assert.equal(await documentZoom.inputValue(), '125', 'Appearance changed document zoom');
  assert.equal(await commentText.inputValue(), '20', 'Interface scale changed comment text');
  await page.keyboard.press('Escape');
  await page.locator('#comment').click();
  const rail = page.locator('.wm-annotation-rail');
  await rail.locator('.wm-thread-card').first().click();
  assert.equal(await rail.locator('.tether-message-body').first().evaluate(el => getComputedStyle(el).fontSize), '20px');
  assert.equal(await page.getByRole('button', { name: 'Thread zoom', exact: true }).count(), 0);
  await page.locator('#comment').click();

  // The real Settings view reads the same preference and previews/saves back to this reader.
  const settings = await page.context().newPage();
  try {
    await settings.goto((await controlRecentsLaunch(config)).url);
    await settings.goto(new URL('settings', settings.url()).href);
    await settings.locator('#freshness').waitFor({ state: 'hidden' });
    assert.equal(await settings.locator('#ui-scale').inputValue(), '125', 'Settings did not read reader scale');
    await page.locator('#zoom').click();
    await interfaceScale.focus();
    await settings.locator('#ui-scale').fill('140');
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#zoom-menu input[aria-label="Interface scale"]')?.value === '140');
    assert.equal(await interfaceScale.evaluate(input => input.nextElementSibling!.textContent), '140%');
    await settings.locator('#settings-cancel').click();
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#zoom-menu input[aria-label="Interface scale"]')?.value === '125');
    await settings.locator('#ui-scale').fill('135');
    await settings.locator('#settings-save').click();
    await settings.waitForFunction(() => document.querySelector('#settings-feedback')?.textContent === 'Preferences saved.');
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('#zoom-menu input[aria-label="Interface scale"]')?.value === '135');
  } finally { await settings.close(); }
  await page.reload();
  await page.locator('.ProseMirror').waitFor();
  await page.locator('#zoom').click();
  assert.equal(await documentZoom.inputValue(), '125', 'Document zoom did not survive reload');
  assert.equal(await commentText.inputValue(), '20', 'Comment text did not survive reload');
  assert.equal(await interfaceScale.inputValue(), '135', 'Settings scale did not survive reload');
  await saveSlider('Interface scale', '100');
  await saveSlider('Comment text', '16');
  await page.keyboard.press('Escape');
}
async function assertPinnedZoom(page: Page) {
  const menu = page.locator('#zoom-menu');
  const slider = menu.getByRole('slider', { name: 'Interface scale', exact: true });
  const open = async () => {
    await page.locator('#zoom').click();
    await menu.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))); });
  };
  const save = async (action: () => Promise<unknown>) => {
    const response = page.waitForResponse(response => response.url().endsWith('/api/preferences') && response.request().method() === 'PUT');
    await action(); assert((await response).ok(), 'Pinned Zoom appearance save failed');
  };
  const snapshot = async () => ({ panel: (await menu.boundingBox())!, track: (await slider.boundingBox())! });
  const stable = async (before: Awaited<ReturnType<typeof snapshot>>, label: string) => {
    const after = await snapshot();
    for (const part of ['panel', 'track'] as const) for (const key of ['x', 'y', 'width', 'height'] as const)
      assert(Math.abs(after[part][key] - before[part][key]) < .1, `${label}: ${part}.${key} moved: ${JSON.stringify({ before, after })}`);
  };
  const preview = async () => {
    const factor = interfaceScaleFactor(Number(await slider.inputValue()) / 100);
    const width = (await page.locator('#source').boundingBox())!.width;
    assert(Math.abs(width - 32 * factor) < .05, `Reader preview did not follow the slider: ${width}, ${factor}`);
  };
  const released = async () => {
    assert(await menu.isHidden());
    assert.deepEqual(await menu.evaluate(node => ['--wm-ui-scale', 'position', 'left', 'top'].map(key => (node as HTMLElement).style.getPropertyValue(key))), ['', '', '', ''], 'Closed Zoom retained its pin');
    assert.equal(await menu.evaluate(node => getComputedStyle(node).getPropertyValue('--wm-ui-scale').trim()),
      await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale').trim()), 'Closed panel did not adopt the previewed scale');
  };
  await open();
  const initial = await snapshot(), anchor = (await page.locator('#zoom').boundingBox())!;
  await save(() => slider.press('Home'));
  await stable(initial, 'Keyboard Home'); await preview();
  // Native range thumbs travel between half-height insets; value quantization
  // permits at most half a step of error while the track stays under the pointer.
  const inset = initial.track.height / 2, travel = initial.track.width - 2 * inset;
  const y = initial.track.y + inset;
  await page.mouse.move(initial.track.x + inset, y); await page.mouse.down();
  for (let step = 1; step <= 10; step++) {
    const x = initial.track.x + inset + travel * step / 10;
    await page.mouse.move(x, y, { steps: 4 });
    await stable(initial, `Drag ${step}`); await preview();
    const value = Number(await slider.inputValue());
    const thumb = initial.track.x + inset + travel * (value - 80) / 100;
    assert(Math.abs(thumb - x) < 2, `Thumb left pointer at ${step}: ${JSON.stringify({ thumb, x, value })}`);
  }
  // Reach the end stop despite the engines' slightly different native thumb insets.
  await page.mouse.move(initial.track.x + initial.track.width, y);
  await stable(initial, 'Drag end stop'); await preview();
  await save(() => page.mouse.up());
  assert.equal(await slider.inputValue(), '180');
  const movedAnchor = (await page.locator('#zoom').boundingBox())!;
  assert(Math.abs(movedAnchor.x - anchor.x) > 1 || Math.abs(movedAnchor.y - anchor.y) > 1, 'Fixture did not move the Zoom anchor');
  await stable(initial, 'Saved drag');
  await page.keyboard.press('Escape'); await released();
  await open();
  const enlarged = await snapshot();
  assert(Math.abs(enlarged.panel.width - 240 * interfaceScaleFactor(1.8)) < .05, 'Reopened panel did not adopt the new size');
  assert(Math.abs(enlarged.panel.x - initial.panel.x) > 1 || Math.abs(enlarged.panel.y - initial.panel.y) > 1, 'Reopened panel did not follow its new anchor');
  await save(() => page.mouse.click(enlarged.track.x + enlarged.track.width * .3, enlarged.track.y + enlarged.track.height / 2));
  await stable(enlarged, 'Track click'); await preview();
  await save(() => slider.press('ArrowRight'));
  await stable(enlarged, 'Keyboard ArrowRight'); await preview();
  await menu.getByRole('slider', { name: 'Document zoom', exact: true }).fill('175');
  await stable(enlarged, 'Document zoom');
  await save(() => menu.getByRole('slider', { name: 'Comment text', exact: true }).fill('24'));
  await stable(enlarged, 'Comment text');
  await save(() => slider.fill('100'));
  await save(() => menu.getByRole('slider', { name: 'Comment text', exact: true }).fill('16'));
  await menu.getByRole('slider', { name: 'Document zoom', exact: true }).fill('100');
  await page.locator('#theme').click(); await released();
  assert(await page.locator('#theme-menu').evaluate(node => node.contains(document.activeElement)), 'Releasing Zoom stole the next menu focus');
  await page.keyboard.press('Escape');
  await open(); await page.mouse.click(20, 500); await released();
  await open(); await page.locator('#zoom').click(); await released();
}
async function markGeometry(page: Page) {
  return page.locator('#comment').evaluate(button => {
    const b = button.getBoundingClientRect(), mark = button.querySelector('.tether-mark')!.getBoundingClientRect();
    const style = getComputedStyle(button);
    return { x: mark.x - b.x, y: mark.y - b.y, width: mark.width, height: mark.height,
      dx: mark.x + mark.width / 2 - b.x - b.width / 2, dy: mark.y + mark.height / 2 - b.y - b.height / 2,
      border: style.borderWidth, shadow: style.boxShadow, decoration: style.textDecorationLine, background: style.backgroundColor };
  });
}
try {
  await daemon.ready;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [engineName, engine] of Object.entries({ chromium, webkit })) {
    if (process.env.TETHER_CHECK_ENGINE && process.env.TETHER_CHECK_ENGINE !== engineName) continue;
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 2 });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      const path = join(scratch, `${engineName}.md`);
      await writeFile(path, '# Top bar\n\nA paragraph for review.\n\nFormatting sample.\n\n- First item\n- Second item\n\n| Cell | Other |\n| --- | --- |\n| Value | Value |\n\n```js\nconst example = 1;\n```\n' + '\nScroll test paragraph.\n'.repeat(40) + '\nFind destination.\n');
      const grant = await daemon.service.open(path);
      await page.goto((await daemon.launchView(grant.documentId, { host: 'paseo', surface: 'panel' })).url);
      await page.locator('.ProseMirror').waitFor();
      await assertLayout(page);
      await assertExclusiveMenus(page, 'initial');
      await assertThemeMenuUpdates(page);
      const unbadged = await markGeometry(page);
      const body = await daemon.service.read(grant.documentId);
      await daemon.service.appendEvent({ type: "comment",  documentId: grant.documentId, actor: 'assistant', body: 'A pending review question.',
        anchor: { exact: 'A paragraph for review.', prefix: '', suffix: '', projectionStart: 8, projectionEnd: 31, bodyRevision: body.bodyRevision }, expectedBodyRevision: body.bodyRevision });
      await page.evaluate(() => dispatchEvent(new Event('online')));
      await page.locator('#pending-count').waitFor({ state: 'visible' });
      const badged = await markGeometry(page);
      for (const key of ['x', 'y', 'width', 'height'] as const) near(badged[key], unbadged[key], `Badge moved mark ${key}`);
      for (const theme of ['tether', 'tether-dark', 'paseo-claude', custom.id] as const) {
        const design = theme === custom.id ? custom : builtInDesign(theme)!;
        await page.evaluate(async mutation => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
          if (!response.ok) throw Error('Theme save failed');
        }, { theme, ...(theme === custom.id ? { saveTheme: custom } : {}) });
        await page.waitForFunction(colors => document.documentElement.style.getPropertyValue('--wm-color-background') === colors.background
          && document.documentElement.style.getPropertyValue('--wm-color-primary') === colors.primary, design.colors);
        const shot = async (state: string) => {
          if (screenshots && engineName === 'chromium') {
            await page.mouse.move(600, 500);
            await page.waitForTimeout(220);
            await page.screenshot({ path: join(screenshots, `${theme}-${state}.png`), animations: 'disabled', clip: { x: 0, y: 0, width: 1200, height: 520 } });
          }
        };
        await assertLayout(page);
        const closed = await markGeometry(page);
        near(closed.dx, 0, 'Mark centered horizontally'); near(closed.dy, 0, 'Mark centered vertically');
        assert.equal(closed.border, '0px'); assert.equal(closed.shadow, 'none'); assert.equal(closed.decoration, 'none');
        // The plain state supplements the live pending-badge state without changing ledger data.
        await page.locator('#pending-count').evaluate(el => (el as HTMLElement).hidden = true);
        await shot('threads-closed');
        await page.locator('#pending-count').evaluate(el => (el as HTMLElement).hidden = false);
        await shot('pending-badge');
        await page.locator('#comment').click();
        await page.locator('.wm-annotation-rail[data-open="true"]').waitFor();
        await page.waitForTimeout(250);
        const opened = await markGeometry(page);
        assert.equal(opened.background, await page.evaluate(color => { const e = document.createElement('span'); e.style.color = color; document.body.append(e); const rgb = getComputedStyle(e).color; e.remove(); return rgb; }, design.colors.selected));
        assert.equal(opened.shadow, 'none');
        near(opened.dx, 0, 'Open mark centered');
        await shot('threads-open');
        await page.locator('#comment').click();
        await page.waitForTimeout(250);
        await page.locator('#theme').click();
        await assertMenuOnscreen(page, '#theme-menu');
        await shot('theme-menu');
        await page.keyboard.press('Escape');
        await page.locator('#zoom').click();
        await assertMenuOnscreen(page, '#zoom-menu');
        await shot('zoom-menu');
        await page.keyboard.press('Escape');
        await page.locator('.wm-overflow-trigger').click();
        await assertMenuOnscreen(page, '.wm-tool-overflow-menu');
        for (const label of ['Bold', 'Italic', 'Strikethrough', 'Footnote', 'Inline code', 'Insert code block', 'Bulleted list', 'Numbered list', 'Task list', 'Link', 'Image', 'Table', 'Decrease quote level', 'Increase quote level', 'Horizontal rule']) {
          assert(await page.getByRole('button', { name: label, exact: true }).isVisible(), `Missing ${label}`);
        }
        await shot('formatting-menu');
        await page.keyboard.press('Escape');
      }
      // Narrow desktop panes and larger interface scale keep all dropdowns on screen.
      await page.setViewportSize({ width: 720, height: 800 });
      for (const scale of [interfaceScale.min, 1, interfaceScale.max]) {
        await page.evaluate(scale => document.documentElement.style.setProperty('--wm-ui-scale', String(scale)), interfaceScaleFactor(scale));
        await assertLayout(page);
        for (const [trigger, menu] of [['#theme', '#theme-menu'], ['#zoom', '#zoom-menu'], ['.wm-overflow-trigger', '.wm-tool-overflow-menu'], ['.top-bar-heading-button', '.top-bar-heading-dropdown']]) {
          await page.locator(trigger!).click(); await assertMenuOnscreen(page, menu!);
          await page.locator('#source').focus();
          await page.mouse.click(20, 500); // Outside pointer closes vendor and owned menus.
        }
      }
      await page.evaluate(scale => document.documentElement.style.setProperty('--wm-ui-scale', String(scale)), interfaceScaleFactor());
      await page.setViewportSize({ width: 1200, height: 800 });
      await assertUnifiedZoom(page);
      await assertPinnedZoom(page);
      await page.locator('#theme').click();
      await page.locator('#theme-menu [data-theme="tether-dark"]').click();
      await page.waitForFunction(() => document.documentElement.dataset.wmTheme === 'tether-dark');
      await page.locator('#theme').click();
      await page.locator('#theme-maker').click();
      await page.locator('.wm-theme-maker:not([hidden])').waitFor();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      // The same controls survive source->reader remounts, and saves reach the real file.
      await page.locator('#source').click();
      await page.locator('.wm-source-editor').waitFor();
      assert(await page.locator('#theme').isVisible()); assert(await page.locator('#zoom').isVisible());
      await page.locator('#zoom').click();
      assert.equal(await page.locator('#zoom-menu').getByRole('slider').count(), 3);
      await page.keyboard.press('Escape');
      assert(await page.locator('.top-bar-inner').isHidden()); assert(await page.locator('#comment').isDisabled());
      await page.locator('.wm-source-editor .cm-content').press('ControlOrMeta+End');
      await page.keyboard.insertText('\nSource roundtrip.\n');
      await page.locator('#source').click();
      await page.locator('.ProseMirror').waitFor({ state: 'visible' });
      await assertLayout(page);
      assert((await readFile(path, 'utf8')).includes('Source roundtrip.'));
      await assertExclusiveMenus(page, 'source remount');
      await page.locator('.ProseMirror p').filter({ hasText: 'Formatting sample.' }).click();
      await page.locator('.top-bar-heading-button').click();
      await page.locator('.top-bar-heading-option').filter({ hasText: /^H2$/ }).click();
      const heading = page.locator('.ProseMirror h2').filter({ hasText: 'Formatting sample.' });
      await heading.waitFor();
      await heading.click({ clickCount: 3 });
      await page.locator('.wm-overflow-trigger').click();
      await page.locator('#toolbar-controls').getByRole('button', { name: 'Bold', exact: true }).click();
      await heading.locator('strong').filter({ hasText: /^Formatting sample\.$/ }).waitFor();
      await page.keyboard.press('Escape');
      await page.keyboard.press('ControlOrMeta+f');
      await page.locator('.wm-find input').fill('Formatting');
      await page.waitForFunction(() => document.querySelector('.wm-find output')?.textContent?.includes('1 / 1'));
      await page.keyboard.press('Escape');
      for (const exit of ['Escape', 'button']) {
        await heading.click({ clickCount: 3 });
        await page.keyboard.press('ControlOrMeta+f');
        await page.locator('.wm-find input').fill('Find destination');
        await page.waitForTimeout(300);
        const positions = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('*')].filter(el => el.scrollTop > 0).map(el => ({ tag: el.tagName, className: el.className, top: el.scrollTop })));
        const before = await positions();
        assert(before.length > 0, 'Find must scroll away from the previous selection');
        if (exit === 'Escape') await page.keyboard.press('Escape');
        else await page.getByRole('button', { name: 'Close Find', exact: true }).click();
        await page.waitForTimeout(300);
        assert.deepEqual(await positions(), before, `${exit}: closing Find must preserve its exit scroll position`);
      }
      await heading.click();
      await assertHostShortcuts(page, 'prose caret');
      await heading.click({ clickCount: 3 });
      await assertHostShortcuts(page, 'prose selection');
      await page.locator('.ProseMirror li').filter({ hasText: 'Second item' }).click();
      await assertHostShortcuts(page, 'list');
      await page.locator('.ProseMirror td').first().click();
      await assertHostShortcuts(page, 'table');
      await page.locator('.ProseMirror .cm-content').click();
      await assertHostShortcuts(page, 'code block');
      await page.locator('#source').click();
      await page.locator('.wm-source-editor .cm-content').click();
      await assertHostShortcuts(page, 'source');
      assert.equal(errors.length, 0, errors.join('\n'));
      await context.close();
      console.log(`PASS ${engineName}: top-bar grouping, four themes, centered mark/badge, exclusive menu pairs and focus (pointer/keyboard, including remount), preference updates preserve menu focus, unified zoom and Settings synchronization/persistence, source saves/remount, heading editing, Paseo page find and host shortcut propagation in prose/lists/tables/code/source`);
    } finally { await browser.close(); }
  }
} finally { await daemon.stop(); await rm(scratch, { recursive: true, force: true }); }
