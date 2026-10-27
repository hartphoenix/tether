/** CSS is the source of motion timings; isolated consumers without the sheet do not animate. */
export function componentMotion(node: HTMLElement, kind: 'drawer' | 'card' | 'scroll' | 'menu'): KeyframeAnimationOptions {
  const win = node.ownerDocument.defaultView!;
  const css = win.getComputedStyle(node);
  const time = css.getPropertyValue(`--tether-${kind}-duration`).trim();
  const duration = win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : (parseFloat(time) || 0) * (time.endsWith('ms') ? 1 : 1000);
  return { duration, easing: css.getPropertyValue('--tether-ease').trim() || 'ease-out' };
}

/** Grow or clip a natural-height inner row; reversals continue from the painted height. */
export function createHeightDisclosure(node: HTMLElement) {
  let shown = !node.hidden;
  let animation: Animation | undefined;
  return {
    set(on: boolean, update?: () => void) {
      if (shown === on) { update?.(); return; }
      const from = node.getBoundingClientRect().height;
      animation?.cancel();
      animation = undefined;
      shown = on;
      node.inert = !on;
      node.hidden = false;
      update?.();
      const to = on ? node.scrollHeight : 0;
      const motion = componentMotion(node, 'card');
      if (!node.animate || !Number(motion.duration) || Math.abs(from - to) < 1) {
        node.hidden = !on;
        return;
      }
      const current = node.animate([{ height: `${from}px` }, { height: `${to}px` }], motion);
      animation = current;
      current.onfinish = () => {
        if (animation !== current) return;
        animation = undefined;
        node.hidden = !shown;
      };
    },
    dispose() { animation?.cancel(); },
  };
}

/** Interruptible scrolling shared by review navigation and thread motion. */
export function smoothScroll(node: HTMLElement, top: number, left = node.scrollLeft): () => void {
  const win = node.ownerDocument.defaultView!;
  node.dispatchEvent(new Event('wm-stop-scroll'));
  const duration = Number(componentMotion(node, 'scroll').duration);
  const startTop = node.scrollTop, startLeft = node.scrollLeft, start = performance.now();
  let frame = 0;
  const stop = () => {
    win.cancelAnimationFrame(frame);
    for (const event of ['wheel', 'touchstart', 'wm-stop-scroll']) node.removeEventListener(event, stop);
  };
  for (const event of ['wheel', 'touchstart', 'wm-stop-scroll']) node.addEventListener(event, stop, { passive: true });
  const tick = () => {
    const t = !duration || win.matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(1, (performance.now() - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    node.scrollTo({ top: startTop + (top - startTop) * eased, left: startLeft + (left - startLeft) * eased, behavior: 'instant' });
    if (t < 1) frame = win.requestAnimationFrame(tick); else stop();
  };
  tick();
  return stop;
}

/** Observe only the mounting surface when a page contains several modules. */
export function installMenuMotion(doc: Document, root: HTMLElement = doc.body): () => void {
  const win = doc.defaultView!;
  const selector = '.wm-theme-menu,.wm-zoom-menu,.wm-file-menu,.wm-comment-popover,.wm-tool-overflow-menu,.top-bar-heading-dropdown,.language-picker,.organization-panel,[data-folio-id="row-menu"],[data-folio-id="app-menu"]';
  const visible = new WeakSet<Element>();
  const animations = new Map<Element, Animation>();
  const scan = () => {
    for (const [node, animation] of animations) if (!node.isConnected) { animation.cancel(); animations.delete(node); }
    for (const menu of root.querySelectorAll<HTMLElement>(selector)) {
      if (!menu.getClientRects().length || menu.closest('[hidden]')) { visible.delete(menu); continue; }
      if (visible.has(menu)) continue;
      visible.add(menu);
      if (win.matchMedia('(prefers-reduced-motion: reduce)').matches || !menu.animate) continue;
      const trigger = menu.dataset.folioId === 'app-menu' ? root.querySelector('[data-folio-id="more"]') : menu.previousElementSibling ?? menu.parentElement;
      const box = menu.getBoundingClientRect(), origin = trigger?.getBoundingClientRect();
      menu.style.transformOrigin = menu.dataset.wmMenuOrigin ?? `${origin && origin.left > box.left + box.width / 2 ? 'right' : 'left'} ${origin && origin.top > box.top ? 'bottom' : 'top'}`;
      animations.get(menu)?.cancel();
      // Individual scale leaves a positioning transform intact.
      const animation = menu.animate([{ opacity: 0, scale: '.94 .85' }, { opacity: 1, scale: '1' }], componentMotion(menu, 'menu'));
      animations.set(menu, animation);
      animation.onfinish = () => animations.delete(menu);
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'open', 'data-show', 'class'] });
  scan();
  return () => { observer.disconnect(); for (const animation of animations.values()) animation.cancel(); };
}
