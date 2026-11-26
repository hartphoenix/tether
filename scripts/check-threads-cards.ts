/** Drawer/focus/expand/Go mockup scenarios against the reader's shared components. */
import assert from 'node:assert/strict';
import { checkBatchLayout } from '../tests/browser/batch-layout';
import { checkBatchMotion } from '../tests/browser/batch-motion';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, webkit, type Page } from 'playwright';
const directory = await mkdtemp('/tmp/tether-threads-cards-');
const build = await Bun.build({ entrypoints: ['./tests/browser/threads-cards-fixture.ts'], outdir: directory, target: 'browser' });
assert(build.success, 'Fixture build failed');
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === '/') return new Response('<link rel="stylesheet" href="/threads-cards-fixture.css"><div id="workspace"><main id="editor"></main><div id="annotations"></div></div><script type="module" src="/threads-cards-fixture.js"></script>', { headers: { 'content-type': 'text/html' } });
  if (!build.outputs.some(output => '/' + output.path.split('/').pop() === path)) return new Response(null, { status: 404 });
  return new Response(Bun.file(join(directory, path.slice(1))));
} });
const out = process.env.OUT_DIR;
if (out) await mkdir(out, { recursive: true });
async function settled(page: Page) { await page.waitForTimeout(300); }
try {
  for (const [engineName, engine] of [['chromium', chromium], ['webkit', webkit]] as const) {
    if (process.env.ENGINE && process.env.ENGINE !== engineName) continue;
    const browser = await engine.launch();
    try {
      for (const theme of ['tether', 'tether-dark', 'paseo-midnight', 'custom']) {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
        await page.goto(`${server.url}?theme=${theme}`);
        await page.waitForFunction(() => (window as any).ready);
        await page.evaluate(() => document.fonts.ready);
        await settled(page);
        const rail = page.locator('.wm-annotation-rail');
        const card = (id: string) => page.locator(`.wm-thread-card[data-thread-id="${id}"]`);
        // Track every frame: opening must never cause document or horizontal page scrolling.
        const motion = await page.evaluate(async () => {
          const scroller = document.querySelector('.wm-document-scroll')!;
          const before = [scrollX, scrollY, scroller.scrollTop, scroller.scrollLeft];
          document.querySelector<HTMLElement>('[data-wm-annotation-id="thread-1"]')!.click();
          const frames = [];
          for (let i = 0; i < 20; i++) {
            await new Promise(requestAnimationFrame);
            frames.push({ scroll: [scrollX, scrollY, scroller.scrollTop, scroller.scrollLeft], transform: getComputedStyle(document.querySelector('.wm-annotation-rail')!).transform });
          }
          return { before, frames };
        });
        for (const frame of motion.frames) assert.deepEqual(frame.scroll, motion.before, 'Opening moved the document');
        assert(motion.frames.some(frame => frame.transform !== 'none' && !frame.transform.endsWith(', 0, 0)')), 'Drawer must animate');
        assert.equal(await rail.getAttribute('data-open'), 'true');
        assert.equal(await page.locator('.wm-thread-popover').count(), 0);
        assert.equal(await rail.locator('.wm-thread-summary[aria-expanded="true"]').count(), 1);
        assert.equal(await card('thread-1').getAttribute('class').then(c => c!.includes('is-active')), true);
        assert.equal(await card('shared').getAttribute('class').then(c => c!.includes('is-selected')), true);
        assert.equal(await card('thread-1').evaluate(c => c.nextElementSibling?.getAttribute('data-thread-id')), 'shared');
        assert.equal(await card('thread-1').locator('.wm-thread-count').innerText(), '2');
        assert.equal(await card('thread-1').locator('.wm-thread-quote').count(), 0);
        assert.equal(await card('orphan').locator('.wm-thread-details .wm-thread-quote').count(), 1);
        assert.equal(await card('thread-1').locator('.wm-message-author[title]').count(), 2);
        assert.equal(await card('thread-1').getByRole('link', { name: 'Notes', exact: true }).getAttribute('href'), '/_tether/wikilink/notes.md%7CNotes');
        assert.equal(await card('thread-1').getByRole('link', { name: 'PDF', exact: true }).getAttribute('href'), 'report.pdf');
        assert.equal(await card('thread-1').locator('.wm-thread-body li strong').first().textContent(), 'Weight of an input class.');
        assert.equal(await card('thread-1').locator('.wm-thread-body code').textContent(), 'score');
        assert.equal(await card('thread-1').locator('.wm-inline-edit').count(), 0, 'Received human and agent messages must not offer Edit');
        assert(await card('thread-1').getByRole('button', { name: 'Resolve', exact: true }).isVisible(), 'Resolve requires focusing Reply');
        assert.equal(await card('thread-1').locator('.tether-reply.is-active').count(), 0);
        if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-grouped.png`) });
        if (out && engineName === 'chromium') await card('thread-2').screenshot({ path: join(out, `${theme}-collapsed-dot.png`), scale: 'device' });
        // Every author dot, ring included, paints inside each box that clips it.
        const clippedDots = await rail.evaluate(node => [...node.querySelectorAll<HTMLElement>('.tether-author-dot')].filter(dot => dot.checkVisibility({ visibilityProperty: true })).flatMap(dot => {
          const spread = Math.max(0, ...[...getComputedStyle(dot).boxShadow.matchAll(/(-?[\d.]+)px(?![^,]*inset)(?=\s*(?:,|$))/g)].map(match => Number(match[1])));
          const r = dot.getBoundingClientRect();
          const clipped = [];
          for (let parent = dot.parentElement; parent && parent !== node; parent = parent.parentElement) {
            if (getComputedStyle(parent).overflowX === 'visible') continue;
            const box = parent.getBoundingClientRect();
            if (r.left - spread < box.left + parent.clientLeft - 0.01 || r.right + spread > box.left + parent.clientLeft + parent.clientWidth + 0.01) clipped.push(`${dot.closest('[data-thread-id]')?.getAttribute('data-thread-id')} by ${parent.className}`);
          }
          return clipped;
        }));
        assert.deepEqual(clippedDots, [], 'Author dots must not be clipped');
        await settled(page);
        // Body clicks preserve expansion; only the top and bottom controls collapse.
        await card('thread-1').locator('.wm-thread-body').first().click();
        assert.equal(await card('thread-1').locator('.wm-thread-summary').getAttribute('aria-expanded'), 'true');
        await card('thread-1').locator('.wm-thread-collapse').focus();
        await page.keyboard.press('Enter'); await settled(page);
        assert(await card('thread-1').locator('.wm-thread-summary').evaluate(node => node === document.activeElement), 'Bottom-edge collapse restores focus to the top control');
        assert.equal(await card('thread-1').locator('.wm-thread-summary').getAttribute('aria-expanded'), 'false');
        await card('thread-1').locator('.wm-thread-summary').click(); await settled(page);
        await card('thread-1').locator('.wm-thread-summary').click(); await settled(page);
        assert.equal(await card('thread-1').locator('.wm-thread-summary').getAttribute('aria-expanded'), 'false');
        await card('thread-1').locator('.wm-thread-summary').click(); await settled(page);
        await checkBatchMotion(page, rail);
        // Escape can collapse an expanded card while the batch gutter stays visible.
        await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
        await page.keyboard.press('Escape');
        const collapse = await card('thread-1').evaluate(async node => {
          await new Promise(resolve => setTimeout(resolve, 80));
          const content = node.querySelector<HTMLElement>('.wm-thread-card-content')!;
          const details = node.querySelector<HTMLElement>('.wm-thread-details')!;
          return { bottom: node.getBoundingClientRect().bottom, clipBottom: content.getBoundingClientRect().bottom,
            detailsBottom: details.getBoundingClientRect().bottom, painted: !details.hidden,
            overflow: getComputedStyle(content).overflowY, outsideClip: getComputedStyle(node).clipPath };
        });
        assert(collapse.painted, 'Collapsing content must remain painted during the animation');
        assert(collapse.detailsBottom > collapse.clipBottom + 1, 'Probe must exercise overflowing collapsing details');
        assert(collapse.clipBottom <= collapse.bottom, 'Inner content must fit inside the animated card');
        assert.equal(collapse.overflow, 'clip');
        assert.equal(collapse.outsideClip, 'none', 'External outline and gutter must remain unclipped');
        await settled(page);
        await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
        await card('thread-1').locator('.wm-thread-summary').click(); await settled(page);
        // Expand a different card and observe the exiting content through the height animation.
        const expansion = await page.evaluate(async () => {
          const old = document.querySelector<HTMLElement>('[data-thread-id="thread-1"]')!;
          const next = document.querySelector<HTMLElement>('[data-thread-id="thread-7"]')!;
          const before = old.getBoundingClientRect().height;
          next.querySelector<HTMLButtonElement>('.wm-thread-summary')!.click();
          await new Promise(resolve => setTimeout(resolve, 60));
          return { before, during: old.getBoundingClientRect().height, painted: !old.querySelector<HTMLElement>('.wm-thread-details')!.hidden, nextTop: next.getBoundingClientRect().top };
        });
        assert(expansion.painted, 'Collapsing content disappeared before animation completed');
        assert(expansion.during < expansion.before, 'Card must animate its height');
        await settled(page);
        const aligned = await card('thread-7').evaluate(c => ({ top: c.getBoundingClientRect().top, header: document.querySelector('.wm-annotation-rail-header')!.getBoundingClientRect().bottom }));
        assert(Math.abs(aligned.top - aligned.header - 12) < 2, `Last card alignment: ${JSON.stringify(aligned)}`);
        assert.equal(await rail.locator('.wm-thread-summary[aria-expanded="true"]').count(), 1);
        // Pointer hints never occupy a static slot, and shortcut submission retains one target.
        const reply = card('thread-7').locator('.wm-annotation-reply-form');
        assert.equal(await reply.locator('.tether-pill--hint').count(), 0);
        await page.evaluate(() => document.documentElement.style.setProperty('--wm-comment-text-size', '22px'));
        assert.equal(await reply.locator('textarea').evaluate(node => getComputedStyle(node).fontSize), '22px');
        await page.evaluate(() => document.documentElement.style.removeProperty('--wm-comment-text-size'));
        await reply.locator('textarea').fill('A reply sent with the shortcut.'); await settled(page);
        await reply.getByRole('button', { name: 'Reply', exact: true }).hover();
        const hint = page.locator('.tether-pill--hint');
        await hint.waitFor({ state: 'visible' }); assert.equal(await hint.innerText(), '⌘↵');
        await page.mouse.move(600, 300); assert.equal(await hint.count(), 0);
        await reply.locator('textarea').press('Meta+Enter'); await settled(page);
        assert.equal(await rail.locator('.wm-thread-card.is-selected').count(), 0);
        await card('thread-7').locator('.wm-thread-summary').click(); await settled(page);
        assert.equal(await card('thread-7').locator('.wm-thread-body').last().innerText(), 'A reply sent with the shortcut.');
        // Shared author dot and signature both lead to the same agent menu.
        await card('thread-7').locator('.wm-message-author[data-author-id="agent"] .tether-author-dot').click({ button: 'right' });
        assert.equal(await page.evaluate(() => (window as any).menuOpened), true);
        if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-drawer.png`) });
        // A short desktop window keeps every Go control visible and reserves list clearance.
        await page.setViewportSize({ width: 1440, height: 420 }); await settled(page);
        const go = await page.locator('.wm-turn-button:visible').evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
        assert.equal(go.length, 3); assert(go.every(Boolean), 'Go stack escapes short window');
        assert(await rail.locator('.wm-annotation-rail-content').evaluate(node => parseFloat(getComputedStyle(node).paddingBottom) >= document.querySelector('.wm-turn-stack')!.getBoundingClientRect().height));
        const stack = rail.locator('.wm-turn-stack');
        const bottomBeforeBatch = await stack.evaluate(node => node.getBoundingClientRect().bottom);
        await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
        await checkBatchLayout(rail);
        assert(Math.abs(await stack.evaluate(node => node.getBoundingClientRect().bottom) - bottomBeforeBatch) < 1, 'Top batch bar must not lift Go from the bottom');
        assert(await rail.locator('.wm-annotation-rail-content').evaluate(node => parseFloat(getComputedStyle(node).paddingBottom) >= node.closest('aside')!.querySelector('.wm-turn-stack')!.getBoundingClientRect().height), 'List must still clear the Go stack in batch mode');
        await rail.getByRole('button', { name: 'Select threads', exact: true }).click();
        await page.locator('.wm-turn-button:visible').first().click();
        assert.equal(await page.locator('.wm-turn-agent[data-state="underway"]').count(), 1);
        if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-short-go.png`) });
        // The floating Comment window uses the same pointer-only hint.
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.evaluate(() => (window as any).audit.comment()); await settled(page);
        const composer = page.locator('.wm-comment-popover');
        assert.equal(await composer.locator('.tether-pill--hint').count(), 0);
        await composer.getByRole('button', { name: 'Comment', exact: true }).hover();
        await page.locator('.tether-pill--hint').waitFor({ state: 'visible' });
        await page.mouse.move(100, 100);
        assert.equal(await page.locator('.tether-pill--hint').count(), 0);
        await composer.getByRole('button', { name: 'Cancel', exact: true }).click();
        // Resolve and Reopen stay available without opening the compact reply field.
        await page.evaluate(() => (window as any).audit.annotations.openThread('thread-0'));
        await card('thread-0').getByRole('button', { name: 'Resolve', exact: true }).click();
        await page.getByRole('button', { name: 'Filter threads', exact: true }).click();
        await page.getByRole('button', { name: 'All', exact: true }).click();
        await card('thread-0').locator('.wm-thread-summary').click();
        assert.equal(await card('thread-0').locator('.tether-reply.is-active').count(), 0);
        await card('thread-0').getByRole('button', { name: 'Reopen', exact: true }).click();
        assert(!await card('thread-0').evaluate(node => node.classList.contains('is-resolved')));
        // The first opening can narrow and reflow the document. Follow the clicked
        // passage vertically instead of requiring an unchanged scrollTop.
        for (const scale of [1, 1.25]) {
          await page.setViewportSize({ width: 800, height: 900 });
          await page.goto(`${server.url}?theme=${theme}&reflow=1`); await page.waitForFunction(() => (window as any).ready);
          await page.evaluate(scale => (window as any).audit.canvas.setScale(scale, { preserveScroll: false }), scale);
          await settled(page);
          await page.evaluate(() => {
            const highlight = document.querySelector('[data-wm-annotation-id="thread-7"]')!;
            document.querySelector('.wm-document-scroll')!.scrollTop += highlight.getBoundingClientRect().top - 280;
          });
          await settled(page);
          const reflow = await page.evaluate(async () => {
            const scroller = document.querySelector('.wm-document-scroll')!;
            const highlight = () => document.querySelector<HTMLElement>('[data-wm-annotation-id="thread-7"]')!;
            const before = { top: highlight().getBoundingClientRect().top, scrollTop: scroller.scrollTop, left: scroller.scrollLeft, x: scrollX, y: scrollY };
            highlight().click();
            const frames = [];
            const until = performance.now() + 400;
            while (performance.now() < until) {
              await new Promise(requestAnimationFrame);
              frames.push({ top: highlight().getBoundingClientRect().top, scrollTop: scroller.scrollTop, left: scroller.scrollLeft, x: scrollX, y: scrollY });
            }
            return { before, frames };
          });
          const after = reflow.frames.at(-1)!;
          assert(after.scrollTop > reflow.before.scrollTop + 20, `Fixture must reflow at scale ${scale}: ${JSON.stringify(reflow)}`);
          assert(Math.abs(after.top - reflow.before.top) < 2, `Clicked passage moved at scale ${scale}: ${JSON.stringify(reflow)}`);
          assert(after.top > 44 && after.top < 900, 'Clicked passage left the viewport');
          for (const frame of reflow.frames) assert.deepEqual([frame.left, frame.x, frame.y], [reflow.before.left, reflow.before.x, reflow.before.y], 'Opening moved sideways or scrolled the window');
        }
        // Reduced motion performs the same transition without animations.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.evaluate(() => (window as any).audit.annotations.openThread('thread-0'));
        assert.equal(await rail.evaluate(node => node.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length), 0);
        // Inline edit uses the ordinary comment field's shared skin and text-size preference.
        await page.evaluate(() => document.documentElement.style.setProperty('--wm-comment-text-size', '19px'));
        await page.evaluate(() => (window as any).audit.comment());
        const raw = '**Raw source** with [[notes.md|Notes]].';
        await composer.locator('textarea').fill(raw);
        const commentSkin = await composer.locator('textarea').evaluate(node => {
          const css = getComputedStyle(node);
          return [css.color, css.backgroundColor, css.fontSize, css.fontFamily, css.lineHeight, css.borderColor, css.outlineStyle];
        });
        await composer.getByRole('button', { name: 'Comment', exact: true }).click();
        await page.evaluate(() => (window as any).audit.annotations.openThread('new-comment'));
        await card('new-comment').getByRole('button', { name: 'Edit comment', exact: true }).click();
        assert.equal(await card('new-comment').getByRole('textbox', { name: 'Edit comment text', exact: true }).inputValue(), raw);
        const editedSkin = await card('new-comment').getByRole('textbox', { name: 'Edit comment text', exact: true }).evaluate(node => {
          const css = getComputedStyle(node);
          return [css.color, css.backgroundColor, css.fontSize, css.fontFamily, css.lineHeight, css.borderColor, css.outlineStyle];
        });
        assert.deepEqual(editedSkin, commentSkin, 'Inline editing matches the shared comment window');
        assert.equal(editedSkin[2], '19px');
        if (out && engineName === 'chromium') await page.screenshot({ path: join(out, `${theme}-inline-edit.png`) });
        await page.evaluate(() => document.documentElement.style.removeProperty('--wm-comment-text-size'));
        await card('new-comment').getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal(await card('new-comment').locator('strong').textContent(), 'Raw source');
        assert.equal(await card('new-comment').getByRole('link', { name: 'Notes', exact: true }).getAttribute('href'), '/_tether/wikilink/notes.md%7CNotes');
        assert.deepEqual(errors, []);
        console.log(`PASS ${engineName} ${theme}: drawer, focus, grouping, expansion, reply hint, Go`);
        await page.close();
      }
    } finally { await browser.close(); }
  }
} finally { server.stop(true); await rm(directory, { recursive: true, force: true }); }
