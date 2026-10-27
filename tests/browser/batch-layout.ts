import assert from 'node:assert/strict';
import type { Locator } from 'playwright';

/** Shared reader/viewer contract: fixed top actions and unclipped card outlines. */
export async function checkBatchLayout(rail: Locator): Promise<void> {
  const bar = rail.locator('.wm-thread-batch-bar');
  await bar.waitFor({ state: 'visible' });
  await bar.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
  // Header ResizeObserver publishes the list inset on the next layout frame.
  await rail.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const layout = await rail.evaluate(node => {
    const header = node.querySelector<HTMLElement>('.wm-annotation-rail-header')!;
    const bar = node.querySelector<HTMLElement>('.wm-thread-batch-bar')!;
    const scroller = node.querySelector<HTMLElement>('.wm-annotation-rail-scroll')!;
    const preceding = bar.previousElementSibling!.getBoundingClientRect();
    return {
      top: bar.getBoundingClientRect().top, bottom: bar.getBoundingClientRect().bottom,
      precedingBottom: preceding.bottom, headerBottom: header.getBoundingClientRect().bottom,
      padding: parseFloat(getComputedStyle(scroller).paddingTop), headerHeight: header.offsetHeight,
      cards: [...node.querySelectorAll('.wm-thread-card')].map(card => {
        const style = getComputedStyle(card);
        return { clip: style.clipPath, borders: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth] };
      }),
    };
  });
  assert(layout.top >= layout.precedingBottom - 1, 'Batch actions overlap header controls');
  assert(Math.abs(layout.bottom - layout.headerBottom) < 2, 'Batch actions must end the fixed header');
  assert(layout.padding >= layout.headerHeight, 'Thread list must clear the header and batch actions');
  assert(layout.cards.length > 0);
  for (const card of layout.cards) {
    assert.equal(card.clip, 'none', 'Batch cards must not clip their outside outline or glow');
    assert(card.borders.every(width => parseFloat(width) > 0), 'All four card borders must remain');
  }
  const scroller = rail.locator('.wm-annotation-rail-scroll');
  const original = await scroller.evaluate(node => { const top = node.scrollTop; node.scrollTop += 80; return top; });
  assert(Math.abs((await bar.boundingBox())!.y - layout.top) < 2, 'Batch actions must stay fixed while threads scroll');
  await scroller.evaluate((node, top) => { node.scrollTop = top; }, original);
}
