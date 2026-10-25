import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, webkit, type Page, type Locator } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { controlRecentsLaunch } from '../src/server/lifecycle';
import { createWebBundleResponder } from '../src/web/bundle';
import { runCli } from '../src/cli/main';
import { builtInDesign, type CustomTheme } from '../src/shared/themes';

// Labels are normalized by operation, never by the icon they happen to carry.
// Singular/bulk actions and a control's on/off labels are the same operation.
function operation(label: string): string {
  label = label.replace(/ · \d+%$/, '');
  if (label.startsWith('Theme · ')) return 'Theme';
  if (/^(Mark seen|Mark all as seen)$/.test(label)) return 'Mark seen';
  if (/^Revert (this change|all)$/.test(label)) return 'Revert';
  if (/^(Select documents|Finish selecting documents)$/.test(label)) return 'Select documents';
  if (/^(Show|Hide) filters$/.test(label)) return 'Filter';
  if (/^(Zoom|Thread zoom|Zoom in)$/.test(label)) return 'Zoom';
  if (/^(Clear filter|Delete filter .+|Finish selecting|Close)$/.test(label)) return 'Dismiss';
  if (/^Export (selected )?with annotations$/.test(label)) return 'Export with annotations';
  if (/^Restore (to active|selected documents)$/.test(label)) return 'Restore to active';
  if (/^Archive selected documents$/.test(label)) return 'Archive';
  if (/^Pin( selected documents)?$/.test(label)) return 'Pin';
  if (/^Unpin( selected documents)?$/.test(label)) return 'Unpin';
  if (/^Edit (?!Markdown source).+/.test(label)) return 'Edit';
  return label;
}

// Phase 6 must revisit this bounded exception list: Phase 3 replaces Show resolved
// with filters; the spec deliberately retains archive for both navigation and moving.
// The host Folio mark (outside this Lucide scanner) is deferred to Phase 5.
// Mocked empty/registered Go-slot glyphs express states of the same Go control.
const deferred = new Map([
  ['square-check', new Set(['Select documents', 'Show resolved'])],
  ['archive', new Set(['Archive', 'Show archive'])],
]);
function assertUnique(assignments: Map<string, Set<string>>) {
  for (const [icon, labels] of assignments) {
    if (labels.size < 2) continue;
    const allowed = deferred.get(icon);
    assert(allowed && [...labels].every(label => allowed.has(label)),
      `${icon} carries different operations: ${[...labels].join(', ')}`);
  }
}
// Prove the guard rejects the original collisions, even across separate pages.
for (const [icon, labels] of [
  ['arrow-down-up', ['View options', 'Show earlier wording']],
  ['square-check', ['Select documents', 'Mark seen']],
  ['rotate-cw', ['Restart service', 'Revert']],
  ['circle-chevrons-left', ['Show earlier wording', 'Show current wording']],
  ['message-square', ['Comment', 'Redraw selection']],
] as const) assert.throws(() => assertUnique(new Map([[icon, new Set(labels)]])));

async function collect(page: Page, assignments: Map<string, Set<string>>) {
  // Include hidden menus: their icons still carry an operation when opened.
  const controls = await page.locator('svg.lucide, svg.phosphor, svg[data-tether-icon]').evaluateAll(icons => icons.flatMap(svg => {
    const control = svg.closest('button, summary, [role="menuitem"]');
    if (!control || svg.closest('.pin, .wm-agent-icon, .wm-turn-stack, .wm-phone-controls')) return [];
    const icon = svg.getAttribute('data-tether-icon') ?? [...svg.classList].find(name => /^(lucide|phosphor)-/.test(name))?.replace(/^(lucide|phosphor)-/, '');
    let label = control.getAttribute('aria-label') || control.textContent?.trim() || control.getAttribute('title');
    if (control.matches('[data-view="archive"]')) label = 'Show archive';
    if (control.id === 'select' && label === 'Finish selecting') label = 'Finish selecting documents';
    return icon && label ? [{ icon, label }] : [];
  }));
  for (const { icon, label } of controls) {
    const labels = assignments.get(icon) ?? new Set<string>();
    labels.add(operation(label)); assignments.set(icon, labels);
  }
  assertUnique(assignments);
}
async function expectIcon(control: Locator, icon: string) {
  assert.equal(await control.locator(`svg.lucide-${icon}`).count(), 1, `${await control.textContent()}: expected ${icon}`);
}

async function expectMenuStroke(control: Locator) {
  const icon = await control.locator('svg').evaluate(element => {
    const svg = element as SVGSVGElement, bounds = svg.getBoundingClientRect();
    const strokes = [...svg.querySelectorAll('path, line, polyline, circle')]
      .filter(shape => getComputedStyle(shape).stroke !== 'none')
      .map(shape => parseFloat(getComputedStyle(shape).strokeWidth) * bounds.width / svg.viewBox.baseVal.width);
    return { width: bounds.width, height: bounds.height, strokes };
  });
  assert.equal(icon.width, 16); assert.equal(icon.height, 16);
  assert(icon.strokes.length > 0);
  for (const stroke of icon.strokes) assert(Math.abs(stroke - 16 * 2 / 24) < .001, `Menu stroke weight: ${stroke}px`);
}

const scratch = await mkdtemp(join(tmpdir(), 'tether-icons-'));
const config = resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), opener: async () => {} });
const screenshots = process.env.TETHER_ICON_SCREENSHOTS;
const customTheme: CustomTheme = {
  ...builtInDesign('tether')!, id: 'custom-icon-review', name: 'Icon review plum',
  colors: { ...builtInDesign('tether')!.colors, primary: '#713a82', annotation: '#a84667', selected: '#dec6eb', background: '#f7f1fa' },
};
try {
  await daemon.ready;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    if (process.env.TETHER_CHECK_ENGINE && process.env.TETHER_CHECK_ENGINE !== name) continue;
    const browser = await engine.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const reader = await context.newPage(), folio = await context.newPage();
      reader.setDefaultTimeout(15000); folio.setDefaultTimeout(15000);
      const assignments = new Map<string, Set<string>>();
      const path = join(scratch, `${name}.md`);
      await writeFile(path, '# Icon assignments\n\nFirst original paragraph.\n\nUnchanged separator.\n\nSecond original paragraph.\n');
      await reader.goto(daemon.mintTicket(await daemon.service.open(path)).url);
      await reader.locator('.ProseMirror').waitFor();
      await folio.goto((await controlRecentsLaunch(config)).url);
      await folio.locator('#freshness').waitFor({ state: 'hidden' });
      await expectIcon(reader.locator('#theme'), 'palette');
      assert.equal(await reader.getByRole('button', { name: 'Block style', exact: true }).locator('[data-tether-icon="block-style"]').count(), 1);
      await expectIcon(folio.getByLabel('View options', { exact: true }), 'arrow-down-wide-narrow');
      await expectIcon(folio.locator('#select'), 'square-check');
      await expectIcon(folio.locator('[data-app-action="restart"]'), 'rotate-cw');
      await reader.locator('#comment').click();
      await collect(reader, assignments);
      await reader.locator('#comment').click();
      await collect(folio, assignments);
      await writeFile(path, '# Icon assignments\n\nFirst incoming paragraph.\n\nUnchanged separator.\n\nSecond incoming paragraph.\n');
      await reader.evaluate(() => dispatchEvent(new Event('online')));
      await reader.locator('#save-review').waitFor({ state: 'visible' });
      await expectIcon(reader.locator('#save-review'), 'check-check');
      await expectIcon(reader.locator('#revert-review'), 'undo-2');
      for (const id of ['save-review', 'revert-review']) {
        const paint = await reader.locator(`#${id} svg`).evaluate(svg => ({ fill: getComputedStyle(svg).fill, stroke: getComputedStyle(svg).stroke }));
        assert.equal(paint.fill, 'none', `${id} must render as an outline`);
        assert.notEqual(paint.stroke, 'none', `${id} stroke is hidden`);
      }
      const openChangeMenu = async (earlier = false) => {
        // Space secondary clicks apart so the double-secondary-tap gesture does not toggle the hunk.
        await reader.waitForTimeout(550);
        const change = reader.locator(earlier ? '.tether-review-before' : '.tether-review-inserted').first();
        await change.click({ button: 'right' });
      };
      for (const theme of ['tether', 'tether-dark', 'paseo-claude', customTheme.id] as const) {
        const design = theme === customTheme.id ? customTheme : builtInDesign(theme)!;
        await reader.evaluate(async mutation => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mutation) });
          if (!response.ok) throw Error('Could not change theme');
        }, { theme, ...(theme === customTheme.id ? { saveTheme: customTheme } : {}) });
        await reader.waitForFunction(base => document.documentElement.dataset.wmTheme === base, design.base);
        await reader.waitForFunction(colors => {
          const style = document.documentElement.style;
          return style.getPropertyValue('--wm-color-primary') === colors.primary
            && style.getPropertyValue('--wm-color-background') === colors.background;
        }, design.colors);
        await folio.reload(); await folio.locator('#freshness').waitFor({ state: 'hidden' });
        assert.equal(await folio.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()), design.colors.background);
        await openChangeMenu();
        await expectIcon(reader.getByRole('menuitem', { name: 'Show earlier wording', exact: true }), 'circle-chevrons-left');
        await expectMenuStroke(reader.getByRole('menuitem', { name: 'Show earlier wording', exact: true }));
        await expectIcon(reader.getByRole('menuitem', { name: 'Mark seen', exact: true }), 'check-check');
        await expectIcon(reader.getByRole('menuitem', { name: 'Revert this change', exact: true }), 'undo-2');
        await collect(reader, assignments);
        if (screenshots && name === 'chromium') await reader.screenshot({ path: join(screenshots, `${theme}-change-menu.png`) });
        const cursor = await reader.locator('.tether-review-line').first().evaluate(el => decodeURIComponent((el as HTMLElement).style.cursor));
        assert(cursor.includes('lucide-check-check'), 'Mark-seen cursor uses different artwork');
        await reader.getByRole('menuitem', { name: 'Show earlier wording', exact: true }).click();
        await openChangeMenu(true);
        await expectIcon(reader.getByRole('menuitem', { name: 'Show current wording', exact: true }), 'circle-chevrons-right');
        await collect(reader, assignments);
        const revertCursor = await reader.locator('.tether-review-line').first().evaluate(el => decodeURIComponent((el as HTMLElement).style.cursor));
        assert(revertCursor.includes('lucide-undo-2'), 'Revert cursor uses different artwork');
        await reader.getByRole('menuitem', { name: 'Show current wording', exact: true }).click();
        await folio.getByLabel('View options', { exact: true }).click();
        await collect(folio, assignments);
        if (screenshots && name === 'chromium') await folio.screenshot({ path: join(screenshots, `${theme}-folio-sort.png`) });
        await folio.getByLabel('View options', { exact: true }).click();
        await folio.locator('#more').click();
        if (screenshots && name === 'chromium') await folio.screenshot({ path: join(screenshots, `${theme}-folio-select.png`) });
        await folio.locator('#select').click();
        await collect(folio, assignments);
        await folio.locator('#finish-selection').click();
      }
      // The Paseo-only agent action participates in the same cross-surface guard.
      const run = async (args: string[]) => {
        const result = await runCli(args, { config, env: { PASEO_AGENT_ID: name, TETHER_PASEO_HOST_ID: 'icon-host' } });
        assert.equal(result.exitCode, 0);
      };
      await run(['turn', 'register', path, '--actor', `Builder ${name}`]);
      await run(['paseo', 'wait', '--timeout', '0', '--agent-chat-host', 'icon-host']);
      await reader.goto(daemon.mintTicket(await daemon.service.open(path), { host: 'paseo', hostId: 'icon-host', workspaceId: 'workspace' }).url);
      await reader.locator('.ProseMirror').waitFor();
      await reader.locator('#comment').click();
      await reader.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button').click({ button: 'right' });
      const chat = reader.getByRole('menuitem', { name: 'Go to agent chat', exact: true });
      await chat.waitFor();
      assert.equal(await chat.locator('svg.phosphor-chat-circle-text').count(), 1);
      await expectMenuStroke(chat);
      await collect(reader, assignments);
      assert.deepEqual([...assignments.get('chat-circle-text')!], ['Go to agent chat']);
      await reader.keyboard.press('Escape');
      // The code-language picker remains functional without a search magnifier.
      const codePath = join(scratch, `${name}-code.md`);
      await writeFile(codePath, '# Code languages\n\n```typescript\nconst answer = 42;\n```\n');
      await reader.goto(daemon.mintTicket(await daemon.service.open(codePath)).url);
      await reader.locator('.language-button').click();
      const languagePicker = reader.locator('.language-picker');
      await languagePicker.locator('.search-input').fill('python');
      assert.equal(await languagePicker.locator('.search-icon svg').count(), 0, 'Language filter retains a magnifier');
      await languagePicker.locator('.language-list-item', { hasText: /^Python$/ }).click();
      await reader.waitForFunction(() => document.querySelector('.language-button')?.textContent?.trim().toLowerCase() === 'python');
      await collect(reader, assignments);
      // Regression probe in the rendered app, using the same scanner as real controls.
      await folio.locator('[data-app-action="restart"]').evaluate(button => {
        button.querySelector('svg')!.setAttribute('class', 'lucide lucide-undo-2');
      });
      await assert.rejects(() => collect(folio, assignments), /undo-2 carries different operations/);
      console.log(`PASS ${name}: icon assignments, earlier/current states, bulk actions, cursors, Folio and collision guard`);
      await context.close();
    } finally { await browser.close(); }
  }
} finally {
  await daemon.stop();
  await rm(scratch, { recursive: true, force: true });
}
