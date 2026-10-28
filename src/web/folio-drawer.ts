import { createRailResize } from './rail-resize';
import { iconFolio } from "./icons";
import { mountFolio } from './folio';
import type { FolioOptions } from './folio';

/** The reader supplies only placement; all Folio behavior lives in mountFolio. */
export function mountFolioDrawer(button: HTMLButtonElement, openBrowser: (url: string) => void, currentDocumentId: string | undefined, persistWidth: (width: number) => Promise<unknown>, onError: (error: unknown) => void) {
  button.innerHTML = iconFolio;
  button.hidden = false;
  const drawer = document.createElement('aside');
  drawer.id = 'folio-drawer';
  drawer.className = 'wm-folio-drawer tether-drawer';
  drawer.setAttribute('aria-label', 'Folio');
  drawer.inert = true;
  const scrim = document.createElement('div');
  scrim.className = 'wm-folio-scrim';
  document.body.append(scrim, drawer);
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let opened = false, dispose: (() => void) | undefined, loading = false, destroyed = false;
  let width: number | undefined;
  let resize: ReturnType<typeof createRailResize> | undefined;
  const disposeContents = () => { resize?.destroy(); resize = undefined; dispose?.(); dispose = undefined; };
  const setOpen = async (next: boolean) => {
    clearTimeout(closeTimer);
    opened = next;
    drawer.classList.toggle('is-open', next);
    scrim.classList.toggle('is-open', next);
    drawer.inert = !next;
    button.setAttribute('aria-expanded', String(next));
    button.classList.toggle('is-active', next);
    if (!next) {
      document.querySelector('.wm-agent-menu, .wm-agent-rename')?.dispatchEvent(new Event('dismiss'));
      closeTimer = setTimeout(disposeContents, 200);
      button.focus({ preventScroll: true }); return;
    }
    if (!dispose && !loading) {
      loading = true;
      drawer.textContent = 'Loading Folio…';
      try {
        const response = await fetch('api/folio-options');
        if (!response.ok) throw new Error('Cannot load Folio. Close and reopen to retry.');
        const options: FolioOptions = await response.json();
        if (destroyed || !opened) return;
        dispose = mountFolio(drawer, { ...options, openBrowser, drawer: true, currentDocumentId, pageFind: false, onClose: () => { void setOpen(false); } });
        resize = createRailResize(document.documentElement, drawer, next => { width = next; return persistWidth(next); }, onError, {
          label: 'Folio width', edge: 'right', property: '--wm-folio-width', defaultWidth: 360, minWidth: 280,
          scale: () => Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) || 1,
          availableWidth: () => document.documentElement.clientWidth * .9,
        });
        resize.update(width);
      } catch (error) { drawer.textContent = (error as Error).message; }
      finally { loading = false; }
    }
    if (opened) drawer.querySelector<HTMLElement>('.top button')?.focus({ preventScroll: true });
  };
  const toggle = () => { void setOpen(!opened); };
  const close = () => { void setOpen(false); };
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !opened || event.defaultPrevented || document.querySelector('.wm-agent-menu, .wm-agent-rename') || drawer.querySelector('.open, details[open], dialog[open]')) return;
    event.preventDefault(); close();
  };
  button.addEventListener('click', toggle);
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', key);
  return { update(next?: number) { width = next; resize?.update(width); }, destroy() { destroyed = true; clearTimeout(closeTimer); disposeContents(); drawer.remove(); scrim.remove(); button.removeEventListener('click', toggle); document.removeEventListener('keydown', key); } };
}
