import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { createAgentMenu, openAgentMenu } from "../src/web/agent-menu";
import { createTurnControls, GO_DRAFT_STATUS, turnStatus } from "../src/web/turn-button";

test("a Go underway says what holds it when the host says, and otherwise only that it is underway", () => {
  const underway = { agentId: "codex:sol", state: "underway" as const };
  expect(turnStatus(underway)).toBe("Go underway");
  expect(turnStatus({ ...underway, reason: "Held until the cmux agent is idle" })).toBe("Held until the cmux agent is idle");
  expect(turnStatus({ ...underway, wait: { agentWorking: true, input: "draft" } })).toBe("The agent is working. The agent's chat window has unsent text in the input field. Double-click Go to send it.");
  expect(turnStatus({ ...underway, wait: { input: "dialog" } })).toBe("Agent's window is waiting for your response.");
  expect(turnStatus({ agentId: "codex:sol", state: "busy" })).toBe("busy");
  expect(turnStatus({ agentId: "codex:sol", state: "failed", reason: "Paseo didn't deliver the Go." })).toBe("Go failed: Paseo didn't deliver the Go.");
  expect(turnStatus({ agentId: "codex:sol", state: "ready" })).toBe("");
});

test("empty Go copies assignment; context menu offers rename and takeover without sending a turn", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  const keys = ["window", "document", "Event", "innerWidth", "innerHeight", "requestAnimationFrame"] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  try {
    let presses = 0, copies = 0, renames = 0, copiedId: string | undefined, added = false;
    const controls = createTurnControls({
      request: async () => { presses++; throw new Error("Unexpected send"); },
      notice: () => {},
      agentMenu: (id, x, y) => openAgentMenu({ x, y,
        rename: () => { renames++; }, takeover: async () => { copies++; copiedId = id; },
        add: async () => { copies++; copiedId = undefined; added = true; }, notice() {},
      }),
      copyAssignment: async (agent, additional) => { copies++; copiedId = agent?.agentId; added = additional === true; },
    });
    document.body.append(controls.root);
    const placeholder = controls.root.querySelector("button")!;
    expect(placeholder.disabled).toBe(false);
    placeholder.click();
    await Promise.resolve();
    expect(copies).toBe(1);
    expect(copiedId).toBeUndefined();
    controls.update([{ agentId: "paseo:a", state: "ready" }]);
    const button = controls.root.querySelectorAll("button")[1]!;
    button.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
    const menu = document.querySelector('[role="menu"]')!;
    const actions = menu.querySelectorAll("button");
    expect(Array.from(actions, item => item.textContent)).toEqual(["Add another agent", "Rename agent…", "Copy role takeover prompt"]);
    actions[2]!.click();
    await Promise.resolve();
    expect(copies).toBe(2);
    expect(copiedId).toBe("paseo:a");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    button.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "F10", shiftKey: true }));
    (document.querySelectorAll('[role="menuitem"]')[1] as HTMLButtonElement).click();
    await Promise.resolve();
    expect(renames).toBe(1);
    button.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
    (document.querySelectorAll('[role="menuitem"]')[0] as HTMLButtonElement).click();
    await Promise.resolve();
    expect(added).toBe(true);
    expect(copiedId).toBeUndefined();
    expect(copies).toBe(3);
    // A press is never refused: every state sends it to the host.
    for (const state of ['busy', 'underway', 'failed', 'unavailable'] as const) {
      controls.update([{ agentId: 'paseo:a', state }]);
      expect(button.disabled).toBe(false);
      expect(button.getAttribute('aria-disabled')).toBe('false');
      button.click();
      await Promise.resolve();
      button.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
      expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3);
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    expect(presses).toBe(4);
  } finally {
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    dom.window.close();
  }
});

test('compact dots open menus immediately, double-click sends once, and names stay global despite document labels', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  const keys = ['window', 'document', 'Event', 'innerWidth', 'innerHeight', 'requestAnimationFrame'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  try {
    let name = 'Shared name', sends = 0;
    const identity = (id: string) => ({ id, name, kind: 'agent' as const, icon: 'flame', colorSlot: 1 });
    const controls = createTurnControls({
      compact: true, identity, notice() {},
      request: async agentId => { sends++; return { agentId, signalId: 'signal', state: 'underway' }; },
      agentMenu: (_id, x, y) => openAgentMenu({ x, y, rename() {}, notice() {} }),
    });
    const other = createTurnControls({ identity, notice() {}, request: async () => { throw Error('Unexpected send'); } });
    document.body.append(controls.root, other.root);
    controls.update([{ agentId: 'paseo:shared', state: 'ready' }]);
    other.update([{ agentId: 'paseo:shared', state: 'ready' }]);
    const captions = () => [...document.querySelectorAll('.wm-turn-agent:not([hidden]) .wm-turn-caption')].map(node => node.textContent);
    expect(captions()).toEqual(['Shared name', 'Shared name']);
    name = 'Renamed everywhere'; controls.refreshIdentities(); other.refreshIdentities();
    expect(captions()).toEqual(['Renamed everywhere', 'Renamed everywhere']);
    const button = controls.root.querySelector<HTMLButtonElement>('.wm-turn-agent:not([hidden]) button')!;
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(sends).toBe(0);
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 2 }));
    button.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, detail: 2 }));
    expect(sends).toBe(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await Promise.resolve();
    // A second Go while the first is underway is sent too: a press is never refused.
    button.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, detail: 2 }));
    expect(sends).toBe(2);
  } finally {
    keys.forEach((key, index) => { const descriptor = previous[index]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
    dom.window.close();
  }
});

test('a Go held by unsent text: its context menu is unchanged, a click opens its own alert, a double-click presses', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  const keys = ['window', 'document', 'Event', 'innerWidth', 'innerHeight', 'requestAnimationFrame'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  try {
    const identity = (id: string) => ({ id, name: 'Sol', kind: 'agent' as const, icon: 'flame', colorSlot: 1 });
    let cancelled = '', sends = 0;
    const menu = createAgentMenu({
      identity, hasGo: () => true, saveName: async () => {}, prompt: async () => '', notice() {},
      go: {
        send: async () => { sends++; }, queuedSignal: () => 'queued-signal',
        status: () => ({ agentId: 'codex:sol', state: 'underway', wait: { agentWorking: true, input: 'draft' } }),
        cancel: async (_id, signalId) => { cancelled = signalId; },
      },
    });
    let alertCancelled = '', chats = 0;
    const controls = createTurnControls({ identity, notice() {}, request: async () => { sends++; return { signalId: 'with-draft', agentId: 'codex:sol', state: 'underway' }; }, agentMenu: menu.open,
      held: { cancel: async (_id, signalId) => { alertCancelled = signalId; }, chat: { available: async () => true, open: async () => { chats++; } } } });
    document.body.append(controls.root);
    controls.update([{ agentId: 'codex:sol', state: 'underway', delivery: 'cmux', signalId: 'queued-signal', cancellable: true, wait: { agentWorking: true, input: 'draft' } }]);
    const button = controls.root.querySelector<HTMLButtonElement>('.wm-turn-agent:not([hidden]) button')!;
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-label')).toContain("unsent text in the input field");
    button.focus();
    expect(document.querySelector('.wm-turn-hint')?.textContent).toContain('The agent is working.');
    expect(button.hasAttribute('title')).toBe(false);
    // The Go menu opens as before, by context menu, and still offers cancellation.
    button.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true }));
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === 'Cancel queued turn');
    expect(cancel?.disabled).toBe(false);
    cancel!.click();
    await Promise.resolve();
    expect(cancelled).toBe('queued-signal');
    // A click on the held Go opens its alert, apart from the menu, and presses nothing.
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
    expect(sends).toBe(0);
    expect(document.querySelector('.wm-agent-menu')).toBeNull();
    const alert = document.querySelector<HTMLElement>('.wm-go-alert')!;
    expect(alert.getAttribute('role')).toBe('alertdialog');
    expect(alert.querySelector('p')?.textContent).toBe(GO_DRAFT_STATUS);
    await Bun.sleep(0);
    const buttons = [...alert.querySelectorAll<HTMLButtonElement>('button.tether-button')].filter(item => !item.hidden);
    expect(buttons.map(item => item.textContent)).toEqual(['Cancel', 'Go to agent chat']);
    buttons[1]!.click();
    await Promise.resolve();
    expect(chats).toBe(1);
    expect(document.querySelector('.wm-go-alert')).toBeNull();
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
    document.querySelector<HTMLButtonElement>('.wm-go-alert button')!.click();
    await Promise.resolve();
    expect(alertCancelled).toBe('queued-signal');
    expect(sends).toBe(0);
    // A double-click presses again, which sends the Go with the unsent text.
    button.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true }));
    await Promise.resolve();
    expect(sends).toBe(1);
  } finally {
    keys.forEach((key, index) => { const descriptor = previous[index]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
    dom.window.close();
  }
});

test('unavailable Go explains its reason on focus and in the menu in reader and compact Folio', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true });
  const keys = ['window', 'document', 'Event', 'innerWidth', 'innerHeight', 'requestAnimationFrame'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
  try {
    let sends = 0;
    const agent = { agentId: 'codex:sol', state: 'unavailable' as const, reason: 'No cmux surface runs this agent; run cmux hooks setup or turn wait' };
    const identity = (id: string) => ({ id, name: 'Sol', kind: 'agent' as const, icon: 'flame', colorSlot: 1 });
    for (const compact of [false, true]) {
      const menu = createAgentMenu({ identity, hasGo: () => true, saveName: async () => {}, prompt: async () => '', notice() {},
        go: { send: async () => { sends++; }, status: () => agent } });
      const controls = createTurnControls({ compact, identity, agentMenu: menu.open, notice() {}, request: async () => { sends++; throw Error('Unexpected send'); } });
      document.body.append(controls.root); controls.update([agent]);
      const button = controls.root.querySelector<HTMLButtonElement>('.wm-turn-agent:not([hidden]) button')!;
      button.focus();
      expect(button.hasAttribute('title')).toBe(false);
      expect(document.querySelector('.wm-turn-hint:not([hidden])')?.textContent).toContain(agent.reason);
      button.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
      expect(document.querySelector('.wm-agent-menu .tether-menu-heading')?.textContent).toContain(agent.reason);
      expect(document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Go"]')?.disabled).toBe(false);
      document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      controls.root.remove();
    }
    expect(sends).toBe(0);
  } finally {
    keys.forEach((key, index) => { const descriptor = previous[index]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
    dom.window.close();
  }
});

test("a failed Go says why on its button until the next press", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  const keys = ["window", "document", "Event", "innerWidth", "innerHeight", "requestAnimationFrame"] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  try {
    let fail = true;
    const notices: string[] = [];
    const identity = (id: string) => ({ id, name: 'Sol', kind: 'agent' as const, icon: 'flame', colorSlot: 1 });
    const controls = createTurnControls({ identity, notice: message => notices.push(message), request: async agentId => {
      if (fail) throw Object.assign(new Error('The host turn adapter is disconnected'), { status: 503 });
      return { agentId, signalId: 'signal', state: 'underway' };
    } });
    document.body.append(controls.root);
    const ready = { agentId: 'paseo:sol', state: 'ready' as const };
    controls.update([ready]);
    await controls.send('paseo:sol');
    const item = controls.root.querySelector<HTMLElement>('.wm-turn-agent:not([hidden])')!;
    const button = item.querySelector('button')!;
    expect(item.dataset.state).toBe('failed');
    expect(button.getAttribute('aria-label')).toBe('Sol: Go failed: The host turn adapter is disconnected');
    // A routine status update does not erase the reason.
    controls.update([ready]);
    expect(item.querySelector('.wm-turn-caption')!.textContent).toBe('Sol · Go failed: The host turn adapter is disconnected');
    expect(notices).toEqual([]);
    fail = false;
    await controls.send('paseo:sol');
    expect(item.dataset.state).toBe('underway');
    // The host's failure is shown the same way; a finished Go looks ready.
    controls.update([{ ...ready, state: 'failed', reason: "The agent went idle without opening the document.", signalId: 'signal' }]);
    expect(item.dataset.state).toBe('failed');
    expect(item.querySelector('.wm-turn-caption')!.textContent).toBe("Sol · Go failed: The agent went idle without opening the document.");
    controls.update([{ ...ready, signalId: 'next' }]);
    expect(item.dataset.state).toBe('ready');
    expect(item.querySelector('.wm-turn-caption')!.textContent).toBe('Sol');
  } finally {
    keys.forEach((key, index) => { const descriptor = previous[index]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as any)[key]; });
    dom.window.close();
  }
});

test("an unnamed agent's slot shows the document title as a label until the agent names itself", () => {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  const keys = ["window", "document", "Event", "innerWidth", "innerHeight", "requestAnimationFrame"] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  try {
    let identity = { id: "claude:a", name: "agent-3f9k", icon: "flame", colorSlot: 1, kind: "agent" as const, unnamed: true as const } as import("../src/shared/agent-identity").Identity;
    const controls = createTurnControls({ request: async () => { throw new Error("Unexpected send"); }, notice: () => {}, identity: () => identity, documentLabel: () => "Garden planner" });
    document.body.append(controls.root);
    controls.update([{ agentId: "claude:a", state: "ready" }]);
    const item = controls.root.querySelector<HTMLElement>(".wm-turn-agent:not([hidden])")!;
    const caption = item.querySelector(".wm-turn-caption")!, button = item.querySelector("button")!;
    expect(caption.textContent).toBe("Garden planner");
    expect(item.dataset.unnamed).toBe("");
    expect(button.getAttribute("aria-label")).toBe("Take the next turn: Unnamed agent on Garden planner");
    identity = { id: "claude:a", name: "Naming research", icon: "flame", colorSlot: 1, kind: "agent" };
    controls.refreshIdentities();
    expect(caption.textContent).toBe("Naming research");
    expect(item.dataset.unnamed).toBeUndefined();
    expect(button.getAttribute("aria-label")).toBe("Take the next turn: Naming research");
  } finally {
    keys.forEach((key, index) => { const descriptor = previous[index]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key]; });
  }
});
