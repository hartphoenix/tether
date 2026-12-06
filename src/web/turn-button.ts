import { bindCursorPill } from "./cursor-pill";
import { turnIcon, turnIcons } from './turn-icons';
import { identityColor, identityName, type IdentityLookup } from './identities';
import { bindAgentMenu, dismissAgentOverlay } from './agent-menu';
import { createNoteWindow } from './note-window';
import { placeOverlay } from './overlay';
import { dismissDraftAlert, openDraftAlert } from './go-draft-alert';

/**
 * One agent on a document. `busy`: its host reports it running a turn, and no Go of this
 * document is in flight. `underway`: the latest Go is in flight, from the press until the host
 * reports the turn finished; it does not mean the work is done. `failed`: the latest Go failed,
 * with `reason`. A press is accepted in every state.
 */
export type TurnAgent = { agentId: string; /** How Go reaches the agent. */ delivery?: 'paseo' | 'cmux' | 'pull'; state: 'ready' | 'busy' | 'underway' | 'failed' | 'unavailable'; reason?: string; wait?: { agentWorking?: boolean; input?: 'draft' | 'dialog' }; signalId?: string; cancellable?: boolean };
export type TurnPress = { signalId: string; agentId: string; state?: TurnAgent['state']; reason?: string };

/** A cmux Go held by unsent text in a Codex prompt (requirement change 37); a second press sends it with that text. */
export const GO_DRAFT_STATUS = "The agent's chat window has unsent text in the input field. Double-click Go to send it.";
/** Why a Go in flight has not reached the agent yet, when its host says. */
function turnWaitStatus(agent: TurnAgent): string {
  const parts = [];
  if (agent.wait?.agentWorking) parts.push('The agent is working.');
  if (agent.wait?.input === 'draft') parts.push(GO_DRAFT_STATUS);
  if (agent.wait?.input === 'dialog') parts.push("Agent's window is waiting for your response.");
  return parts.join(' ');
}

/** The same status appears on the button, in the Folio cursor caption and in the agent menu. */
export function turnStatus(agent: TurnAgent): string {
  if (agent.state === 'underway') return turnWaitStatus(agent) || agent.reason || 'Go underway';
  if (agent.state === 'failed') return `Go failed: ${agent.reason ?? 'the host did not say why'}`;
  if (agent.state === 'busy') return 'busy';
  return agent.state === 'unavailable' ? `unavailable: ${agent.reason ?? 'delivery unconfirmed'}` : '';
}

/** `failure` holds why the last press's request itself failed, until the next press or the next status. */
type Slot = { item: HTMLElement; button: HTMLButtonElement; caption: HTMLElement; hint: HTMLElement; note?: HTMLButtonElement; icon?: string; agent?: TurnAgent; pending: boolean; failure?: string };

/**
 * One Go button per agent on this document, stacked from the drawer's bottom-right corner. Each
 * shows its agent's own icon and color, and its state by shape: a ring turning while a Go is
 * underway, a dotted ring while the agent is busy, a red ring with a mark when the last Go failed.
 */
export function createTurnControls(options: {
  compact?: boolean;
  /** A press; `request` is the human's note on the whole document for this turn. */
  request: (agentId: string, request?: string) => Promise<TurnPress>;
  /** Give each agent's button a «+» («Add note») that opens the note window, whose «Note + Go» presses with the text as the request. Only the reader's threads drawer sets it. */
  requests?: boolean;
  notice: (message: string) => void;
  identity?: IdentityLookup;
  /** The document's title, shown in an agent's slot until the agent names itself. */
  documentLabel?: () => string;
  agentMenu?: (agentId: string, x: number, y: number) => void;
  /** What the alert of a Go held by unsent text offers (requirement change 37). */
  held?: { cancel(agentId: string, signalId: string): Promise<void>; chat?: { available(agentId: string): Promise<boolean>; open(agentId: string): Promise<void> } };
  copyAssignment?: (agent?: TurnAgent, additional?: boolean) => Promise<void>;
}) {
  const root = document.createElement('div');
  root.className = 'wm-turn-stack';
  const slots = new Map<string, Slot>();
  let agents: readonly TurnAgent[] = [];
  let composer: { node: HTMLElement; agentId: string; close(): void } | undefined;

  /** The note window for a Go with a request, above the Go button whose «+» opened it. A failed press keeps the window and its text. */
  const compose = (entry: Slot, trigger: HTMLElement) => {
    const agentId = entry.agent?.agentId;
    if (!agentId) return;
    if (composer?.agentId === agentId) { composer.node.querySelector('textarea')?.focus({ preventScroll: true }); return; }
    composer?.close();
    const close = () => { if (composer?.node === node) composer = undefined; node.remove(); trigger.focus({ preventScroll: true }); };
    const dialog = createNoteWindow({
      submitLabel: 'Note + Go', onClose: close,
      onSave: async text => {
        if (!entry.agent || entry.agent.agentId !== agentId) throw new Error('This agent is no longer on the document.');
        if (entry.pending) throw new Error('A Go to this agent is still being sent. Try again in a moment.');
        if (!await press(entry, text)) throw new Error(`Go failed: ${entry.failure}`);
      },
    });
    const node = dialog.node;
    node.classList.add('wm-note-popover', 'wm-turn-request');
    node.setAttribute('aria-label', `Note + Go: ${spokenName(entry.agent!)}`);
    node.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
    trigger.ownerDocument.body.append(node);
    // Placed once above the Go button, then it floats in place.
    placeOverlay(node, { reference: () => entry.button.getBoundingClientRect(), above: true })();
    composer = { node, agentId, close };
    dialog.field.focus({ preventScroll: true });
  };

  /** How a screen reader names an agent: until it names itself, by the document it's on. */
  const spokenName = (agent: TurnAgent) => {
    const identity = options.identity?.(agent.agentId);
    const label = identity?.unnamed ? options.documentLabel?.() : undefined;
    return label ? `Unnamed agent on ${label}` : identityName(options.identity, agent.agentId);
  };

  const slot = (key: string): Slot => {
    let existing = slots.get(key);
    if (existing) return existing;
    const item = document.createElement('div');
    item.className = 'wm-turn-agent';
    const caption = document.createElement('span');
    caption.className = 'wm-turn-caption tether-pill tether-pill--agent';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wm-turn-button tether-go';
    // An agent's button stays blank until its identity resolves; the empty placeholder shows the first icon.
    if (!key) button.innerHTML = turnIcons[0]!;
    const hint = document.createElement('span');
    hint.className = 'tether-pill--agent wm-turn-hint';
    bindCursorPill(button, hint, { focus: true });
    caption.hidden = options.compact === true;
    button.addEventListener('pointermove', () => { if (caption.textContent) hint.textContent = caption.textContent; });
    item.append(caption, button);
    existing = { item, button, caption, hint, pending: false };
    const current = existing;
    if (key && options.requests) {
      const note = document.createElement('button');
      note.type = 'button';
      note.className = 'wm-turn-note';
      // A drawn cross: a font's «+» sits off its line box's centre by the font's metrics.
      note.innerHTML = '<svg viewBox="0 0 8 8" aria-hidden="true"><path d="M4 0V8M0 4H8"/></svg>';
      const tip = document.createElement('span');
      tip.className = 'tether-pill--agent wm-turn-hint';
      tip.textContent = 'Add note';
      bindCursorPill(note, tip, { focus: true });
      note.addEventListener('click', event => { event.stopPropagation(); compose(current, note); });
      item.append(note);
      current.note = note;
    }
    // A Go held by unsent text opens its alert on a click, apart from the Go menu, and presses on a double-click.
    const heldByDraft = () => !!key && !!options.held && current.agent?.wait?.input === 'draft' && !!current.agent.signalId;
    button.addEventListener('click', event => {
      if (heldByDraft()) {
        event.stopPropagation();
        if (event.detail < 2 && current.agent) {
          const { agentId, signalId } = current.agent;
          const held = options.held!;
          openDraftAlert({ origin: button, message: GO_DRAFT_STATUS, notice: options.notice,
            cancel: () => held.cancel(agentId, signalId!), ...(held.chat ? { chat: { available: () => held.chat!.available(agentId), open: () => held.chat!.open(agentId) } } : {}) });
        }
      } else if (options.compact && key && options.agentMenu) {
        event.stopPropagation();
        if (event.detail < 2 && current.agent) {
          button.focus({ preventScroll: true });
          const rect = button.getBoundingClientRect();
          options.agentMenu(current.agent.agentId, rect.right + 8, rect.top);
        }
      } else void press(current);
    });
    if (key) button.addEventListener('dblclick', event => {
      if (!options.compact && !heldByDraft()) return;
      event.preventDefault(); event.stopPropagation();
      dismissAgentOverlay();
      dismissDraftAlert();
      void press(current);
    });
    if (key && options.agentMenu) for (const target of [caption, button]) bindAgentMenu(target, (x, y) => {
      if (current.agent) options.agentMenu!(current.agent.agentId, x, y);
    });
    slots.set(key, existing);
    return existing;
  };

  const render = (entry: Slot) => {
    const { agent, button, item, caption, hint } = entry;
    if (!agent) {
      item.dataset.state = 'none';
      button.disabled = !options.copyAssignment || entry.pending;
      const label = options.copyAssignment ? 'Copy agent assignment prompt' : 'No agent is waiting';
      hint.textContent = label;
      button.setAttribute('aria-label', label);
      caption.textContent = '';
      return;
    }
    const identity = options.identity?.(agent.agentId);
    // Until the agent names itself, its slot shows the document's title as a label, never as its name.
    const label = identity?.unnamed ? options.documentLabel?.() : undefined;
    const name = label ?? identityName(options.identity, agent.agentId);
    if (label) item.dataset.unnamed = ''; else delete item.dataset.unnamed;
    const status = entry.failure ? `Go failed: ${entry.failure}` : turnStatus(agent);
    item.dataset.state = entry.failure ? 'failed' : agent.state;
    const color = identityColor(identity);
    if (color) item.style.setProperty('--wm-agent-color', color); else item.style.removeProperty('--wm-agent-color');
    if (identity?.icon && entry.icon !== identity.icon) { button.innerHTML = turnIcon(identity.icon); entry.icon = identity.icon; }
    // A press is never refused: the host delivers it as its user has set mid-turn messages to go.
    button.disabled = false;
    button.setAttribute('aria-disabled', String(!(options.compact && options.agentMenu) && entry.pending));
    hint.textContent = `${name}${status ? ` · ${status}` : ''}`;
    const spoken = spokenName(agent);
    button.setAttribute('aria-label', status ? `${spoken}: ${status}` : `Take the next turn: ${spoken}`);
    entry.note?.setAttribute('aria-label', `Add note: ${spoken}`);
    caption.textContent = hint.textContent;
  };

  /** Whether the press was taken; a failed one leaves its reason in `entry.failure`. */
  const press = async (entry: Slot, request?: string): Promise<boolean> => {
    const agent = entry.agent;
    if (!agent && options.copyAssignment && !entry.pending) {
      entry.pending = true;
      render(entry);
      try { await options.copyAssignment(); }
      catch (error) { options.notice(`Could not copy assignment prompt: ${(error as Error).message}`); }
      finally { entry.pending = false; render(entry); }
      return false;
    }
    if (!agent || entry.pending) return false;
    entry.pending = true;
    entry.failure = undefined;
    render(entry);
    try {
      const result = await options.request(agent.agentId, request);
      entry.agent = { ...agent, state: result.state ?? 'underway', reason: result.reason, signalId: result.signalId };
      entry.item.classList.remove('is-sent');
      void entry.item.offsetWidth; // Restart the pulse.
      entry.item.classList.add('is-sent');
      setTimeout(() => entry.item.classList.remove('is-sent'), 700);
      return true;
    } catch (error) {
      entry.failure = (error as Error).message;
      return false;
    } finally {
      entry.pending = false;
      render(entry);
    }
  };

  const placeholder = slot('');
  render(placeholder);
  root.append(placeholder.item);
  root.dataset.count = '1';

  return {
    root,
    async send(agentId: string) { const entry = slots.get(agentId); if (entry) await press(entry); },
    /** Replace the agent list with the daemon's current view. */
    update(next: readonly TurnAgent[]) {
      agents = next;
      const keys = new Set(next.map(agent => agent.agentId));
      for (const [key, entry] of slots) if (key && !keys.has(key)) { entry.item.remove(); slots.delete(key); if (composer?.agentId === key) composer.close(); }
      placeholder.item.hidden = next.length > 0;
      const order = [placeholder.item];
      for (const agent of next) {
        const entry = slot(agent.agentId);
        // A newer status replaces a failed request's message.
        if (entry.agent && (entry.agent.state !== agent.state || entry.agent.signalId !== agent.signalId)) entry.failure = undefined;
        entry.agent = agent;
        render(entry);
        order.push(entry.item);
      }
      // Reorder only on change, so a focused button keeps focus across updates.
      if (order.some((item, index) => root.children[index] !== item) || root.children.length !== order.length) root.replaceChildren(...order);
      root.dataset.count = String(Math.max(1, next.length));
    },
    /** Redraw names, icons and colors after the identity registry changes. */
    refreshIdentities() { for (const agent of agents) { const entry = slots.get(agent.agentId); if (entry) render(entry); } },
  };
}
