import type { AgentChoices } from "../server/agent-reach";
import type { TurnAgent } from "./turn-button";
import { turnWaitStatus } from "./turn-button";
import { identityColor, type IdentityLookup } from './identities';
import { turnIcon } from './turn-icons';
import { agentChatSvg, iconSvg } from './icons';

export function dismissAgentOverlay(): void {
  document.querySelector<HTMLElement>('.wm-agent-menu, .wm-agent-rename')?.dispatchEvent(new Event('dismiss'));
}

/** A rename can rebuild a card's summary; keep its replacement keyboard-accessible. */
function focusReturn(origin: HTMLElement | null): () => void {
  const card = origin?.closest('[data-thread-id]');
  const className = origin?.className, authorId = origin?.dataset.authorId;
  return () => {
    const target = origin?.isConnected ? origin : [...(card?.querySelectorAll<HTMLElement>('[data-author-id]') ?? [])]
      .find(element => element.className === className && element.dataset.authorId === authorId);
    if (target?.isConnected) target.focus({ preventScroll: true });
  };
}

/** Keep overlays inside their invoking modal's top layer and dispose them with it. */
function mountAgentOverlay(overlay: HTMLElement, origin: HTMLElement | null, dismiss: () => void): () => void {
  const dialog = origin?.closest<HTMLDialogElement>('dialog[open]');
  (dialog ?? document.body).append(overlay);
  if (!dialog) return () => {};
  const observer = new MutationObserver(() => {
    if (!dialog.isConnected || !dialog.open) dismiss();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  observer.observe(dialog, { attributes: true, attributeFilter: ['open'] });
  dialog.addEventListener('close', dismiss);
  return () => { observer.disconnect(); dialog.removeEventListener('close', dismiss); };
}

/** Go-button actions, including keyboard context-menu access. */
export function openAgentMenu(options: {
  x: number; y: number; rename?: () => void; takeover?: () => Promise<void>; add?: () => Promise<void>; remove?: () => Promise<void>;
  /** Shown disabled, with this reason, when the role exists but cannot be taken over. */
  takeoverUnavailable?: string;
  go?: { send(): Promise<void>; cancel?: () => Promise<void>; identity: NonNullable<ReturnType<IdentityLookup>>; disabled?: boolean; doubleClickHint?: boolean; status?: string };
  choices?: { label: string; action?: () => void | Promise<void>; disabled?: boolean }[]; notice(message: string): void;
  chat?: { available(): Promise<boolean>; open(): Promise<void> };
}): void {
  dismissAgentOverlay();
  const origin = document.activeElement as HTMLElement | null;
  const returnFocus = focusReturn(origin);
  const menu = document.createElement('div');
  menu.className = 'wm-agent-menu tether-menu tether-menu--list' + (options.choices ? ' wm-agent-menu--choices' : '');
  menu.setAttribute('role', 'menu');
  if (options.go?.status) {
    const heading = document.createElement('div');
    heading.className = 'tether-menu-heading';
    heading.textContent = options.go.status;
    menu.append(heading);
  }
  let closed = false;
  const close = (restoreFocus = true) => {
    if (closed) return;
    closed = true;
    unmount();
    menu.remove();
    if (restoreFocus) returnFocus();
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
      const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not([hidden]):not(:disabled)'));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]?.focus();
    }
  };
  for (const { label, action, disabled } of options.choices ?? ([
    [options.go?.cancel ? 'Cancel queued turn' : 'Go', options.go?.cancel ?? options.go?.send],
    ['Go to agent chat', options.chat?.open],
    ['Add another agent', options.add],
    ['Rename agent…', options.rename],
    ['Remove agent', options.remove],
    ['Copy role takeover prompt', options.takeover],
  ] as const).filter(([label, action]) => action || (label === 'Copy role takeover prompt' && options.takeoverUnavailable)).map(([label, action]) => ({ label, action: action ?? (() => {}), disabled: (label === 'Go' && options.go?.disabled === true) || (label === 'Copy role takeover prompt' && !action) }))) {
    if (!action) {
      const heading = document.createElement('div'); heading.className = 'tether-menu-heading'; heading.textContent = label; menu.append(heading); continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = disabled === true;
    button.setAttribute('role', 'menuitem');
    button.textContent = label;
    if (!options.choices && label === 'Copy role takeover prompt' && options.takeoverUnavailable && disabled) button.title = options.takeoverUnavailable;
    if (!options.choices && label === 'Go') {
      button.setAttribute('aria-label', 'Go');
      const badge = document.createElement('span');
      badge.className = 'tether-go tether-agent-menu-badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.style.setProperty('--wm-agent-color', identityColor(options.go!.identity) ?? 'var(--tether-muted)');
      badge.innerHTML = turnIcon(options.go!.identity.icon);
      button.prepend(badge);
      if (options.go!.doubleClickHint) {
        const hint = document.createElement('span'); hint.className = 'tether-menu-hint'; hint.textContent = 'double-click'; button.append(hint);
      }
    }
    const menuIcons: Record<string, 'pencil' | 'bot-off' | 'copy-slash' | 'bot-plus-b'> = { 'Add another agent': 'bot-plus-b', 'Rename agent…': 'pencil', 'Remove agent': 'bot-off', 'Copy role takeover prompt': 'copy-slash' };
    const icon = menuIcons[label];
    if (!options.choices && icon) button.insertAdjacentHTML('afterbegin', iconSvg(icon));
    if (!options.choices && label === 'Go to agent chat') {
      button.insertAdjacentHTML('afterbegin', agentChatSvg);
      button.hidden = true;
      // Query the session capability on each opening: panels and role holders change.
      void options.chat!.available().then(available => {
        if (closed || !available) return;
        button.hidden = false;
        place();
      }).catch(() => {});
    }
    button.onclick = () => {
      close();
      try { void Promise.resolve(action()).catch(error => options.notice((error as Error).message)); }
      catch (error) { options.notice((error as Error).message); }
    };
    menu.append(button);
  }
  menu.addEventListener('dismiss', () => close(false));
  const unmount = mountAgentOverlay(menu, origin, () => close(false));
  const place = () => {
    const width = menu.offsetWidth, height = menu.offsetHeight;
    let left = Math.max(8, Math.min(options.x, innerWidth - width - 8));
    let top = Math.max(8, Math.min(options.y, innerHeight - height - 8));
    // Keep the invoking Go button reachable for the second click, even after viewport clamping.
    if (origin?.matches('.wm-turn-button')) {
      const anchor = origin.getBoundingClientRect();
      if (left < anchor.right && left + width > anchor.left && top < anchor.bottom && top + height > anchor.top) {
        if (anchor.left - width - 8 >= 8) left = anchor.left - width - 8;
        else if (anchor.right + width + 16 <= innerWidth) left = anchor.right + 8;
        else top = anchor.bottom + height + 16 <= innerHeight ? anchor.bottom + 8 : Math.max(8, anchor.top - height - 8);
      }
    }
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  };
  place();
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', keyboard, true);
  menu.querySelector<HTMLButtonElement>('button:not([hidden]):not(:disabled)')?.focus();
}

/**
 * Inline rename form opened by the agent menu. A small
 * form instead of `prompt()`, which embedded webviews don't support.
 */
export function openAgentRename(options: { x: number; y: number; name: string; save: (name: string) => Promise<void> }): HTMLFormElement {
  dismissAgentOverlay();
  const origin = document.activeElement as HTMLElement | null;
  const returnFocus = focusReturn(origin);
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
  let closed = false;
  const close = (restoreFocus = true) => {
    if (closed) return;
    closed = true;
    unmount();
    form.remove();
    document.removeEventListener('pointerdown', outside, true);
    if (restoreFocus) returnFocus();
  };
  form.addEventListener('dismiss', () => close(false));
  const outside = (event: PointerEvent) => { if (!form.contains(event.target as Node)) close(false); };
  form.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name || name === options.name) { close(); return; }
    input.disabled = true;
    options.save(name).then(() => close(), (reason: unknown) => {
      if (closed) return;
      input.disabled = false;
      error.textContent = reason instanceof Error ? reason.message : 'The agent could not be renamed.';
      error.hidden = false;
      input.focus();
    });
  });
  const unmount = mountAgentOverlay(form, origin, () => close(false));
  const width = form.offsetWidth, height = form.offsetHeight;
  form.style.left = `${Math.max(8, Math.min(options.x, innerWidth - width - 8))}px`;
  form.style.top = `${Math.max(8, Math.min(options.y, innerHeight - height - 8))}px`;
  document.addEventListener('pointerdown', outside, true);
  input.focus();
  input.select();
  return form;
}

/** The same context gesture on signatures, Go controls and future Folio dots. */
export function bindAgentMenu(element: HTMLElement, open: (x: number, y: number) => void): () => void {
  if (!element.matches('button, input, a[href]')) element.tabIndex = 0;
  element.setAttribute('aria-haspopup', 'menu');
  element.dataset.agentMenuTrigger = 'true';
  const contextmenu = (event: MouseEvent) => {
    event.preventDefault(); event.stopPropagation();
    element.focus();
    const rect = element.getBoundingClientRect();
    open(event.clientX || rect.left, event.clientY || rect.bottom);
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault(); event.stopPropagation();
    const rect = element.getBoundingClientRect();
    open(rect.left, rect.bottom);
  };
  element.addEventListener('contextmenu', contextmenu);
  element.addEventListener('keydown', keydown);
  return () => { element.removeEventListener('contextmenu', contextmenu); element.removeEventListener('keydown', keydown); };
}

export const TAKEOVER_UNAVAILABLE = 'This agent waits through turn wait without a Go role. Have it join through a copied Go prompt; then its role can be taken over.';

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
  /** False for an agent itself, with no selected document. */
  documentContext?: boolean;
  hasGo: (agentId: string, documentId?: string) => boolean;
  /** A role with a durable Go registration; turn-wait watchers without one cannot be taken over. */
  hasRole?: (agentId: string, documentId?: string) => boolean;
  saveName: (id: string, name: string, documentId?: string) => Promise<void>;
  go?: { send(id: string, documentId?: string): Promise<void>; ready(id: string, documentId?: string): boolean; queuedSignal?: (id: string, documentId?: string) => string | undefined; status?: (id: string, documentId?: string) => TurnAgent | undefined; cancel?: (id: string, signalId: string, documentId?: string) => Promise<void>; doubleClickHint?: boolean };
  remove?: (id: string, documentId?: string) => Promise<void>;
  prompt: (request: AgentPromptRequest) => Promise<string>;
  reach?: { list(documentId?: string): Promise<AgentChoices>; send(input: { documentId?: string; agentId?: string; create?: boolean; operationId: string }): Promise<void> };
  chat?: { available(id: string, documentId?: string): Promise<boolean>; open(id: string, documentId?: string): Promise<void> };
  notice: (message: string) => void;
}) {
  const copyAssignment = async (request: AgentPromptRequest = {}) => {
    await copyAgentPrompt(options.prompt(request));
    options.notice(request.additional ? 'New agent assignment prompt copied.' : request.agentId ? 'Role takeover prompt copied.' : 'Agent assignment prompt copied.');
  };
  return {
    copyAssignment,
    open(id: string, x: number, y: number, documentId?: string, context: 'document' | 'author' = 'document') {
      const identity = options.identity(id);
      if (identity?.kind !== 'agent') return;
      const documentContext = options.documentContext !== false;
      const manageDocument = documentContext && context === 'document';
      const queuedSignal = options.go?.queuedSignal?.(id, documentId);
      openAgentMenu({ x, y,
        go: documentContext && options.go && options.hasGo(id, documentId) ? { send: () => options.go!.send(id, documentId), ...(queuedSignal && options.go.cancel ? { cancel: () => options.go!.cancel!(id, queuedSignal, documentId) } : {}), identity, disabled: !options.go.ready(id, documentId), doubleClickHint: options.go.doubleClickHint,
          status: turnWaitStatus(options.go.status?.(id, documentId) ?? { agentId: id, state: 'ready' }) } : undefined,
        rename: () => openAgentRename({ x, y, name: identity.name, save: name => options.saveName(id, name, documentId) }),
        remove: manageDocument && options.remove && options.hasGo(id, documentId) ? () => options.remove!(id, documentId) : undefined,
        takeover: manageDocument && options.hasGo(id, documentId) && (options.hasRole?.(id, documentId) ?? true) ? () => copyAssignment({ documentId, agentId: id }) : undefined,
        takeoverUnavailable: manageDocument && options.hasGo(id, documentId) && options.hasRole?.(id, documentId) === false ? TAKEOVER_UNAVAILABLE : undefined,
        add: manageDocument ? async () => {
          if (!options.reach) return copyAssignment({ documentId, additional: true });
          const choices = await options.reach.list(documentId);
          const send = async (agentId?: string) => {
            await options.reach!.send({ documentId, ...(agentId ? { agentId } : { create: true }), operationId: crypto.randomUUID() });
            options.notice('Agent handoff queued.');
          };
          openAgentMenu({ x, y, notice: options.notice, choices: [
            { label: 'Copy prompt', action: () => copyAssignment({ documentId, additional: true }) },
            ...choices.groups.flatMap(group => [{ label: group.label }, ...group.agents.map(agent => ({ label: agent.name, disabled: agent.disabled, action: () => send(agent.id) }))]),
            ...(choices.create ? [{ label: 'New agent in this workspace', action: () => send() }] : []),
          ] });
        } : undefined,
        chat: options.chat ? { available: () => options.chat!.available(id, documentId), open: () => options.chat!.open(id, documentId) } : undefined,
        notice: options.notice,
      });
    },
  };
}
