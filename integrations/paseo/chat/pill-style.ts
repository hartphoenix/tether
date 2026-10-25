/** Mark only the host pill containing Tether's registered icon. */
export function styleComposerPillIcon(element: HTMLElement): () => void {
  const icon = element.parentElement;
  const pill = element.closest<HTMLElement>('button, [role="button"]');
  if (!icon || !pill) return () => {};
  const display = icon.style.display;
  icon.style.display = 'none';
  const mark = () => {
    if (!pill.classList.contains('tether-pill') || !pill.classList.contains('tether-pill--host')) pill.classList.add('tether-pill', 'tether-pill--host');
  };
  mark();
  // Host hover/theme renders can replace its class attribute while the icon stays mounted.
  const observer = new MutationObserver(mark);
  observer.observe(pill, { attributes: true, attributeFilter: ['class'] });
  return () => {
    observer.disconnect();
    icon.style.display = display;
    pill.classList.remove('tether-pill', 'tether-pill--host');
  };
}
