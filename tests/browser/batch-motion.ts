import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright';

/** Both drawers share an interruptible height animation and the same reduced-motion path. */
export async function checkBatchMotion(page: Page, rail: Locator): Promise<void> {
  const scroller = rail.locator('.wm-annotation-rail-scroll');
  const scrollTop = await scroller.evaluate(node => { const top = node.scrollTop; node.scrollTop = 0; return top; });
  for (const reduced of [false, true]) {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
    for (const opening of [true, false]) {
      const motion = await rail.evaluate(async node => {
        const bar = node.querySelector<HTMLElement>('.wm-thread-batch-bar')!;
        const card = node.querySelector<HTMLElement>('.wm-thread-card')!;
        const toggle = node.querySelector<HTMLButtonElement>('button[aria-label="Select threads"]')!;
        const sample = () => ({ height: bar.getBoundingClientRect().height, top: card.getBoundingClientRect().top,
          painted: !bar.hidden, clipped: getComputedStyle(bar).overflowY === 'clip', inert: bar.inert });
        const before = sample();
        toggle.click();
        const immediate = sample(), animations = bar.getAnimations();
        const frames = [];
        for (let i = 0; i < 30; i++) {
          await new Promise(requestAnimationFrame);
          // Sample after ResizeObserver has propagated the header inset to the cards.
          await new Promise(resolve => setTimeout(resolve, 0));
          frames.push(sample());
          if (!bar.getAnimations().length && i > 1) break;
        }
        return { before, immediate, frames, animated: animations.length > 0, pressed: toggle.getAttribute('aria-pressed') };
      });
      assert.equal(motion.pressed, String(opening));
      const end = motion.frames.at(-1)!;
      assert.equal(end.painted, opening);
      assert.equal(motion.animated, !reduced);
      const travel = end.top - motion.before.top;
      assert(opening ? travel > 20 : travel < -20, 'Cards must move with the batch bar');
      if (reduced) {
        assert.equal(motion.immediate.painted, opening);
        assert(Math.abs(motion.immediate.height - end.height) < 1, 'Reduced motion must snap to its final height');
      } else {
        assert(Math.abs(motion.immediate.height - motion.before.height) < 1, 'Bar must not jump at the toggle');
        assert(Math.abs(motion.immediate.top - motion.before.top) < 1, 'Cards must not jump at the toggle');
        const mid = motion.frames.filter(frame => frame.height > 1 && frame.height < Math.max(end.height, motion.before.height) - 1);
        assert(mid.length >= 2, 'Batch height must interpolate over multiple frames');
        assert(mid.every(frame => frame.painted && frame.clipped && frame.inert === !opening), 'Exiting controls remain painted, clipped and inert');
        assert(mid.some(frame => Math.abs(frame.top - motion.before.top) > 1 && Math.abs(frame.top - end.top) > 1), 'Cards must slide through intermediate positions');
        for (const frame of motion.frames) {
          assert(Math.abs((frame.top - motion.before.top) - (frame.height - motion.before.height)) < 2, 'Cards must follow the animated bar height without a jump');
        }
      }
    }
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const reversals = await rail.evaluate(async node => {
    const bar = node.querySelector<HTMLElement>('.wm-thread-batch-bar')!;
    const toggle = node.querySelector<HTMLButtonElement>('button[aria-label="Select threads"]')!;
    const samples = [];
    toggle.click();
    for (let i = 0; i < 2; i++) {
      const animation = bar.getAnimations()[0]!;
      animation.pause();
      animation.currentTime = Number(animation.effect!.getTiming().duration) / 2;
      const before = bar.getBoundingClientRect().height;
      toggle.click();
      samples.push({ before, after: bar.getBoundingClientRect().height });
    }
    await Promise.all(bar.getAnimations().map(animation => animation.finished));
    toggle.click();
    await Promise.all(bar.getAnimations().map(animation => animation.finished));
    return samples;
  });
  for (const { before, after } of reversals) assert(Math.abs(before - after) < 1, 'Reversing a batch animation must continue from its current height');
  await scroller.evaluate((node, top) => { node.scrollTop = top; }, scrollTop);
}
