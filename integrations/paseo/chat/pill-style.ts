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
  // The SDK has no tooltip opt-out. Suppress only this pill's hover triggers;
  // CSS :hover, focus, keyboard activation and the host popover remain available.
  const stopHover = (event: Event) => event.stopImmediatePropagation();
  const events = ['pointerover', 'mouseover', 'pointerenter', 'mouseenter'];
  for (const event of events) pill.addEventListener(event, stopHover, true);
  // Host renders can replace classes, label nodes and counts without remounting the icon.
  const observer = new MutationObserver(mark);
  observer.observe(pill, { attributes: true, attributeFilter: ['class', 'aria-label'], childList: true, characterData: true, subtree: true });
  return () => {
    observer.disconnect();
    for (const event of events) pill.removeEventListener(event, stopHover, true);
    icon.nextElementSibling?.classList.remove('tether-annotations-count');
    element.classList.remove('tether-annotations-icon');
    element.replaceChildren();
    pill.classList.remove('tether-pill', 'tether-pill--host', 'tether-pill--annotations');
    if (label === null) pill.removeAttribute('aria-label'); else pill.setAttribute('aria-label', label);
  };
}
