import { reviewNoteIconSvg } from './icon';

/** Style only the annotations pill containing Tether's registered icon. */
export function styleComposerPillIcon(element: HTMLElement): () => void {
  const icon = element.parentElement;
  const pill = element.closest<HTMLElement>('button, [role="button"]');
  if (!icon || !pill) return () => {};
  element.innerHTML = reviewNoteIconSvg;
  element.classList.add('tether-annotations-icon');
  const label = pill.getAttribute('aria-label');
  const mark = () => {
    for (const name of ['tether-pill', 'tether-pill--host', 'tether-pill--annotations']) if (!pill.classList.contains(name)) pill.classList.add(name);
    const count = icon.nextElementSibling;
    if (count && !count.classList.contains('tether-annotations-count')) count.classList.add('tether-annotations-count');
    const accessible = `${count?.textContent ?? '0'} staged annotations`;
    if (pill.getAttribute('aria-label') !== accessible) pill.setAttribute('aria-label', accessible);
  };
  mark();
  // Paseo portals TooltipContent outside the button, and focus can open it even
  // when hover events are intercepted. Hide only this pill's actual tooltip.
  const hiddenTooltips = new Map<HTMLElement, string>();
  const hideTooltip = () => {
    for (const tooltip of hiddenTooltips.keys()) if (!tooltip.isConnected) hiddenTooltips.delete(tooltip);
    if (!pill.matches(':hover, :focus-within')) return;
    for (const tooltip of document.querySelectorAll<HTMLElement>('[role="tooltip"]')) {
      if (tooltip.textContent?.trim() !== 'Annotations') continue;
      if (!hiddenTooltips.has(tooltip)) hiddenTooltips.set(tooltip, tooltip.style.display);
      tooltip.style.display = 'none';
    }
  };
  const tooltipObserver = new MutationObserver(hideTooltip);
  const watchTooltip = () => {
    tooltipObserver.observe(document.body, { childList: true, characterData: true, subtree: true });
    hideTooltip();
  };
  const stopWatching = () => { queueMicrotask(() => { if (!pill.matches(':hover, :focus-within')) tooltipObserver.disconnect(); }); };
  pill.addEventListener('pointerenter', watchTooltip);
  pill.addEventListener('focusin', watchTooltip);
  pill.addEventListener('pointerleave', stopWatching);
  pill.addEventListener('focusout', stopWatching);
  if (pill.matches(':hover, :focus-within')) watchTooltip();
  // Host renders can replace classes, label nodes and counts without remounting the icon.
  const observer = new MutationObserver(mark);
  observer.observe(pill, { attributes: true, attributeFilter: ['class', 'aria-label'], childList: true, characterData: true, subtree: true });
  return () => {
    observer.disconnect();
    tooltipObserver.disconnect();
    pill.removeEventListener('pointerenter', watchTooltip);
    pill.removeEventListener('focusin', watchTooltip);
    pill.removeEventListener('pointerleave', stopWatching);
    pill.removeEventListener('focusout', stopWatching);
    for (const [tooltip, display] of hiddenTooltips) tooltip.style.display = display;
    icon.nextElementSibling?.classList.remove('tether-annotations-count');
    element.classList.remove('tether-annotations-icon');
    element.replaceChildren();
    pill.classList.remove('tether-pill', 'tether-pill--host', 'tether-pill--annotations');
    if (label === null) pill.removeAttribute('aria-label'); else pill.setAttribute('aria-label', label);
  };
}
