import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';

/** The same row geometry and batch behavior must hold in both Folio surfaces. */
export async function checkFolioLayout(page: Page, folio: Locator): Promise<void> {
  const file = folio.locator('.file').first();
  await page.mouse.move(1100, 0);
  const original = await file.evaluate(node => {
    const css = getComputedStyle(node), name = getComputedStyle(node.querySelector('.name')!);
    const path = getComputedStyle(node.querySelector('.file-path')!);
    return { height: node.getBoundingClientRect().height, scale: Number(css.getPropertyValue('--wm-ui-scale')),
      size: parseFloat(name.fontSize), line: parseFloat(name.lineHeight), weight: name.fontWeight,
      path: { display: path.display, visibility: path.visibility, direction: path.direction, overflow: path.textOverflow } };
  });
  assert(Math.abs(original.height - 54 * original.scale) < 1, 'Restore pre-makeover row height');
  assert(Math.abs(original.size - 15 * 9 / 11 * original.scale) < .1, 'Restore pre-makeover title size');
  assert(Math.abs(original.line - 20 * original.scale) < .1, 'Restore pre-makeover title line height');
  assert.equal(original.weight, '550');
  assert.deepEqual(original.path, { display: 'block', visibility: 'hidden', direction: 'rtl', overflow: 'ellipsis' });
  assert.equal(await folio.locator('.repository').count(), 0);
  assert.equal(await folio.locator('.file[title]').count(), 0, 'Rows use inline paths, not native tooltips');
  if (!await folio.evaluate(node => node.classList.contains('wm-folio-drawer'))) assert.equal(await folio.locator('.is-current').count(), 0, 'Standalone Folio has no current reader');
  const badges = folio.locator('.folio-threads');
  for (const badge of await badges.all()) {
    assert(await badge.evaluate(node => node === node.parentElement!.lastElementChild), 'Threads badge is the rightmost row control');
  }
  await file.hover();
  assert.equal(await file.locator('.file-path').evaluate(node => getComputedStyle(node).visibility), 'visible');
  assert.equal(await file.locator('.name').evaluate(node => getComputedStyle(node).transform), 'none');
  assert(Math.abs((await file.boundingBox())!.height - original.height) < 1, 'Hover paths must not resize rows');

  const agent = folio.locator('.wm-turn-agent:not([hidden]) .wm-turn-button').first();
  if (await agent.count()) {
    const caption = agent.locator('..').locator('.wm-turn-caption');
    const originalCaption = await caption.textContent();
    await caption.evaluate(node => { node.textContent = 'Long sidebar agent or path caption '.repeat(30); });
    await agent.hover();
    const pill = page.locator('.tether-pill--cursor:visible');
    const bounds = await pill.evaluate(async node => { await new Promise(requestAnimationFrame); const rect = node.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: innerWidth, height: innerHeight }; });
    assert(bounds.left >= 7 && bounds.right <= bounds.width - 7 && bounds.top >= 7 && bounds.bottom <= bounds.height - 7, `Cursor pill stays inside its view: ${JSON.stringify(bounds)}`);
    await caption.evaluate((node, text) => { node.textContent = text; }, originalCaption);
    await page.mouse.move(1100, 0);
  }

  await folio.locator('[data-folio-id="more"]').click();
  const menu = folio.locator('[data-folio-id="app-menu"]');
  await menu.getByRole('button', { name: 'Add new markdown', exact: true }).waitFor();
  const width = await menu.evaluate(node => {
    const css = getComputedStyle(node);
    const widest = Math.max(...[...node.querySelectorAll<HTMLElement>('button')].filter(button => !button.hidden).map(button => {
      const label = button.querySelector('.menu-label')!, range = document.createRange();
      range.selectNodeContents(label);
      const style = getComputedStyle(button);
      return range.getBoundingClientRect().width + button.querySelector('svg')!.getBoundingClientRect().width + parseFloat(style.gap) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    }));
    return { actual: node.getBoundingClientRect().width, expected: widest + parseFloat(css.paddingLeft) + parseFloat(css.paddingRight) + 2 * parseFloat(css.borderLeftWidth) };
  });
  assert(Math.abs(width.actual - width.expected) < 3, `Menu must fit its widest item: ${JSON.stringify(width)}`);
  await folio.locator('[data-folio-id="more"]').click();
  const bank = await folio.locator('[data-folio-id="filter-bank"]').evaluate(node => {
    const chips = [...node.querySelectorAll<HTMLElement>('.filter-pill')];
    const bottom = node.getBoundingClientRect().bottom;
    node.scrollLeft = node.scrollWidth;
    const chipBottom = Math.max(...chips.map(chip => chip.getBoundingClientRect().bottom));
    const row = node.closest('.tether-folio')!.querySelector('.file-row:not(.select-all)')!;
    return { lane: bottom - chipBottom, gap: row.getBoundingClientRect().top - chipBottom, scrolled: node.scrollLeft > 0 };
  });
  assert(bank.lane >= 16, 'The horizontal scrollbar stays below the clickable chips');
  assert(Math.abs(bank.gap - bank.lane) < 1, 'Only scrollbar clearance separates the tags and first row');
  // A narrow drawer exercises overflow; standalone Folio may fit all its chips.
  if (await folio.evaluate(node => node.classList.contains('wm-folio-drawer'))) assert(bank.scrolled);


  for (const reduced of [false, true]) {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    for (const opening of [true, false]) {
      const motion = await folio.evaluate(async root => {
        const bar = root.querySelector<HTMLElement>('[data-folio-id="batch-bar"]')!;
        const all = root.querySelector<HTMLElement>('[data-folio-id="select-all-row"]')!;
        const sample = () => ({ bar: bar.getBoundingClientRect().height, all: all.getBoundingClientRect().height, top: root.querySelector<HTMLElement>('.file')!.getBoundingClientRect().top });
        const before = sample();
        root.querySelector<HTMLButtonElement>('[data-folio-id="select"]')!.click();
        const immediate = sample(), animated = bar.getAnimations().length > 0 && all.getAnimations().length > 0;
        const frames = [];
        for (let i = 0; i < 30; i++) {
          await new Promise(requestAnimationFrame);
          frames.push(sample());
          if (!bar.getAnimations().length && !all.getAnimations().length && i > 1) break;
        }
        return { before, immediate, frames, animated, hidden: bar.hidden, allHidden: all.hidden, inert: bar.inert,
          headerBottom: root.querySelector('.top')!.getBoundingClientRect().bottom, barTop: bar.getBoundingClientRect().top };
      });
      assert.equal(motion.hidden, !opening); assert.equal(motion.allHidden, !opening); assert.equal(motion.inert, !opening);
      assert.equal(motion.animated, !reduced);
      const end = motion.frames.at(-1)!;
      if (opening) assert(Math.abs(motion.headerBottom - motion.barTop) < 1, `Batch bar sits directly below the header: ${JSON.stringify(motion)}`);
      if (reduced) assert(Math.abs(motion.immediate.top - end.top) < 1, 'Reduced motion snaps into place');
      else {
        assert(Math.abs(motion.immediate.top - motion.before.top) < 1, `Rows must not jump when batch mode toggles: ${JSON.stringify(motion)}`);
        assert(motion.frames.filter(frame => frame.bar > 1 && frame.bar < Math.max(motion.before.bar, end.bar) - 1).length >= 2);
        assert(motion.frames.filter(frame => frame.all > 1 && frame.all < Math.max(motion.before.all, end.all) - 1).length >= 2);
        for (const frame of motion.frames) assert(Math.abs((frame.top - motion.before.top) - (frame.bar - motion.before.bar + frame.all - motion.before.all)) < 2, 'Rows follow both growing controls');
      }
      if (opening) {
        const gutters = await folio.locator('.file-row').evaluateAll(rows => rows.map(row => {
          const box = row.getBoundingClientRect(), checkbox = row.querySelector('.file-check')!.getBoundingClientRect();
          const label = row.querySelector('.file-label, .select-all > span')!.getBoundingClientRect();
          return [checkbox.left - box.left, label.left - checkbox.right, checkbox.top - box.top, box.bottom - checkbox.bottom];
        }));
        for (const gaps of gutters) assert(Math.max(...gaps) - Math.min(...gaps) < 2, `Checkbox has an even square inset: ${gaps}`);
        await folio.locator('.select-all').hover();
        assert.equal(await folio.locator('.select-all').evaluate(node => getComputedStyle(node).boxShadow), 'none');
      }
    }
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
}
