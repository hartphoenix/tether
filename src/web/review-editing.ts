/** Catch intentions before node views, uploads or stored-mark commands can act. */
export function installReviewEditingGuard(root: HTMLElement, options: {
  reviewing: () => boolean;
  blocked: () => void;
  tabEditsBody?: (backwards: boolean) => boolean;
}): () => void {
  const doc = root.ownerDocument;
  const editControls = [
    '.top-bar-item', '.top-bar-heading-option', '[data-insert-code]', '[data-decrease-quote]',
    '.toolbar-item:not([data-toolbar-item="comment"])',
    '.label-wrapper:has(.checked, .unchecked)', 'input[type="checkbox"]',
    '.milkdown-code-block .language-button', '.milkdown-code-block .language-list-item',
    '.milkdown-image-block .operation-item:not(.wm-visual-comment)', '.image-resize-handle',
    '.milkdown-link-preview .link-edit-button', '.milkdown-link-preview .link-remove-button',
    '.milkdown-link-edit .confirm',
    '.milkdown-table-block .add-button', '.milkdown-table-block .button-group button',
    '.cm-search button[name="replace"], .cm-search button[name="replaceAll"]',
  ].join(',');
  const onEvent = (event: Event) => {
    if (!options.reviewing() || !(event.target instanceof Element)) return;
    const target = event.target;
    // Comment composers can be portaled into the editor's visual viewers.
    if (target.closest('.wm-comment-popover, .wm-annotation-rail, .wm-thread, .wm-comment-composer')) return;
    // Searching and go-to-line remain reading actions; replacement changes the body.
    if (target.closest('.cm-gotoLine')) return;
    if (target.closest('.cm-search') && !target.closest('button[name="replace"], button[name="replaceAll"]')
      && !(event instanceof KeyboardEvent && event.key === 'Enter' && target.matches('input[name="replace"]'))) return;
    const inBody = root.contains(target) || !!target.closest('.milkdown-link-edit .input-area');
    const control = target.closest(editControls);
    const isControl = !!control && (inBody || !!control.closest('#toolbar-controls, .milkdown-toolbar, .milkdown-link-preview, .milkdown-link-edit'));
    let editing = false;
    if (['pointerdown', 'mousedown', 'click'].includes(event.type)) editing = isControl && (event as MouseEvent).button === 0;
    else if (event instanceof KeyboardEvent) {
      const mod = event.metaKey || event.ctrlKey;
      // Option-modified letters can arrive as symbols (for example Option-X).
      const key = mod && /^(Key[A-Z]|Digit[0-9])$/.test(event.code)
        ? event.code.replace(/^(Key|Digit)/, '').toLowerCase() : event.key.toLowerCase();
      if (isControl && ['Enter', ' '].includes(event.key)) editing = true;
      else if (inBody && target.closest('.cm-content')) {
        // CodeMirror's review keymap handles its commands with exact modifiers;
        // e.g. Mod-I selects syntax there, rather than applying italic.
        editing = event.isComposing || event.key === 'Process' || (!mod && !event.altKey && event.key.length === 1);
      }
      else if (inBody && !target.closest('button, a, select, [role="button"]')) editing = event.isComposing || event.key === 'Process'
        || ['Backspace', 'Delete', 'Enter'].includes(event.key)
        || (event.key === 'Tab' && (!!target.closest('.cm-content') || !!options.tabEditsBody?.(event.shiftKey)))
        || (!mod && event.key.length === 1)
        || (mod && ['i', 'x', 'z', 'y'].includes(key))
        || (mod && event.altKey && ['0', 'c', 'x'].includes(key))
        || (event.ctrlKey && !event.metaKey && ['d', 'h', 'k', 't', 'o'].includes(key));
    } else editing = inBody; // beforeinput, composition, clipboard mutation or drop
    if (!editing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    options.blocked();
  };
  const events = ['keydown', 'beforeinput', 'compositionstart', 'paste', 'cut', 'drop', 'pointerdown', 'mousedown', 'click'];
  for (const type of events) doc.addEventListener(type, onEvent, true);
  return () => { for (const type of events) doc.removeEventListener(type, onEvent, true); };
}

/** One persistent instruction, with pulses coalesced across an input burst. */
export function createReviewEditingFeedback(bar: HTMLElement, finish: () => void) {
  const instruction = document.createElement('span');
  instruction.className = 'wm-review-editing';
  instruction.hidden = true;
  instruction.setAttribute('role', 'status');
  instruction.setAttribute('aria-live', 'polite');
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'wm-review-finish-inline';
  action.textContent = 'mark all as seen';
  action.title = 'Mark all remaining changes as seen';
  action.addEventListener('click', finish);
  bar.querySelector('.wm-review-context')!.append(instruction);
  let lastAttempt = -Infinity;
  return {
    action,
    blocked() {
      if (instruction.hidden) {
        instruction.hidden = false;
        instruction.append('Finish reviewing or ', action, ' to edit.');
      }
      const now = Date.now();
      if (now - lastAttempt > 600) {
        bar.classList.remove('wm-review-edit-pulse');
        void bar.offsetWidth;
        bar.classList.add('wm-review-edit-pulse');
      }
      lastAttempt = now;
    },
    sync(reviewing: boolean) {
      if (reviewing) return;
      instruction.hidden = true;
      instruction.replaceChildren();
      bar.classList.remove('wm-review-edit-pulse');
      lastAttempt = -Infinity;
    },
  };
}
