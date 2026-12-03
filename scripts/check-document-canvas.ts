import "./no-system-browser";
/** Desktop canvas scenarios ported from the makeover focus/anchor mockups. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit, type Page } from 'playwright';
import { createDaemon } from '../src/server/server';
import { resolveConfig } from '../src/server/config';
import { createWebBundleResponder } from '../src/web/bundle';
import type { DerivedThread } from '../src/core/annotation-ledger';
import { builtInDesign, tetherDesign } from '../src/shared/themes';
import { markdownProjection } from '../src/server/quote-anchor';

// Keep browser lifecycles and daemon sessions independent between engines.
if (!process.env.ENGINE) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { ...process.env, ENGINE: engine }, stdout: 'inherit', stderr: 'inherit',
    });
    assert.equal(await child.exited, 0, `${engine} canvas checks failed`);
  }
  process.exit(0);
}

const root = await mkdtemp('/tmp/tether-canvas-');
const out = process.env.OUT_DIR;
if (out) await mkdir(out, { recursive: true });
const daemon = createDaemon({ config: resolveConfig({ runtimeDir: join(root, 'runtime'), configDir: join(root, 'config') }), web: await createWebBundleResponder() });
const custom = { ...tetherDesign(false), id: 'custom-canvas', name: 'Canvas sage' };
custom.colors.primary = '#385c40'; custom.colors.selected = '#d6e8d9'; custom.colors.annotation = '#e5ad5b';
custom.colors.background = '#f4f7ef'; custom.colors.surface = '#e9eee4';
async function selectPassage(page: Page) {
  // Closing the drawer slides the document while #workspace's columns transition; start the drag once the text has stopped moving.
  await page.waitForFunction(() => !document.querySelector('#workspace')!.getAnimations().length);
  const rect = await page.locator('.ProseMirror p').first().evaluate(node => {
    const range = document.createRange(); range.setStart(node.firstChild!, 0); range.setEnd(node.firstChild!, 18);
    const box = range.getBoundingClientRect(); return { x: box.left, y: box.top + box.height / 2, right: box.right };
  });
  await page.mouse.move(rect.x + 1, rect.y); await page.mouse.down();
  await page.mouse.move(rect.right, rect.y, { steps: 6 }); await page.mouse.up();
  await page.locator('[data-toolbar-item=note]').dispatchEvent('pointerdown');
}
try {
  await daemon.ready;
  for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]] as const) {
    if (process.env.ENGINE && process.env.ENGINE !== engineName) continue;
    console.log(`Checking ${engineName}`);
    const browser = await engine.launch();
    try {
      for (const theme of ['tether', 'tether-dark', 'paseo-midnight', 'custom-canvas'] as const) {
        const path = join(root, `${engineName}-${theme}.md`);
        await writeFile(path, '# Document canvas\n\nA selected passage holds a note until its agent receives it.\n\nNotes keep their place in the document, and the drawer holds the conversation.\n');
        const grant = await daemon.service.open(path);
        const threads = async () => ((await daemon.service.read(grant.documentId)).annotations.threads as DerivedThread[]).filter(thread => !thread.deleted);
        let page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
        const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
        await page.goto((await daemon.launchView(grant.documentId)).url);
        await page.waitForSelector('.ProseMirror');
        await page.bringToFront();
        await page.evaluate(async ({ theme, custom }) => {
          const response = await fetch('api/preferences', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme, saveTheme: custom }) });
          if (!response.ok) throw new Error('Could not set canvas theme');
        }, { theme, custom });
        const design = builtInDesign(theme) ?? custom;
        await page.waitForFunction(design => document.documentElement.dataset.wmTheme === design.base
          && document.documentElement.style.getPropertyValue('--wm-color-primary') === design.colors.primary, design);
        const composer = page.locator('.wm-note-popover');
        const highlight = page.locator('.wm-annotation-highlight[data-wm-annotation-id]').first();
        const badge = page.locator('.wm-annotation-count').first();
        const rail = page.locator('.wm-annotation-rail');
        const deselected = async (after: string) => {
          await page.waitForFunction(() => !document.querySelector('.wm-annotation-highlight.is-selected, .wm-thread-card.is-active'))
            .catch(cause => { throw new Error(`Selection stayed active after ${after}`, { cause }); });
          if (await highlight.count()) {
            assert.equal(await highlight.evaluate(node => getComputedStyle(node).boxShadow), 'none');
          }
        };
        const selectedInDrawer = async () => {
          assert.equal(await rail.getAttribute('data-open'), 'true');
          assert.equal(await page.locator('.wm-thread-popover').count(), 0);
          assert.equal(await highlight.evaluate(node => node.classList.contains('is-selected')), true);
          assert.equal(await rail.locator('.wm-thread-card.is-active .wm-thread-summary').getAttribute('aria-expanded'), 'true');
        };
        const screenshot = async (name: string) => { if (out && engineName === 'chromium') { await page.waitForTimeout(250); await page.screenshot({ path: join(out, `${theme}-${name}.png`) }); } };
        await selectPassage(page);
        await composer.locator('textarea').fill('Please clarify this passage.');
        assert.equal(await composer.locator('[data-author-id]').count(), 0);
        const field = await composer.locator('textarea').evaluate(node => {
          const style = getComputedStyle(node); return { outline: style.outlineStyle, shadow: style.boxShadow, bg: style.backgroundColor };
        });
        assert.equal(field.outline, 'none'); assert.equal(field.shadow, 'none');
        await composer.locator('textarea').press('Escape');
        await page.locator('.ProseMirror h1').click();
        assert.equal(await composer.locator('textarea').inputValue(), 'Please clarify this passage.');
        await screenshot('note-window');
        await composer.locator('textarea').press('Meta+Enter');
        await composer.waitFor({ state: 'hidden' }); await highlight.waitFor();
        assert.equal(await page.locator('.wm-annotation-rail').getAttribute('data-open'), 'false');
        const original = await highlight.evaluate(node => {
          const box = node.getBoundingClientRect(); return { width: box.width, color: getComputedStyle(node).backgroundColor };
        });
        const badgeColor = await badge.evaluate(node => getComputedStyle(node).backgroundColor);
        const annotationColor = await page.evaluate(() => {
          const reference = document.createElement('span'); reference.style.background = 'var(--tether-annotation)';
          document.body.append(reference); const color = getComputedStyle(reference).backgroundColor; reference.remove(); return color;
        });
        assert.equal(badgeColor, annotationColor, 'Badge must use the shared annotation token');
        const variants = await page.evaluate(() => ['tether-badge--messages', 'tether-badge--pending is-selected'].map(variant => {
          const reference = document.createElement('span'); reference.className = `tether-badge ${variant}`;
          const inside = reference.cloneNode() as HTMLElement; document.body.append(reference); document.querySelector('.milkdown')!.append(inside);
          const values = (node: HTMLElement) => { const style = getComputedStyle(node); return [style.backgroundColor, style.color, style.height, style.padding, style.fontWeight]; };
          const result = [values(reference), values(inside)]; reference.remove(); inside.remove(); return result;
        }));
        for (const [outside, inside] of variants) assert.deepEqual(inside, outside, 'Milkdown must preserve shared badge variants');
        // Clicking either target keeps the passage painted and reopens its draft.
        await badge.click();
        assert.equal(await composer.locator('textarea').inputValue(), 'Please clarify this passage.');
        assert.equal(await page.locator('.wm-annotation-rail').getAttribute('data-open'), 'false');
        const selected = await highlight.evaluate(node => {
          const style = getComputedStyle(node); const box = node.getBoundingClientRect();
          const reference = document.createElement('span'); reference.className = 'tether-highlight is-selected'; document.body.append(reference);
          const expected = getComputedStyle(reference).backgroundColor; reference.remove();
          return { width: box.width, color: style.backgroundColor, expected, glow: style.boxShadow, visible: style.visibility };
        });
        assert.equal(selected.width, original.width); assert.equal(selected.visible, 'visible');
        assert.notEqual(selected.color, original.color); assert.equal(selected.color, selected.expected); assert.notEqual(selected.glow, 'none');
        assert.equal(await badge.evaluate(node => getComputedStyle(node).backgroundColor), badgeColor);
        await screenshot('unreceived-reopened');
        await composer.getByRole('button', { name: 'Cancel', exact: true }).click();
        await screenshot('selected-highlight');
        await highlight.click(); await composer.locator('textarea').fill('Updated before receipt.');
        for (const target of [highlight, badge]) {
          await target.click(); assert.equal(await composer.locator('textarea').inputValue(), 'Updated before receipt.');
        }
        await composer.locator('textarea').press('Escape'); await deselected('composer Escape');
        await highlight.click(); await page.locator('.ProseMirror h1').click(); await deselected('composer click-away');
        assert.equal(await composer.locator('textarea').inputValue(), 'Updated before receipt.');
        await highlight.click(); // Save itself must clear selection, without an earlier click-away.
        await composer.getByRole('button', { name: 'Save', exact: true }).click();
        await composer.waitFor({ state: 'hidden' });
        let thread = (await threads())[0]!;
        assert.equal(thread.note.body, 'Updated before receipt.');
        await deselected('floating Save');
        assert.equal(await highlight.evaluate(node => getComputedStyle(node).backgroundColor), original.color);
        await badge.click(); assert.equal(await composer.locator('textarea').inputValue(), thread.note.body);
        await composer.getByRole('button', { name: 'Delete', exact: true }).click();
        await composer.waitFor({ state: 'hidden' }); await highlight.waitFor({ state: 'hidden' });
        assert.equal((await threads()).length, 0);
        // Acknowledgement updates the live composer without a page reload.
        await selectPassage(page); await composer.locator('textarea').fill('Ready for receipt.');
        await composer.locator('textarea').press('Control+Enter'); await composer.waitFor({ state: 'hidden' });
        thread = (await threads())[0]!;
        await highlight.click(); await composer.waitFor();
        await composer.locator('textarea').fill('Unsaved at acknowledgement.');
        const snapshot = await daemon.service.read(grant.documentId);
        const observed = daemon.service.store.observe({ documentId: grant.documentId! }, 'canvas-check', thread.latestEvent.seq, snapshot.bodyRevision);
        // Through the service, which tells the reader; readers no longer poll (spec E, Stage 2).
        await daemon.service.appendEvent({ type: 'ack', documentId: grant.documentId!, actor: 'agent:canvas', consumer: 'canvas-check', cursor: observed.cursor });
        await composer.waitFor({ state: 'hidden' });
        const receivedEditor = rail.locator('[data-message-id] textarea');
        await receivedEditor.waitFor();
        assert.equal(await receivedEditor.inputValue(), 'Unsaved at acknowledgement.');
        assert.equal((await threads())[0]!.note.body, 'Ready for receipt.');
        await badge.click(); assert.equal(await receivedEditor.inputValue(), 'Unsaved at acknowledgement.');
        await rail.getByRole('button', { name: 'Cancel', exact: true }).click();
        await page.locator('#note').click(); await deselected('acknowledgement drawer close');
        // A reply also ends unreceived editing; existing drawer editing remains available.
        await daemon.service.appendEvent({ type: "delete",  documentId: grant.documentId, actor: 'human', threadId: thread.id, targetId: thread.id });
        await highlight.waitFor({ state: 'hidden' });
        await selectPassage(page); await composer.locator('textarea').fill('A second question.');
        await composer.locator('textarea').press('Meta+Enter'); await composer.waitFor({ state: 'hidden' });
        thread = (await threads())[0]!;
        await page.locator('#note').click();
        await page.locator('.wm-thread-summary').click();
        await page.locator('.wm-annotation-rail').getByRole('button', { name: 'Edit note', exact: true }).click();
        const edit = page.locator('.wm-annotation-rail [data-message-id] textarea');
        await edit.fill('Edited in the drawer.');
        await page.locator('.wm-annotation-rail').getByRole('button', { name: 'Save', exact: true }).click();
        await edit.waitFor({ state: 'hidden' });
        await page.locator('#note').click();
        await highlight.click(); await composer.waitFor();
        assert.equal(await composer.locator('textarea').inputValue(), 'Edited in the drawer.');
        await composer.locator('textarea').fill('Unsaved at reply.');
        await daemon.service.appendEvent({ type: "reply",  documentId: grant.documentId, actor: 'human', threadId: thread.id, body: 'A follow-up.' });
        await composer.waitFor({ state: 'hidden' });
        await receivedEditor.waitFor(); assert.equal(await receivedEditor.inputValue(), 'Unsaved at reply.');
        assert.equal((await threads())[0]!.note.body, 'Edited in the drawer.');
        await highlight.click(); assert.equal(await receivedEditor.inputValue(), 'Unsaved at reply.');
        await rail.getByRole('button', { name: 'Save', exact: true }).click();
        await receivedEditor.waitFor({ state: 'hidden' });
        assert.equal((await threads())[0]!.note.body, 'Unsaved at reply.');
        await deselected('drawer Save');
        await page.locator('#note').click();
        // Both received canvas targets must open the drawer and expand their thread.
        await highlight.click(); await selectedInDrawer(); await screenshot('drawer-open');
        await rail.locator('.wm-thread-card.is-active .wm-annotation-reply-form textarea').fill('Reply from the drawer.');
        await rail.locator('.wm-thread-card.is-active').getByRole('button', { name: 'Reply', exact: true }).click();
        await deselected('Reply completion');
        assert.ok((await threads())[0]!.replies.some(reply => reply.body === 'Reply from the drawer.'));
        await page.locator('.ProseMirror h1').click(); await deselected('post-reply caret placement');
        await rail.locator('.wm-thread-summary').click(); await selectedInDrawer();
        await page.locator('#note').click(); await deselected('drawer selection then close');
        await badge.click(); await selectedInDrawer();
        await page.locator('.ProseMirror h1').click(); await deselected('received highlight click-away');
        await highlight.click(); await selectedInDrawer();
        await page.keyboard.press('ArrowDown'); await deselected('keyboard caret movement');
        await badge.click(); await selectedInDrawer();
        await page.keyboard.press('Escape'); await deselected('drawer Escape');
        await page.locator('#note').click();
        // Selecting another thread restores the previous highlight; resolved highlights use the same selected skin.
        const secondSnapshot = await daemon.service.read(grant.documentId);
        const exact = 'Notes keep their place', start = markdownProjection(secondSnapshot.body).indexOf(exact);
        await daemon.service.appendEvent({ type: "note",  documentId: grant.documentId, actor: 'agent:canvas', body: 'Another thread.', expectedBodyRevision: secondSnapshot.bodyRevision,
          anchor: { exact, prefix: '', suffix: '', projectionStart: start, projectionEnd: start + exact.length, bodyRevision: secondSnapshot.bodyRevision } });
        const second = (await threads()).find(candidate => candidate.id !== thread.id)!;
        const otherHighlight = page.locator(`.wm-annotation-highlight[data-wm-annotation-id="${second.id}"]`);
        await otherHighlight.waitFor();
        await page.locator('#note').click();
        const appearance = (node: Element) => { const style = getComputedStyle(node); return { color: style.backgroundColor, glow: style.boxShadow, opacity: style.opacity }; };
        const unselectedOther = await otherHighlight.evaluate(appearance);
        await highlight.click(); await otherHighlight.click();
        assert.equal(await highlight.evaluate(node => getComputedStyle(node).backgroundColor), original.color);
        assert.equal(await highlight.evaluate(node => getComputedStyle(node).boxShadow), 'none');
        await daemon.service.appendEvent({ type: "resolve",  documentId: grant.documentId, actor: 'human', threadId: thread.id });
        await page.getByRole('button', { name: 'Filter threads', exact: true }).click();
        await page.locator('.wm-thread-filter-states').getByRole('button', { name: 'All', exact: true }).click();
        await page.locator('.wm-annotation-resolved').waitFor();
        const resolved = await highlight.evaluate(appearance);
        await otherHighlight.click(); await highlight.click();
        assert.deepEqual(await otherHighlight.evaluate(appearance), unselectedOther);
        const selectedResolved = await highlight.evaluate(appearance);
        assert.notEqual(selectedResolved.color, resolved.color);
        assert.notEqual(selectedResolved.glow, 'none');
        assert.equal(selectedResolved.opacity, '1');
        assert.equal(await highlight.evaluate(node => node.classList.contains('is-selected')), true);
        await page.locator('#note').click();
        // Exercise footnotes on their own document, without another workflow's body writes.
        const footnotePath = join(root, `${engineName}-${theme}-footnote.md`);
        await writeFile(footnotePath, '# Footnotes\n\nA passage for a footnote.\n');
        page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
        page.on('pageerror', error => errors.push(error.message));
        await page.goto((await daemon.launchView((await daemon.service.open(footnotePath)).documentId)).url);
        await page.waitForSelector('.ProseMirror');
        await page.bringToFront();
        await page.waitForFunction(() => !document.querySelector<HTMLElement>('#editor')!.inert);
        await page.locator('.ProseMirror p').first().click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Footnote', exact: true }).click();
        await page.getByRole('textbox', { name: 'Footnote text' }).fill('A canvas footnote.');
        // Saving ends by clearing the draft; wait before navigating away (WebKit aborts pending fetches).
        const saved = page.waitForResponse(response => response.url().endsWith('/api/draft') && response.request().method() === 'DELETE');
        await page.getByRole('textbox', { name: 'Footnote text' }).press('Meta+Enter');
        await page.locator('.wm-footnote-composer').waitFor({ state: 'hidden' });
        await page.locator('[data-type=footnote_definition]').filter({ hasText: 'A canvas footnote.' }).waitFor();
        assert.equal((await saved).ok(), true);
        // Changes use the same window. A pageshow triggers the normal reader refresh.
        const changePath = join(root, `${engineName}-${theme}-changes.md`);
        await writeFile(changePath, '# Changes\n\nAn original passage.\n');
        const changeGrant = await daemon.service.open(changePath);
        page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
        page.on('pageerror', error => errors.push(error.message));
        await page.goto((await daemon.launchView(changeGrant.documentId)).url);
        await page.waitForSelector('.ProseMirror');
        await page.bringToFront();
        await page.waitForFunction(() => !document.querySelector<HTMLElement>('#editor')!.inert);
        await writeFile(changePath, '# Changes\n\nA revised passage.\n');
        await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
        await page.locator('.tether-review-inserted').first().waitFor();
        await page.locator('.tether-review-inserted').first().click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Add note', exact: true }).click();
        const changeComposer = page.locator('.wm-note-popover');
        await changeComposer.locator('textarea').fill('A note on this change.');
        await changeComposer.locator('textarea').press('Meta+Enter'); await changeComposer.waitFor({ state: 'hidden' });
        assert.ok(((await daemon.service.read(changeGrant.documentId)).annotations.threads as DerivedThread[]).some(thread => thread.note.body === 'A note on this change.'));
        assert.deepEqual(errors, []);
        console.log(`PASS ${engineName} ${theme}: selection color, stable badge, submit, reopen/edit/delete, drawer edit, live acknowledgement/reply, changes and footnotes`);
        for (const context of browser.contexts()) await context.close();
      }
    } catch (error) { console.error(error); throw error; } finally { await browser.close(); }
  }
} catch (error) { console.error(error); throw error; } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
