import { interfaceScale, interfaceScaleFactor } from '../src/shared/interface-scale';
import type { DerivedThread } from "../src/core/annotation-ledger";
import { chromium, webkit } from 'playwright';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';

// Isolate browser engines and daemon sessions, as in the canvas checks.
if (!process.env.TETHER_CHECK_ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, TETHER_CHECK_ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
    });
    if (await child.exited !== 0) throw new Error(`${engine} change-review checks failed`);
  }
  process.exit(0);
}

async function deadline<T>(work: Promise<T>, ms: number, description: () => string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error(description())), ms); })]); }
  finally { clearTimeout(timer!); }
}

// Incoming-change review in a real browser: hunks, margin lines, the earlier-wording toggle, review comments and Done.
const scratch = await mkdtemp(join(tmpdir(), 'tether-review-'));
const config = resolveConfig({ profile: 'test', configDir: join(scratch, 'config'), runtimeDir: join(scratch, 'runtime') });
const daemon = createDaemon({ config, web: await createWebBundleResponder(), opener: async () => {} });
const check = (condition: unknown, message: string) => { if (!condition) throw new Error(message); };
const original = '# Review\n\nFirst original paragraph.\n\nUnchanged separator.\n\nSecond original paragraph.\n\nAnother separator.\n\nThird original paragraph.\n\n- [ ] Task unchanged\n\n```js\nconst value = 1;\n```\n';
const incoming = original.replaceAll('original', 'incoming');
try {
  await daemon.ready;
  await writeFile(join(scratch, 'review-image.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="#6299aa"/></svg>');
  for (const [name, type] of Object.entries({ chromium, webkit })) {
    if (process.env.TETHER_CHECK_ENGINE && process.env.TETHER_CHECK_ENGINE !== name) continue;
    const browser = await type.launch({ headless: true });
    let phase = 'opening context';
    try {
      await deadline((async () => {
      const context = await browser.newContext({ viewport: { width: 1200, height: 800 } });
      const reader = await context.newPage();
      const errors: string[] = [];
      reader.on('pageerror', error => { if (name === 'webkit' && /\/api\/draft due to access control checks/.test(error.message)) return; errors.push(error.message); });
      reader.setDefaultTimeout(12000);
      await context.tracing.start({ screenshots: true, snapshots: true });
      const path = join(scratch, `${name}.md`);
      await writeFile(path, original);
      // The first fixture reload must not cancel initialization's seen report.
      // WebKit surfaces that navigation cancellation as an access-control page error.
      const initialSeen = reader.waitForResponse(response => response.url().endsWith('/api/seen') && response.ok());
      await reader.goto((await daemon.launchView((await daemon.service.open(path)).documentId)).url);
      await reader.locator('.ProseMirror').waitFor();
      await (await initialSeen).finished();
      const hunkLine = (index: number) => reader.locator('.tether-review-line').nth(index);
      // The diff review survives a reload (spec, Stop 2, November 27), so a fixture written before a
      // reload is a change since the last read. Mark it seen, so each scenario starts from its fixture.
      const loadFixture = async (body: string, ready: string) => {
        await writeFile(path, body); await reader.reload(); await reader.locator(ready).first().waitFor();
        await reader.waitForFunction(async () => {
          if (document.querySelector<HTMLElement>('#save-review')?.checkVisibility()) return true;
          const [record, file] = await Promise.all(['api/review', 'api/file'].map(url => fetch(url).then(response => response.json())));
          return record.lastRead?.bodyRevision === file.bodyRevision;
        });
        if (await reader.locator('#save-review').isVisible()) {
          await reader.locator('#save-review').click();
          await reader.locator('#save-review').waitFor({ state: 'hidden' });
        }
      };
      const rightClick = async (selector: string, text: string) => {
        const box = (await reader.locator(selector, { hasText: text }).first().boundingBox())!;
        await reader.mouse.click(box.x + 4, box.y + box.height / 2, { button: 'right' });
      };
      for (const mode of ['blocked-edit', 'blocked-controls', 'open-link-review', 'revert-each', 'seen-each', 'margin-revert', 'revert-all', 'seen-then-revert-all', 'mixed-done', 'toggle-comment', 'changed-again']) {
        if (process.env.TETHER_CHECK_MODE && process.env.TETHER_CHECK_MODE !== mode) continue;
        phase = `review ${mode}`;
        console.log(`${name}: ${phase}`);
        const modeOriginal = mode === 'blocked-controls' || mode === 'open-link-review' ? original.replace('const value = 1;', 'function demo() {\n  const value = 1;\n  return value;\n}') + '\n[Reading link](https://example.com)\n\n![Image](review-image.svg)\n' : original;
        const modeIncoming = modeOriginal.replaceAll('original', 'incoming');
        await loadFixture(modeOriginal, '.ProseMirror');
        await reader.waitForTimeout(150);
        if (mode === 'open-link-review') {
          await reader.locator('.ProseMirror p', {hasText:'Unchanged separator.'}).click();
          await reader.locator('.ProseMirror a', {hasText:'Reading link'}).hover();
          await reader.locator('.milkdown-link-preview').waitFor({state:'visible'});
          await reader.locator('.milkdown-link-preview .link-edit-button').dispatchEvent('pointerdown', {button:0});
          await reader.locator('.milkdown-link-edit input').fill('https://example.com/changed');
        }
        await writeFile(path, modeIncoming);
        await reader.evaluate(() => dispatchEvent(new Event('online')));
        await reader.locator('#save-review').waitFor({ state: 'visible' });
        { const banner = await reader.locator('#conflict-message').textContent(); check(banner === '3 changes to review', 'review banner wording: ' + banner); }
        check(!await reader.locator('#reload').isVisible(), 'reload visible in review');
        check(await reader.locator('.ProseMirror').textContent().then(text => text!.includes('First incoming') && !text!.includes('original')), 'review does not show the disk version');
        check(await reader.locator('.tether-review-inserted', { hasText: 'incoming' }).count() === 3, 'inserted words not marked');
        check(await reader.locator('.tether-review-line').count() === 3, 'margin lines missing');
        check(await readFile(path, 'utf8') === modeIncoming, 'starting review wrote the file');
        check(await reader.getByRole('button', { name: 'Mark all as seen', exact: true }).isVisible(), 'mark all label missing');
        check(await reader.locator('#save-review svg, #revert-review svg').count() === 2, 'bulk-action icons missing');
        if (mode === 'revert-each') {
          check(await reader.locator('#previous-change svg, #next-change svg').count() === 2, 'navigation icons missing');
          await reader.waitForFunction(() => {
            const bar = document.querySelector('#conflict')!.getBoundingClientRect();
            return Math.abs(document.querySelector('.wm-document-scroll')!.getBoundingClientRect().top - bar.top) < 1;
          });
          const glass = await reader.evaluate(() => {
            const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
            return [style('#conflict').backdropFilter, style('.milkdown-top-bar').backdropFilter];
          });
          // The review overlay keeps its glass; the makeover toolbar uses an opaque page ground.
          check(glass[0] === 'blur(12px)' && glass[1] === 'none', 'review overlay or toolbar backdrop differs from its contract: ' + JSON.stringify(glass));
          await reader.locator('#comment').click();
          await reader.waitForTimeout(250);
          const drawerLayout = await reader.evaluate(() => {
            const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
            const bar = rect('#conflict'), rail = rect('.wm-annotation-rail'), editor = rect('#editor');
            return { top: rail.top, barTop: bar.top, edge: bar.right - rail.left, editorTop: editor.top - bar.bottom };
          });
          check(Object.values(drawerLayout).every(value => Math.abs(value) < 1), 'review bar overlaps full-height drawer: ' + JSON.stringify(drawerLayout));
          await reader.locator('#comment').click();
          await reader.waitForTimeout(250);
          check(await reader.locator('#conflict').evaluate(el => Math.abs(el.getBoundingClientRect().right - innerWidth) < 1), 'review bar does not expand after closing drawer');
          const scales = [interfaceScale.min, 1, 1.25, interfaceScale.max, 1 / interfaceScale.base];
          const metrics = await reader.evaluate(factors => {
            const root = document.documentElement, bar = document.querySelector<HTMLElement>('#conflict')!;
            const button = document.querySelector<HTMLElement>('#save-review')!;
            const oldScale = root.style.getPropertyValue('--wm-ui-scale'), oldPrimary = root.style.getPropertyValue('--wm-color-primary');
            root.style.setProperty('--wm-color-primary', '#8844aa');
            const result = factors.map(factor => {
              root.style.setProperty('--wm-ui-scale', String(factor));
              return { font: parseFloat(getComputedStyle(bar).fontSize), icon: document.querySelector('#previous-change svg')!.getBoundingClientRect().width, accent: getComputedStyle(button).color, border: getComputedStyle(button).borderTopWidth };
            });
            if (oldScale) root.style.setProperty('--wm-ui-scale', oldScale); else root.style.removeProperty('--wm-ui-scale');
            if (oldPrimary) root.style.setProperty('--wm-color-primary', oldPrimary); else root.style.removeProperty('--wm-color-primary');
            return result;
          }, scales.map(interfaceScaleFactor));
          for (const [index, metric] of metrics.entries()) {
            const factor = interfaceScaleFactor(scales[index]!);
            check(Math.abs(metric.font - 14 * factor) < .001 && Math.abs(metric.icon - 16 * factor) < 1 / 64, 'review interface scale mismatch: ' + JSON.stringify({ scale: scales[index], metric }));
            check(metric.accent === 'rgb(136, 68, 170)' && metric.border === '0px', 'review controls ignore theme or retain boxes: ' + JSON.stringify(metric));
          }
        }
        if (mode === 'open-link-review') {
          // Incoming adoption resets this editor's selection and dismisses the
          // old link draft before its confirmation can be used.
          check(!await reader.locator('.milkdown-link-edit').isVisible(), 'incoming review left the old link editor active');
          check(!await reader.locator('.wm-review-editing').isVisible(), 'dismissing a link draft raised editing feedback');
          check(await readFile(path, 'utf8') === modeIncoming, 'an open link draft changed the incoming body');
          await reader.locator('#save-review').click();
        } else if (mode === 'blocked-controls') {
          const instruction = reader.locator('.wm-review-editing');
          await reader.locator('.ProseMirror p', {hasText:'Unchanged separator.'}).click();
          await reader.locator('.ProseMirror a', {hasText:'Reading link'}).hover();
          const preview = reader.locator('.milkdown-link-preview');
          await preview.waitFor({state:'visible'});
          await preview.locator('.link-icon').click();
          check(await preview.locator('.link-display').evaluate(el => el.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true,cancelable:true}))), 'link navigation was blocked');
          check(!await instruction.isVisible(), 'link copying or navigation raised editing feedback');
          const code = reader.locator('.cm-content').first();
          await code.click();
          await reader.keyboard.press('Meta+i');
          await reader.keyboard.press('Control+ArrowLeft');
          check(!await instruction.isVisible(), 'CodeMirror reading shortcuts raised editing feedback');
          await reader.waitForFunction(() => !!document.querySelector<HTMLImageElement>('.image-wrapper > img')?.naturalWidth);
          await reader.locator('.milkdown-image-block .wm-visual-comment').click({force:true});
          const viewer = reader.getByRole('dialog', {name:'Image viewer',exact:true});
          await viewer.waitFor({state:'visible'});
          check(!await instruction.isVisible(), 'image Comment raised editing feedback');
          await viewer.getByRole('button', {name:'Close',exact:true}).click();
          check(await readFile(path, 'utf8') === modeIncoming, 'image comment entry changed Markdown');
          const snapshot = () => reader.evaluate(() => {
            const selection = getSelection();
            return {body:document.querySelector('.ProseMirror')!.textContent,
              code:document.querySelector('.cm-content')!.textContent,
              anchor:selection?.anchorNode?.textContent, offset:selection?.anchorOffset,
              focus:selection?.focusNode?.textContent, end:selection?.focusOffset,
              active:document.activeElement?.outerHTML, scroll:document.querySelector('.wm-document-scroll')!.scrollTop};
          });
          for (const shortcut of ['Alt+ArrowUp','Alt+ArrowDown','Alt+Shift+ArrowUp','Alt+Shift+ArrowDown',
            'Meta+Shift+k','Meta+/','Meta+Alt+Backslash','Control+Shift+A','Tab','Shift+Tab','Enter','Meta+z','Meta+Shift+z']) {
            await code.click();
            const before = await snapshot();
            await reader.keyboard.press(shortcut);
            check(JSON.stringify(await snapshot()) === JSON.stringify(before), `${shortcut} changed nested code, selection or focus`);
            check(await instruction.isVisible(), `${shortcut} did not show editing feedback`);
          }
          await reader.locator('.ProseMirror p', {hasText:'Unchanged separator.'}).click();
          await reader.locator('.ProseMirror a', {hasText:'Reading link'}).hover();
          await preview.waitFor({state:'visible'});
          for (const selector of ['.link-edit-button','.link-remove-button']) {
            const before = await snapshot();
            await preview.locator(selector).dispatchEvent('pointerdown', {button:0});
            check(JSON.stringify(await snapshot()) === JSON.stringify(before), `${selector} changed selection, focus or body`);
            check(await preview.isVisible(), `${selector} hid link preview`);
            check(!await reader.locator('.milkdown-link-edit').isVisible(), `${selector} opened link editing`);
          }
          // Unchanged prose uses the insert menu rather than the review menu.
          await reader.locator('.ProseMirror p', {hasText:'Unchanged separator.'}).click({button:'right'});
          const menu = reader.getByRole('menu', {name:'Insert',exact:true});
          await menu.waitFor({state:'visible'});
          const beforeInsert = await snapshot();
          await reader.keyboard.press('Enter');
          check(await menu.isVisible() && JSON.stringify(await snapshot()) === JSON.stringify(beforeInsert), 'keyboard insert changed focus/selection before guard');
          await menu.getByRole('menuitem', {name:'Footnote',exact:true}).click();
          check(await menu.isVisible() && JSON.stringify(await snapshot()) === JSON.stringify(beforeInsert), 'mouse insert changed focus/selection before guard');
          await reader.keyboard.press('Escape');
          check(await readFile(path, 'utf8') === modeIncoming, 'blocked controls changed saved Markdown');
          const codeUpdate = modeIncoming.replace('const value = 1;', 'const value = 2;');
          await writeFile(path, codeUpdate);
          await reader.evaluate(() => dispatchEvent(new Event('online')));
          await reader.waitForFunction(() => document.querySelector('.cm-content')!.textContent!.includes('const value = 2;'));
          check(await readFile(path, 'utf8') === codeUpdate, 'CodeMirror guard blocked incoming synchronization');
          await reader.locator('#save-review').click();
        } else if (mode === 'blocked-edit') {
          const instruction = reader.locator('.wm-review-editing');
          await reader.locator('.ProseMirror p', {hasText: 'First incoming'}).click();
          await reader.keyboard.press('ArrowLeft');
          await reader.keyboard.press('Meta+c');
          await reader.locator('.ProseMirror').dispatchEvent('keydown', {key:'b',metaKey:true});
          check(!await instruction.isVisible(), 'reading or copying raised editing feedback');
          const selection = await reader.evaluate(() => ({focus: document.activeElement?.className, offset: getSelection()?.anchorOffset, scroll: document.querySelector('.wm-document-scroll')!.scrollTop}));
          await reader.evaluate(() => {
            (window as any).__editPulses = 0;
            document.querySelector('#conflict')!.addEventListener('animationstart', () => (window as any).__editPulses++);
          });
          await reader.keyboard.type('attempt');
          await instruction.waitFor({state: 'visible'});
          await reader.keyboard.press('Backspace');
          await reader.keyboard.press('Meta+z');
          await reader.keyboard.press('Meta+Shift+z');
          check(JSON.stringify(await reader.evaluate(() => ({focus: document.activeElement?.className, offset: getSelection()?.anchorOffset, scroll: document.querySelector('.wm-document-scroll')!.scrollTop}))) === JSON.stringify(selection), 'blocked typing moved focus, selection or scroll');
          await reader.waitForTimeout(100);
          check(await reader.evaluate(() => (window as any).__editPulses) === 1, 'rapid input repeated the pulse');
          for (const type of ['paste', 'cut', 'drop', 'beforeinput', 'compositionstart']) {
            check(await reader.locator('.ProseMirror').evaluate((el, type) => !el.dispatchEvent(new Event(type, {bubbles:true, cancelable:true})), type), `${type} was not blocked`);
          }
          await reader.locator('.top-bar-item').first().dispatchEvent('pointerdown', {button:0});
          await reader.locator('.label-wrapper:has(.unchecked)').click();
          check(await reader.locator('.label-wrapper .unchecked').count() === 1, 'checkbox changed during review');
          const code = reader.locator('.cm-content').first();
          await code.scrollIntoViewIfNeeded();
          await code.click();
          await reader.keyboard.type('blocked');
          check(await code.textContent() === 'const value = 1;', 'nested code editor changed during review');
          // CodeMirror search is a reading surface; only its replacement action is blocked.
          await code.evaluate(el => {
            const panel = document.createElement('div'); panel.className = 'cm-search';
            panel.innerHTML = '<input name="search"><input name="replace"><button name="replace">replace</button>';
            el.parentElement!.append(panel);
          });
          const searchPanel = reader.locator('.cm-search');
          check(await searchPanel.locator('[name="search"]').evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', {key:'q',bubbles:true,cancelable:true}))), 'search input was blocked');
          check(await searchPanel.locator('button').evaluate(el => !el.dispatchEvent(new MouseEvent('click', {bubbles:true,cancelable:true}))), 'search replacement was allowed');
          await searchPanel.evaluate(el => el.remove());
          await reader.locator('#next-change').click();
          await reader.waitForTimeout(400);
          check(await instruction.textContent() === 'Finish reviewing or mark all as seen to edit.', 'count/navigation update erased instruction');
          await hunkLine(0).click();
          await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 2);
          check(await instruction.isVisible(), 'marking one change erased instruction');
          await reader.locator('.tether-review-inserted', {hasText:'incoming'}).first().scrollIntoViewIfNeeded();
          await rightClick('.tether-review-inserted', 'incoming');
          await reader.getByRole('menuitem', {name:'Show earlier wording', exact:true}).click();
          check(await reader.locator('.tether-review-before').evaluate(el => !el.dispatchEvent(new KeyboardEvent('keydown', {key:'x',bubbles:true,cancelable:true}))), 'earlier wording did not report blocked typing');
          await reader.emulateMedia({reducedMotion:'reduce'});
          await reader.evaluate(() => document.documentElement.style.setProperty('--wm-color-annotation', '#aa33cc'));
          await reader.waitForTimeout(700);
          await reader.locator('.ProseMirror').dispatchEvent('keydown', {key:'x'});
          const emphasis = await reader.locator('#conflict').evaluate(el => ({animation:getComputedStyle(el).animationName, shadow:getComputedStyle(el).boxShadow}));
          check(emphasis.animation === 'none' && emphasis.shadow.includes('rgb(170, 51, 204)'), 'reduced motion or annotation color ignored: '+JSON.stringify(emphasis));
          const finish = instruction.getByRole('button', {name:'mark all as seen',exact:true});
          check(await finish.getAttribute('title') === 'Mark all remaining changes as seen', 'inline action tooltip missing');
          check(await finish.evaluate(el => getComputedStyle(el).cursor) === await hunkLine(1).evaluate(el => getComputedStyle(el).cursor), 'inline action cursor differs from acceptance');
          check(await finish.evaluate(el => Number(getComputedStyle(el).fontWeight)) >= 700, 'inline action is not bold');
          await reader.screenshot({path:join(tmpdir(), `tether-${name}-review-editing.png`)});
          await finish.focus();
          const scrollBeforeFinish = await reader.locator('.wm-document-scroll').evaluate(el => el.scrollTop);
          await reader.keyboard.press(name === 'chromium' ? 'Enter' : 'Space');
          await reader.locator('#conflict').waitFor({state:'hidden'});
          check(await reader.locator('.ProseMirror').evaluate(el => document.activeElement === el || el.contains(document.activeElement)), 'inline action did not return editor focus: '+await reader.evaluate(() => document.activeElement?.outerHTML.slice(0,500)));
          // Closing the overlay can shorten a short document's scroll range.
          await reader.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          check(await reader.locator('.wm-document-scroll').evaluate((el, top) => Math.abs(el.scrollTop - Math.min(top, el.scrollHeight - el.clientHeight)) < 1, scrollBeforeFinish), 'finishing review scrolled the document');
          await reader.waitForTimeout(900);
          check(await readFile(path, 'utf8') === incoming, 'blocked edit or finishing review wrote the body');
          await reader.keyboard.type('Editable now');
          await reader.waitForFunction(() => document.querySelector('.ProseMirror')!.textContent!.includes('Editable now'));
          await reader.emulateMedia({reducedMotion:'no-preference'});
        } else if (mode === 'revert-all' || mode === 'seen-then-revert-all') {
          if (mode === 'seen-then-revert-all') {
            await hunkLine(0).click();
            await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 2);
          }
          await reader.getByRole('button', { name: 'Revert all', exact: true }).click();
        } else if (mode === 'revert-each') {
          for (const theme of ['tether', 'tether-dark']) {
            await reader.evaluate(async theme => { await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme }) }); }, theme);
            await reader.waitForFunction(theme => document.documentElement.dataset.wmTheme === theme, theme);
            const colors = await reader.locator('#conflict').evaluate(el => {
              const resolveColor = (value: string) => {
                const probe = document.createElement('span'); probe.style.backgroundColor = value;
                document.body.append(probe);
                const color = getComputedStyle(probe).backgroundColor; probe.remove(); return color;
              };
              return { review: getComputedStyle(el).backgroundColor,
                toolbar: getComputedStyle(document.querySelector('.milkdown-top-bar')!).backgroundColor,
                expectedReview: resolveColor('color-mix(in srgb, var(--tether-surface) 70%, transparent)'),
                expectedToolbar: resolveColor('var(--tether-bg)') };
            });
            check(colors.review === colors.expectedReview && colors.toolbar === colors.expectedToolbar, 'review overlay or toolbar ignores its theme surface: ' + JSON.stringify(colors));
            await reader.screenshot({ path: join(tmpdir(), `tether-${name}-${theme}-review.png`) });
          }
          for (const word of ['First', 'Second', 'Third']) {
            await rightClick('.tether-review-inserted', 'incoming');
            await reader.getByRole('menuitem', { name: 'Revert this change' }).click();
            await reader.waitForTimeout(word === 'Third' ? 0 : 100);
          }
        } else if (mode === 'margin-revert') {
          const line = hunkLine(0);
          check(await line.getAttribute('title') === 'Click to mark as seen', 'current wording margin tooltip');
          const seenCursor = await line.evaluate(el => getComputedStyle(el).cursor);
          check(seenCursor.includes('data:image/svg+xml'), 'seen cursor missing');
          await rightClick('.tether-review-inserted', 'incoming');
          await reader.getByRole('menuitem', { name: 'Show earlier wording', exact: true }).click();
          await reader.locator('.tether-review-line.is-before').waitFor();
          check(await line.getAttribute('title') === 'Click to revert change', 'earlier wording margin tooltip');
          const revertCursor = await line.evaluate(el => getComputedStyle(el).cursor);
          check(revertCursor.includes('data:image/svg+xml') && revertCursor !== seenCursor, 'revert cursor missing or identical');
          await line.click();
          await reader.waitForFunction(() => document.querySelector('#conflict-message')?.textContent === '2 changes to review');
          await reader.locator('#save-review').click();
        } else if (mode === 'seen-each') {
          for (const remaining of [2, 1, 0]) {
            await hunkLine(0).click();
            await reader.waitForFunction(remaining => document.querySelectorAll('.tether-review-line').length === remaining, remaining);
          }
        } else if (mode === 'mixed-done') {
          await rightClick('.tether-review-inserted', 'incoming');
          await reader.getByRole('menuitem', { name: 'Revert this change' }).click();
          await reader.waitForFunction(() => document.querySelector('#conflict-message')?.textContent === '2 changes to review');
          await reader.locator('#save-review').click();
        } else if (mode === 'toggle-comment') {
          await rightClick('.tether-review-inserted', 'incoming');
          check(await reader.locator('.tether-menu-attribution').textContent() === 'Author unknown', 'neutral attribution heading missing');
          check(await reader.locator('.wm-context-menu [role="menuitem"]').count() === 4, 'heading entered action list');
          check(await reader.locator('.wm-context-menu').getAttribute('aria-description') === 'Edited by Author unknown', 'menu attribution description missing');
          check(await reader.evaluate(() => document.activeElement?.textContent) === 'Add note', 'header stole initial focus');
          check(await reader.getByRole('menuitem', { name: 'Add note', exact: true }).locator('svg[data-tether-icon="comment"]').count() === 1, 'change Add note must use the shared lined bubble');
          await reader.keyboard.press('ArrowUp');
          check(await reader.evaluate(() => document.activeElement?.textContent) === 'Revert this change', 'keyboard navigation did not skip heading');
          await reader.getByRole('menuitem', { name: 'Add note', exact: true }).click();
          await reader.locator('.wm-comment-popover textarea').fill('Keep the incoming wording.');
          await reader.locator('.wm-comment-popover button[type="submit"]').click();
          await reader.locator('.wm-annotation-count').first().waitFor();
          // Let the preceding context-menu tap expire before starting a new pair.
          await reader.waitForTimeout(500);
          // Two quick secondary clicks show the earlier wording in place.
          const box = (await reader.locator('.tether-review-inserted', { hasText: 'incoming' }).first().boundingBox())!;
          await reader.mouse.click(box.x + 4, box.y + box.height / 2, { button: 'right' });
          await reader.mouse.click(box.x + 6, box.y + box.height / 2, { button: 'right' });
          await reader.locator('.tether-review-before', { hasText: 'original' }).waitFor();
          check(await reader.locator('.tether-review-ghost', { hasText: 'original' }).count() === 1, 'removed words not ghosted');
          check(!await reader.locator('.wm-context-menu').isVisible(), 'menu stayed open after the double tap');
          await reader.locator('.tether-review-line.is-before').waitFor();
          await reader.screenshot({ path: join(tmpdir(), `tether-${name}-review-before.png`) });
          await rightClick('.tether-review-before', 'original');
          await reader.getByRole('menuitem', { name: 'Add note' }).click();
          const composer = reader.locator('.wm-comment-popover textarea');
          await composer.fill('Why drop the original?');
          await reader.locator('.wm-comment-popover button[type="submit"]').click();
          await reader.locator('#comment').click();
          await reader.waitForFunction(() => {
            const w = window as any;
            if (!w.__reviewThread) w.__reviewThread = fetch('api/annotations?actor=human').then(r => r.json()).then(state => { w.__reviewThreadDone = state.annotations?.threads?.some((thread: any) => thread.comment.anchor?.before?.exact === 'original' && thread.comment.anchor.exact.includes('incoming')); w.__reviewThread = null; });
            return w.__reviewThreadDone === true;
          });
          await reader.locator('.wm-thread-summary').last().click();
          await reader.locator('.wm-thread-card.is-active .wm-thread-context summary').click();
          await reader.locator('.wm-thread-before', { hasText: 'original' }).first().waitFor();
          await reader.locator('.wm-hide-threads').click();
          const grant = await daemon.service.open(path);
          const snapshot = await daemon.service.read(grant.documentId);
          const seq = Math.max(...(snapshot.annotations.threads as DerivedThread[]).map(thread => thread.latestEvent.seq));
          const observed = daemon.service.store.observe({ documentId: grant.documentId! }, 'review-check', seq, snapshot.bodyRevision);
          daemon.service.store.acknowledge({ documentId: grant.documentId! }, 'review-check', 'agent:review', observed.cursor);
          const badge = reader.locator('.wm-annotation-count').first();
          await reader.waitForFunction(async () => {
            const state = await fetch('api/annotations?actor=human').then(r => r.json());
            return state.annotations.threads.every((thread: any) => !thread.unreceived);
          });
          await reader.evaluate(() => dispatchEvent(new Event('online')));
          await reader.waitForTimeout(300);
          await badge.click();
          const drawer = reader.locator('.wm-annotation-rail');
          const selected = drawer.locator('.wm-thread-card.is-selected');
          check(await drawer.getAttribute('data-open') === 'true', 'badge did not open the drawer');
          check(await reader.locator('.wm-thread-popover').count() === 0, 'badge reopened the retired popover');
          check(await selected.count() === 2, 'same-passage previews must share selection');
          check(await drawer.locator('.wm-thread-card.is-active').count() === 1, 'only one conversation expands');
          check(await badge.textContent() === '2', 'badge must count both original comments');
          const firstId = await selected.first().getAttribute('data-thread-id');
          const secondId = await selected.last().getAttribute('data-thread-id');
          const firstCard = drawer.locator(`[data-thread-id="${firstId}"]`);
          const secondCard = drawer.locator(`[data-thread-id="${secondId}"]`);
          check(await firstCard.evaluate((card, id) => card.nextElementSibling?.getAttribute('data-thread-id') === id, secondId), 'passage cards must be adjacent in creation order');
          await firstCard.getByText('Keep the incoming wording.', { exact: true }).last().waitFor({ state: 'visible' });
          await secondCard.locator('.wm-thread-excerpt').waitFor({ state: 'visible' });
          check(await secondCard.locator('.wm-thread-excerpt').textContent() === 'Why drop the original?', 'second conversation preview missing');
          // The drawer replaces wording labels with each card's own context disclosure.
          check(await firstCard.locator('.wm-thread-before').count() === 0, 'current-wording thread mislabeled as earlier wording');
          await secondCard.locator('.wm-thread-summary').click();
          await secondCard.getByText('Why drop the original?', { exact: true }).last().waitFor({ state: 'visible' });
          check(await secondCard.locator('.wm-thread-context summary').textContent() === 'Earlier wording', 'earlier-wording label missing');
          if (!await secondCard.locator('.wm-thread-context').evaluate(el => (el as HTMLDetailsElement).open)) await secondCard.locator('.wm-thread-context summary').click();
          await secondCard.locator('.wm-thread-before').waitFor({ state: 'visible' });
          check(await secondCard.locator('.wm-thread-before').textContent() === 'original', 'earlier comment quotes current wording');
          await firstCard.locator('.wm-thread-summary').click();
          const forms = firstCard.locator('.wm-annotation-reply-form');
          check(await forms.count() === 1, 'expanded thread must have one reply form');
          check(await forms.evaluate(el => el === el.parentElement?.lastElementChild), 'reply form must follow the thread messages');
          await forms.locator('textarea').fill('Reply to the first conversation');
          await forms.locator('button[type="submit"]').click();
          await reader.waitForFunction(() => document.querySelector('.wm-annotation-count')?.textContent === '3');
          check(await firstCard.locator('.wm-thread-count').textContent() === '2' && await secondCard.locator('.wm-thread-count').textContent() === '1', 'grouped reply count lost its thread target');
          check(await firstCard.evaluate((card, id) => card.nextElementSibling?.getAttribute('data-thread-id') === id, secondId), 'reply reordered passage cards');
          await firstCard.locator('.wm-thread-summary').click();
          await firstCard.locator('.wm-thread-replies').getByText('Reply to the first conversation', { exact: true }).waitFor({ state: 'visible' });
          check(await firstCard.locator('.wm-thread-body').allTextContents().then(text => text.join('|') === 'Keep the incoming wording.|Reply to the first conversation'), 'reply must follow its original comment');
          check(await secondCard.locator('.wm-thread-replies').textContent() === '', 'reply leaked into the neighboring conversation');
          const form = firstCard.locator('.wm-annotation-reply-form');
          await form.locator('textarea').fill('Keep this draft');
          await reader.evaluate(() => dispatchEvent(new Event('online')));
          await reader.waitForTimeout(700);
          check(await form.locator('textarea').inputValue() === 'Keep this draft', 'conversation draft lost');
          await secondCard.locator('.wm-thread-summary').click();
          const earlierForm = secondCard.locator('.wm-annotation-reply-form');
          await earlierForm.locator('textarea').fill('Reply to the earlier conversation');
          await earlierForm.locator('button[type="submit"]').click();
          await reader.waitForFunction(() => document.querySelector('.wm-annotation-count')?.textContent === '4');
          check(await firstCard.locator('.wm-thread-count').textContent() === '2' && await secondCard.locator('.wm-thread-count').textContent() === '2', 'second reply lost its thread target');
          check(await firstCard.locator('.wm-thread-body').allTextContents().then(text => text.join('|') === 'Keep the incoming wording.|Reply to the first conversation'), 'second reply changed the current-wording conversation');
          check(await secondCard.locator('.wm-thread-body').allTextContents().then(text => text.join('|') === 'Why drop the original?|Reply to the earlier conversation'), 'earlier-wording reply order or attribution changed');
          check(await firstCard.evaluate((card, id) => card.nextElementSibling?.getAttribute('data-thread-id') === id, secondId), 'second reply reordered passage cards');
          await firstCard.locator('.wm-thread-summary').click();
          check(await form.locator('textarea').inputValue() === 'Keep this draft', 'replying to another thread lost the draft');
          await reader.locator('.wm-hide-threads').click();
          check(await readFile(path, 'utf8') === incoming, 'commenting during review wrote the file');
          await reader.locator('#save-review').click();
        } else {
          await writeFile(path, '# Changed again\n');
          await reader.evaluate(() => dispatchEvent(new Event('online')));
          await reader.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent?.includes('Changed again'));
          await reader.locator('#save-review').click();
        }
        await reader.locator('#conflict').waitFor({ state: 'hidden' });
        await reader.waitForTimeout(900);
        const saved = await readFile(path, 'utf8');
        check(!await reader.locator('.tether-review-line, .tether-review-inserted').count(), 'review styling remained after review ended');
        if (mode === 'revert-each') check(!saved.includes('incoming') && saved.includes('Third original'), 'reverts did not save: ' + JSON.stringify(saved) + ' notice: ' + await reader.locator('#notice').textContent());
        if (mode === 'seen-each') check(saved === incoming, 'marking changes seen wrote the file');
        if (mode === 'revert-all') check(saved.includes('First original') && saved.includes('Second original') && saved.includes('Third original') && !saved.includes('incoming'), 'Revert all did not restore the baseline');
        if (mode === 'seen-then-revert-all') check(saved.includes('First incoming') && saved.includes('Second original') && saved.includes('Third original'), 'Revert all did not preserve the seen hunk');
        if (mode === 'mixed-done' || mode === 'margin-revert') check(saved.includes('First original') && saved.includes('Second incoming') && saved.includes('Third incoming'), 'Done lost a revert');
        if (mode === 'toggle-comment') check(saved === incoming, 'Done wrote the file');
        if (mode === 'changed-again') check(saved === '# Changed again\n', 'a later disk change was overwritten');
      }
      if (process.env.TETHER_CHECK_MODE) {
        check(errors.length === 0, errors.join('\n'));
        console.log(`PASS ${name}: ${process.env.TETHER_CHECK_MODE}`);
        await context.tracing.stop();
        await context.close();
        return;
      }
      const table = '| Name | Value |\n| --- | --- |\n| Alpha | one |\n| Beta | two |\n| Gamma | three |\n';
      for (const [label, updated, rows] of [
        ['multiple cells', table.replace('| Beta | two |', '| Changed | updated |'), [2]],
        ['earlier row', table.replace('| Beta | two |', '| Changed | updated |'), [2]],
        ['separate rows', table.replace('one', 'first').replace('three', 'last'), [1, 3]],
        ['alignment', table.replace('| --- | --- |', '| :--- | ---: |'), [0, 1, 2, 3]],
        ['inserted row', table.replace('| Beta | two |', '| Added | new |\n| Beta | two |'), [2]],
      ] as const) {
        phase = `table review ${label}`;
        console.log(`${name}: ${phase}`);
        await loadFixture(table, '.ProseMirror table.children');
        await reader.waitForTimeout(150);
        await writeFile(path, updated);
        await reader.evaluate(() => dispatchEvent(new Event('online')));
        await reader.locator('#save-review').waitFor({ state: 'visible' });
        await reader.waitForFunction(count => document.querySelectorAll('.tether-review-line').length === count, rows.length);
        if (label === 'earlier row') {
          await rightClick('.ProseMirror td', 'Changed');
          await reader.getByRole('menuitem', { name: 'Show earlier wording', exact: true }).click();
          await reader.locator('.tether-review-line.is-before').waitFor();
        }
        for (const [index, row] of rows.entries()) {
          const lineBox = (await hunkLine(index).boundingBox())!;
          const rowBox = (await reader.locator(label === 'earlier row' ? '.tether-review-before tr' : '.ProseMirror table.children tr').nth(row).boundingBox())!;
          const gap = await hunkLine(index).evaluate(el => {
            const rect = el.getBoundingClientRect(), style = getComputedStyle(el), scale = rect.width / parseFloat(style.width);
            const table = document.querySelector(el.classList.contains('is-before') ? '.tether-review-before table' : '.ProseMirror table.children')!;
            return table.getBoundingClientRect().left - (rect.x + rect.width / 2 + parseFloat(style.backgroundSize) * scale / 2);
          });
          check(Math.abs(gap - 3) < .6, `${label}: table marker gap is ${gap}`);
          check(Math.abs(lineBox.y - rowBox.y) < 2 && Math.abs(lineBox.height - rowBox.height) < 2, `${label}: marker extends beyond changed row ${row}`);
        }
        for (let remaining = rows.length; remaining > 0; remaining--) {
          await hunkLine(0).click();
          await reader.waitForFunction(count => document.querySelectorAll('.tether-review-line').length === count, remaining - 1);
        }
        await reader.locator('#conflict').waitFor({ state: 'hidden' });
        if (label === 'earlier row') {
          await reader.waitForFunction(() => !document.querySelector('.ProseMirror')?.textContent?.includes('Changed'));
        } else check(await readFile(path, 'utf8') === updated, `${label}: marking seen rewrote the table`);
      }
      phase = 'table margin geometry';
      const wrappedTable = '| Name | Description |\n| --- | --- |\n| Alpha | A long description with enough words to expand beyond the reading column and wrap when the table is resized. Additional words keep this row wrapping at smaller desktop widths. |\n| Beta | Stable |\n';
      for (const wholeTable of [false, true]) {
        const prose = 'Original nearby paragraph.\n\nStable separator.\n\n';
        const base = prose + (wholeTable ? '' : wrappedTable) + '\nStable ending.\n';
        const next = prose.replace('Original', 'Updated') + (wholeTable ? wrappedTable : wrappedTable.replace('Additional words', 'Changed words')) + '\nStable ending.\n';
        await loadFixture(base, '.ProseMirror');
        await reader.waitForTimeout(200);
        await writeFile(path, next); await reader.evaluate(() => dispatchEvent(new Event('online')));
        await reader.locator('#save-review').waitFor({ state: 'visible' });
        await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 2);
        const geometry = async (label: string) => {
          console.log(`${name}: table geometry ${wholeTable ? 'whole' : 'cell'} ${label}`);
          await reader.waitForFunction(() => {
            const table = document.querySelector('.ProseMirror table.children')!, line = document.querySelectorAll('.tether-review-line')[1]!;
            const rect = line.getBoundingClientRect(), style = getComputedStyle(line);
            const scale = rect.width / parseFloat(style.width);
            const inset = Number(style.backgroundPositionX.match(/- ([\d.]+)px/)?.[1]);
            const right = rect.right - inset * scale;
            return Math.abs(table.getBoundingClientRect().left - right - 3) < .6;
          });
          const tableBox = (await reader.locator('table.children').boundingBox())!;
          const rowBox = (await reader.locator('table.children tr').nth(1).boundingBox())!;
          const lineBox = (await hunkLine(1).boundingBox())!;
          const target = wholeTable ? tableBox : rowBox;
          check(Math.abs(lineBox.y - target.y) < 2 && Math.abs(lineBox.height - target.height) < 2, `${label}: changed range moved`);
          const proseLeft = await hunkLine(0).evaluate(el => el.getBoundingClientRect().left);
          const expected = await reader.locator('.ProseMirror').evaluate(el => {
            const parent = el.parentElement!, rect = parent.getBoundingClientRect(), scale = rect.width / parent.offsetWidth;
            return rect.left + ((el as HTMLElement).offsetLeft + parseFloat(getComputedStyle(el).paddingLeft) - 22) * scale;
          });
          check(Math.abs(proseLeft - expected) < 1, `${label}: nearby prose marker moved`);
        };
        await geometry('expanded');
        await hunkLine(1).hover(); await geometry('hover');
        await reader.mouse.move(0, 0);
        const initialWidth = (await reader.locator('table.children').boundingBox())!.width;
        const edge = (await reader.locator('table.children th').last().boundingBox())!;
        await reader.mouse.move(edge.x + edge.width - 1, edge.y + edge.height / 2); await reader.mouse.down();
        await reader.mouse.move(edge.x + edge.width - 131, edge.y + edge.height / 2, { steps: 8 });
        await geometry('during resize');
        await reader.mouse.up(); await geometry('custom width');
        check((await reader.locator('table.children').boundingBox())!.width < initialWidth - 100, 'Geometry fixture did not resize the table');
        await reader.setViewportSize({ width: 900, height: 800 }); await geometry('narrower desktop');
        await reader.setViewportSize({ width: 1500, height: 900 }); await geometry('wider desktop');
        await reader.locator('#zoom-slider').evaluate((input: HTMLInputElement) => { input.value = '125'; input.dispatchEvent(new Event('input', { bubbles: true })); });
        await reader.waitForTimeout(200); await geometry('zoom');
        await reader.locator('#zoom-slider').evaluate((input: HTMLInputElement) => { input.value = '100'; input.dispatchEvent(new Event('input', { bubbles: true })); });
        await reader.setViewportSize({ width: 1200, height: 800 });
        await reader.locator('#save-review').click(); await reader.locator('#conflict').waitFor({ state: 'hidden' });
      }
      phase = 'combined table edits';
      const combinedBase = '# Table review test\n\nBaseline for testing row markers and accepting table changes.\n\n| Item | Status | Notes |\n| --- | --- | --- |\n| Alpha | Planned | First unchanged row |\n| Beta | In progress | Candidate for a single-cell edit |\n| Gamma | Planned | Candidate for edits in two cells |\n| Delta | Planned | Unchanged separator row |\n| Epsilon | Planned | Candidate for a separate edit |\n| Zeta | Planned | Last unchanged row |\n\nThis paragraph should stay unchanged.\n';
      const combinedNext = combinedBase.replace('| Alpha | Planned | First unchanged row |', '| Alpha | Complete | Ready for review |')
        .replace('| Delta |', '| Midpoint | New | Inserted in the middle |\n| Delta |')
        .replace('| Zeta | Planned | Last unchanged row |', '| Zeta | Planned | Last unchanged row |\n| Eta | New | Added at the end |');
      await loadFixture(combinedBase, '.ProseMirror table.children');
      await reader.waitForTimeout(150);
      await writeFile(path, combinedNext); await reader.evaluate(() => dispatchEvent(new Event('online')));
      await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 3);
      for (const [index, row] of [1, 4, 8].entries()) {
        const line = (await hunkLine(index).boundingBox())!, bounds = (await reader.locator('.ProseMirror table.children tr').nth(row).boundingBox())!;
        check(Math.abs(line.y - bounds.y) < 2 && Math.abs(line.height - bounds.height) < 2, `combined edits: marker ${index} must cover only row ${row}`);
      }
      // Accept the middle insertion first, independently of the other two changes.
      await hunkLine(1).click({ button: 'right' });
      for (const label of ['Add note', 'Show earlier wording', 'Mark seen', 'Revert this change']) {
        check(await reader.getByRole('menuitem', { name: label, exact: true }).isVisible(), `margin menu missing ${label}`);
      }
      check(await reader.locator('.tether-review-line').count() === 3, 'right-click accepted a change');
      await reader.getByRole('menuitem', { name: 'Mark seen', exact: true }).click();
      await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 2);
      check(await reader.locator('.tether-review-inserted', { hasText: 'Midpoint' }).count() === 0, 'middle insertion was not accepted');
      check(await reader.locator('.tether-review-inserted', { hasText: 'Complete' }).count() === 1, 'accepting the middle insertion accepted Alpha');
      check(await reader.locator('.tether-review-inserted', { hasText: 'Eta' }).count() === 1, 'accepting the middle insertion accepted Eta');
      await hunkLine(1).click();
      await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 1);
      await hunkLine(0).click();
      await reader.locator('#conflict').waitFor({ state: 'hidden' });
      check(await readFile(path, 'utf8') === combinedNext, 'accepting combined changes rewrote the table');
      await reader.waitForTimeout(900);
      const listCases: { label: string; base: string; next: string; target: string; before?: boolean }[] = [];
      for (const marker of ['-', '*', '+', '1.', '1)', '- [ ]', '1. [ ]']) {
        const base = `${marker} First unchanged item\n${marker} Middle original item\n${marker} Last unchanged item\n`;
        listCases.push({ label: `${marker} insertion`, base, next: base.replace(`${marker} Last`, `${marker} Added item\n${marker} Last`), target: 'Added item' });
        listCases.push({ label: `${marker} text`, base, next: base.replace('original', 'updated'), target: 'Middle updated item' });
        listCases.push({ label: `${marker} deletion before`, base, next: base.replace(`${marker} Middle original item\n`, ''), target: 'Middle original item', before: true });
        const nested = `${marker} Parent unchanged\n    ${marker} First child\n    ${marker} Last child\n${marker} Final sibling\n`;
        listCases.push({ label: `${marker} nested insertion`, base: nested, next: nested.replace(`    ${marker} Last`, `    ${marker} Added child\n    ${marker} Last`), target: 'Added child' });
      }
      listCases.push({ label: 'task checkbox with children', base: '- [ ] Parent task\n    - [ ] Child unchanged\n- [ ] Other task\n', next: '- [x] Parent task\n    - [ ] Child unchanged\n- [ ] Other task\n', target: 'Parent task' });
      listCases.push({ label: 'loose paragraph insertion', base: '- First item\n\n- Parent item\n\n  Existing paragraph\n\n- Last item\n', next: '- First item\n\n- Parent item\n\n  Added paragraph\n\n  Existing paragraph\n\n- Last item\n', target: 'Added paragraph' });
      for (const test of listCases) {
        phase = `list review ${test.label}`;
        console.log(`${name}: ${phase}`);
        await loadFixture(test.base, '.ProseMirror li');
        await reader.waitForTimeout(150);
        await writeFile(path, test.next); await reader.evaluate(() => dispatchEvent(new Event('online')));
        await reader.locator('#save-review').waitFor({ state: 'visible' });
        await reader.waitForFunction(() => document.querySelectorAll('.tether-review-line').length === 1);
        if (test.before) {
          check((await hunkLine(0).boundingBox())!.height <= 10, `${test.label}: deleted item marker covers the remaining list`);
          await hunkLine(0).click({ button: 'right' });
          await reader.getByRole('menuitem', { name: 'Show earlier wording', exact: true }).click();
          await reader.locator('.tether-review-line.is-before').waitFor();
        }
        const selector = test.before ? '.tether-review-before p' : '.ProseMirror p';
        const target = reader.locator(selector).filter({ hasText: test.target }).first();
        const bounds = (await target.boundingBox())!, line = (await hunkLine(0).boundingBox())!;
        check(line.y >= bounds.y - 2 && line.y + line.height <= bounds.y + bounds.height + 2, `${test.label}: marker extends beyond changed item: ${JSON.stringify({line,bounds})}`);
        await hunkLine(0).click();
        await reader.locator('#conflict').waitFor({ state: 'hidden' });
        // Let review receipts and reverted-body saves finish before replacing the next fixture.
        await reader.waitForTimeout(900);
      }
      phase = 'read-only latest changes';
      // Supply the supported body capability; the reader and its updates run unmodified.
      await reader.addInitScript(() => {
        const originalFetch = window.fetch.bind(window);
        window.fetch = (async (input, init) => {
          const response = await originalFetch(input, init);
          const url = input instanceof Request ? input.url : String(input);
          if (!response.ok || !new URL(url, location.href).pathname.endsWith('/api/bootstrap')) return response;
          const bootstrap = await response.clone().json();
          bootstrap.document.bodyEditable = false;
          return new Response(JSON.stringify(bootstrap), { status: response.status, headers: response.headers });
        }) as typeof window.fetch;
      });
      const latestBase = '# Latest changes\n\nStable text.\n\nThe current paragraph is original.\n\n| Field | Value |\n| --- | --- |\n| State | stable |\n';
      await writeFile(path, latestBase); await reader.reload();
      await reader.locator('.ProseMirror[contenteditable="false"]').waitFor();
      let previousBody = latestBase;
      for (const [nextBody, expected] of [
        [latestBase.replace('original', 'first update'), ['The current paragraph is original.', 'The current paragraph is first update.']],
        [latestBase.replace('original', 'latest update'), ['The current paragraph is first update.', 'The current paragraph is latest update.']],
        [latestBase.replace('The current paragraph is original.', 'This revised paragraph has latest updates.'), ['The current paragraph is latest update.', 'This revised paragraph has latest updates.']],
        [latestBase.replace('original', 'latest update') + '\nAdded paragraph.\n', ['This revised paragraph has latest updates.', 'The current paragraph is latest update.', '(empty)', 'Added paragraph.']],
        [latestBase.replace('original', 'latest update'), ['Added paragraph.', '(empty)']],
        [latestBase.replace('original', 'latest update') + '\n- a\n- c\n', ['(empty)', 'a\nc']],
        [latestBase.replace('original', 'latest update') + '\n- a\n- b\n- c\n', ['a\nc', 'a\nb\nc']],
        [latestBase.replace('original', 'latest update') + '\n- a\n- c\n', ['a\nb\nc', 'a\nc']],
      ] as const) {
        await writeFile(path, nextBody);
        const loaded = reader.waitForResponse(response => response.url().endsWith('/api/file') && response.ok());
        await reader.evaluate(() => dispatchEvent(new Event('online')));
        await (await loaded).finished();
        await reader.waitForTimeout(100);
        await reader.getByRole('button', { name: 'View changes', exact: true }).click();
        const dialog = reader.getByRole('dialog', { name: 'Document changes', exact: true });
        const summaries = await dialog.locator('section pre').allTextContents();
        check(JSON.stringify(summaries) === JSON.stringify(expected), `latest change summaries: ${JSON.stringify(summaries)} expected ${JSON.stringify(expected)}`);
        await dialog.getByText('Full Markdown comparison', { exact: true }).click();
        const full = await dialog.locator('details pre').allTextContents();
        check(full[0] === previousBody && full[1] === nextBody, 'Full comparison lost the immediately preceding revision');
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        check(await readFile(path, 'utf8') === nextBody, 'Read-only change inspection wrote Markdown');
        previousBody = nextBody;
      }
      console.log(`PASS ${name}: latest changes show complete blocks without empty pairs or duplicate summaries`);
      check(errors.length === 0, errors.join('\n'));
      console.log(`PASS ${name}: hunk reverts, seen lines, Done, earlier wording, review comments, mid-review changes`);
      await context.tracing.stop();
      await context.close();
      })(), 120000, () => `${name} stalled during ${phase}`);
    } catch (error) {
      const trace = join(tmpdir(), `tether-review-${name}-${Date.now()}.zip`);
      for (const context of browser.contexts()) await deadline(context.tracing.stop({ path: trace }), 5000, () => "Trace capture timed out").catch(() => {});
      console.error(`Failed ${name} operation:`, error, `Trace: ${trace}`);
      throw error;
    } finally { await deadline(browser.close(), 10000, () => "Browser cleanup timed out").catch(error => console.error(error)); }
  }
} finally {
  await deadline(daemon.stop(), 10000, () => "Test daemon cleanup timed out");
  await rm(scratch, { recursive: true, force: true });
}
