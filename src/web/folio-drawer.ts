import { createRailResize } from './rail-resize';
import { iconFolio } from "./icons";
import { mountFolio } from './folio';
import type { FolioOptions } from './folio';
import { createReconnectLoop } from './reconnect';
import { createProgress } from './progress';
import { answered, responseFailure, type ApiFailure } from './api-error';
import { describeError, DOCTOR_FIX } from '../shared/errors';
import { copyAction, serviceCommand } from './service-cause';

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
  let opened = false, dispose: (() => void) | undefined, destroyed = false;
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
    if (!dispose) {
      drawer.replaceChildren(createProgress('Loading Folio…'));
      optionsLoad.refresh();
      return;
    }
    if (opened) drawer.querySelector<HTMLElement>('.top button')?.focus({ preventScroll: true });
  };
  /** The drawer's options, asked for when it opens, on the request retry terms; a failure stays in the drawer with a retry. */
  const optionsLoad = createReconnectLoop({
    kind: () => 'request',
    run: async signal => {
      const response = await answered('api/folio-options', { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
      if (!response.ok) throw await responseFailure(response);
      const options: FolioOptions = await response.json();
      if (destroyed || !opened || dispose) return;
      dispose = mountFolio(drawer, { ...options, openBrowser, drawer: true, currentDocumentId, pageFind: false, onClose: () => { void setOpen(false); } });
      resize = createRailResize(document.documentElement, drawer, next => { width = next; return persistWidth(next); }, onError, {
        label: 'Folio width', edge: 'right', property: '--wm-folio-width', defaultWidth: 360, minWidth: 280,
        scale: () => Number(getComputedStyle(document.documentElement).getPropertyValue('--wm-ui-scale')) || 1,
        availableWidth: () => document.documentElement.clientWidth * .9,
      });
      resize.update(width);
      drawer.querySelector<HTMLElement>('.top button')?.focus({ preventScroll: true });
    },
    onError: error => {
      if (destroyed || !opened || dispose) return;
      const shown = describeError(error as ApiFailure, 'folio');
      // Unreachable: the reader around the drawer says why, when it can; the drawer waits, and loads when reopened.
      if (shown.category === 'connection') { drawer.replaceChildren(createProgress('Waiting for Tether…')); return; }
      const notice = document.createElement('p');
      notice.className = 'tether-notice';
      const doctor = serviceCommand('doctor');
      notice.textContent = [shown.message, shown.fix, ...doctor ? [DOCTOR_FIX, doctor] : []].filter(Boolean).join(' ');
      if (shown.actions.includes('retry')) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = 'Retry';
        retry.onclick = () => { drawer.replaceChildren(createProgress('Loading Folio…')); optionsLoad.wake(); };
        notice.append(' ', retry);
      }
      if (doctor) {
        const copy = copyAction(doctor), button = document.createElement('button');
        button.type = 'button'; button.textContent = copy.label; button.onclick = copy.run;
        notice.append(' ', button);
      }
      drawer.replaceChildren(notice);
    },
  });
  const toggle = () => { void setOpen(!opened); };
  const close = () => { void setOpen(false); };
  const key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !opened || event.defaultPrevented || document.querySelector('.wm-agent-menu, .wm-agent-rename') || drawer.querySelector('.open, details[open], dialog[open]')) return;
    event.preventDefault(); close();
  };
  button.addEventListener('click', toggle);
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', key);
  return { update(next?: number) { width = next; resize?.update(width); }, destroy() { destroyed = true; optionsLoad.dispose(); clearTimeout(closeTimer); disposeContents(); drawer.remove(); scrim.remove(); button.removeEventListener('click', toggle); document.removeEventListener('keydown', key); } };
}
