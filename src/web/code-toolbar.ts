import { Plugin } from '@milkdown/kit/prose/state';
import { $prose } from '@milkdown/kit/utils';
import { bindCursorPill } from './cursor-pill';

/** Milkdown owns these controls and changes their labels when language/preview changes. */
export const codeToolbar = $prose(() => new Plugin({
  view: view => {
    const pills = new WeakMap<HTMLButtonElement, HTMLElement>();
    const sync = () => {
      for (const button of view.dom.querySelectorAll<HTMLButtonElement>(
        '.milkdown-code-block .tools :is(.language-button, .tools-button-group > button)',
      )) {
        // Keep vendor text in place for reactive updates; the shared skin hides it.
        const content = button.cloneNode(true) as HTMLElement;
        content.querySelectorAll('.tether-pill').forEach(pill => pill.remove());
        const text = content.textContent?.trim() ?? '';
        const label = button.matches('.language-button') ? `Language: ${text}`
          : button.matches('.wm-diagram-expand') ? 'Expand diagram' : text;
        button.setAttribute('aria-label', label);
        button.classList.add('tether-tool-button');
        let pill = pills.get(button);
        if (!pill) {
          pill = document.createElement('span');
          bindCursorPill(button, pill, { focus: true });
          pills.set(button, pill);
        }
        if (pill.textContent !== label) pill.textContent = label;
      }
    };
    const observer = new MutationObserver(sync);
    observer.observe(view.dom, { childList: true, characterData: true, subtree: true });
    sync();
    return { destroy: () => observer.disconnect() };
  },
}));
