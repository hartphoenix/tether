import type { IdentityLookup } from './identities';

function dismissAgentOverlay(): void {
  document.querySelector<HTMLElement>('.wm-agent-menu, .wm-agent-rename')?.dispatchEvent(new Event('dismiss'));
}

/** Go-button actions, including keyboard context-menu access. */
export function openAgentMenu(options: {
  x: number; y: number; rename(): void; takeover?: () => Promise<void>; add(): Promise<void>; notice(message: string): void;
}): void {
  dismissAgentOverlay();
  const origin = document.activeElement as HTMLElement | null;
  const menu = document.createElement('div');
  menu.className = 'wm-agent-menu tether-menu tether-menu--list';
  menu.setAttribute('role', 'menu');
  const close = (restoreFocus = true) => {
    menu.remove();
    if (restoreFocus && origin?.isConnected) origin.focus();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', keyboard, true);
  };
  const outside = (event: Event) => { if (!menu.contains(event.target as Node)) close(false); };
  const keyboard = (event: KeyboardEvent) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
      close();
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const buttons = Array.from(menu.querySelectorAll('button'));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }
  };
  for (const [label, action] of [
    ['Rename agent…', options.rename],
    ['Copy role takeover prompt', options.takeover],
    ['Add another agent', options.add],
  ] as const) {
    if (!action) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.textContent = label;
    button.onclick = () => {
      close();
      try { void Promise.resolve(action()).catch(error => options.notice((error as Error).message)); }
      catch (error) { options.notice((error as Error).message); }
    };
    menu.append(button);
  }
  menu.addEventListener('dismiss', () => close(false));
  document.body.append(menu);
  menu.style.left = `${Math.max(8, Math.min(options.x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(options.y, innerHeight - menu.offsetHeight - 8))}px`;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', keyboard, true);
  menu.querySelector('button')?.focus();
}

/**
 * Inline rename form opened by the agent menu. A small
 * form instead of `prompt()`, which embedded webviews don't support.
 */
export function openAgentRename(options: { x: number; y: number; name: string; save: (name: string) => Promise<void> }): HTMLFormElement {
  dismissAgentOverlay();
  const origin = document.activeElement as HTMLElement | null;
  const form = document.createElement('form');
  form.className = 'wm-agent-rename tether-menu tether-menu--rename';
  form.setAttribute('aria-label', `Rename ${options.name}`);
  const input = document.createElement('input');
  input.type = 'text';
  input.value = options.name;
  input.maxLength = 80;
  input.setAttribute('aria-label', 'Agent name');
  const error = document.createElement('p');
  error.className = 'wm-agent-rename-error tether-menu-error';
  error.hidden = true;
  form.append(input, error);
  const close = (restoreFocus = true) => { form.remove(); document.removeEventListener('pointerdown', outside, true); if (restoreFocus && origin?.isConnected) origin.focus(); };
  form.addEventListener('dismiss', () => close(false));
  const outside = (event: PointerEvent) => { if (!form.contains(event.target as Node)) close(false); };
  form.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name || name === options.name) { close(); return; }
    input.disabled = true;
    options.save(name).then(() => close(), (reason: unknown) => {
      input.disabled = false;
      error.textContent = reason instanceof Error ? reason.message : 'The agent could not be renamed.';
      error.hidden = false;
      input.focus();
    });
  });
  document.body.append(form);
  const width = form.offsetWidth, height = form.offsetHeight;
  form.style.left = `${Math.max(8, Math.min(options.x, innerWidth - width - 8))}px`;
  form.style.top = `${Math.max(8, Math.min(options.y, innerHeight - height - 8))}px`;
  document.addEventListener('pointerdown', outside, true);
  input.focus();
  input.select();
  return form;
}

/** The same context gesture on signatures, Go controls and future Folio dots. */
export function bindAgentMenu(element: HTMLElement, open: (x: number, y: number) => void): void {
  if (!element.matches('button, input, a[href]')) element.tabIndex = 0;
  element.setAttribute('aria-haspopup', 'menu');
  element.dataset.agentMenuTrigger = 'true';
  element.addEventListener('contextmenu', event => {
    event.preventDefault(); event.stopPropagation();
    element.focus();
    const rect = element.getBoundingClientRect();
    open(event.clientX || rect.left, event.clientY || rect.bottom);
  });
  element.addEventListener('keydown', event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault(); event.stopPropagation();
    const rect = element.getBoundingClientRect();
    open(rect.left, rect.bottom);
  });
}

export type AgentPromptRequest = { documentId?: string; agentId?: string; additional?: boolean };

/** Start clipboard access in the user gesture, before awaiting the daemon (WebKit/webviews). */
export async function copyAgentPrompt(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(value => new Blob([value], { type: 'text/plain' })) })]);
  } else await navigator.clipboard.writeText(await text);
}

/** A row passes its document ID; omitted IDs use the reader's current document. */
export function createAgentMenu(options: {
  identity: IdentityLookup;
  hasGo: (agentId: string, documentId?: string) => boolean;
  saveName: (id: string, name: string) => Promise<void>;
  prompt: (request: AgentPromptRequest) => Promise<string>;
  notice: (message: string) => void;
}) {
  const copyAssignment = async (request: AgentPromptRequest = {}) => {
    await copyAgentPrompt(options.prompt(request));
    options.notice(request.additional ? 'New agent assignment prompt copied.' : request.agentId ? 'Role takeover prompt copied.' : 'Agent assignment prompt copied.');
  };
  return {
    copyAssignment,
    open(id: string, x: number, y: number, documentId?: string) {
      const identity = options.identity(id);
      if (identity?.kind !== 'agent') return;
      openAgentMenu({ x, y,
        rename: () => openAgentRename({ x, y, name: identity.name, save: name => options.saveName(id, name) }),
        takeover: options.hasGo(id, documentId) ? () => copyAssignment({ documentId, agentId: id }) : undefined,
        add: () => copyAssignment({ documentId, additional: true }),
        notice: options.notice,
      });
    },
  };
}
