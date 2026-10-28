type RailResizeOptions = {
  label?: string;
  edge?: 'left' | 'right';
  property?: string;
  defaultWidth?: number;
  minWidth?: number;
  /** Logical widths are converted to CSS pixels at the current interface scale. */
  scale?: () => number;
  availableWidth?: () => number;
};

/** Saved width is independent of the space available in this particular view. */
export function createRailResize(workspace: HTMLElement, rail: HTMLElement, persist: (width: number) => Promise<unknown>, onError: (error: unknown) => void, options: RailResizeOptions = {}) {
  const initial = options.defaultWidth ?? 300;
  const minimum = options.minWidth ?? 228;
  const scale = options.scale ?? (() => 1);
  const direction = options.edge === 'right' ? 1 : -1;
  let saved = initial;
  let displayed = initial;
  let dragging: { id: number; x: number; width: number } | undefined;
  const handle = document.createElement('div');
  handle.className = 'wm-rail-resizer';
  handle.dataset.edge = options.edge ?? 'left';
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-label', options.label ?? 'Threads width');
  handle.setAttribute('aria-orientation', 'vertical');
  const maximum = () => Math.max(minimum, Math.min(640, (options.availableWidth?.() ?? workspace.clientWidth - 320) / scale()));
  const render = (width = saved) => {
    displayed = Math.max(minimum, Math.min(maximum(), width));
    workspace.style.setProperty(options.property ?? '--wm-saved-rail-width', `${displayed * scale()}px`);
    handle.setAttribute('aria-valuemin', String(minimum));
    handle.setAttribute('aria-valuemax', String(maximum()));
    handle.setAttribute('aria-valuenow', String(Math.round(displayed)));
  };
  const commit = (width: number) => { saved = width; render(); void persist(saved).catch(onError); };
  handle.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault(); handle.focus();
    dragging = { id: event.pointerId, x: event.clientX, width: displayed };
    workspace.classList.add('is-resizing-rail');
    handle.setPointerCapture(event.pointerId);
  };
  handle.onpointermove = event => { if (dragging?.id === event.pointerId) render(dragging.width + direction * (event.clientX - dragging.x) / scale()); };
  handle.onpointerup = event => {
    if (dragging?.id !== event.pointerId) return;
    dragging = undefined; handle.releasePointerCapture(event.pointerId); commit(Math.round(displayed)); workspace.classList.remove('is-resizing-rail');
  };
  handle.onlostpointercapture = handle.onpointercancel = () => { dragging = undefined; render(); workspace.classList.remove('is-resizing-rail'); };
  handle.ondblclick = () => commit(initial);
  handle.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault(); commit(Math.max(minimum, Math.min(maximum(), displayed + direction * (event.key === 'ArrowRight' ? 16 : -16))));
  };
  rail.append(handle);
  const observer = new ResizeObserver(() => { if (!dragging) render(); });
  observer.observe(workspace); render();
  return { update(width = initial) { saved = width; if (!dragging) render(); }, destroy() { observer.disconnect(); workspace.classList.remove('is-resizing-rail'); handle.remove(); } };
}
