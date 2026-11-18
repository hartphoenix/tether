import { expect, test } from 'bun:test';
import { JSDOM } from 'jsdom';
import { bindAgentMenu, createAgentMenu, openAgentMenu, type AgentPromptRequest } from '../src/web/agent-menu';

test('agent menu uses the contextual document, gates takeover, keeps gestures synchronous and restores focus', async () => {
  const dom = new JSDOM('<!doctype html><body><span id="signature">Builder</span></body>', { pretendToBeVisual: true });
  const keys = ['document', 'Event', 'innerWidth', 'innerHeight', 'navigator', 'ClipboardItem'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  let clipboardStarted = false, promptResolved = false;
  const writes: Promise<Blob>[] = [];
  for (const key of keys.slice(0, 4)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as any)[key] });
  Object.defineProperty(globalThis, 'ClipboardItem', { configurable: true, value: class { constructor(readonly values: Record<string, Promise<Blob>>) {} } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { async write(items: { values: Record<string, Promise<Blob>> }[]) {
    clipboardStarted = true;
    expect(promptResolved).toBe(false);
    writes.push(items[0]!.values['text/plain']!);
    await writes.at(-1);
  } } } });
  try {
    const requests: AgentPromptRequest[] = [], renames: string[] = [], removed: string[] = [];
    let resolvePrompt!: (value: string) => void;
    const menu = createAgentMenu({
      identity: id => id === 'builder' ? { id, name: 'Builder', kind: 'agent', icon: 'flame', colorSlot: 1 } : undefined,
      hasGo: (_id, doc) => doc === 'row-document',
      remove: async (id, doc) => { removed.push(id + '/' + doc); },
      saveName: async (_id, name) => { renames.push(name); },
      prompt: request => { requests.push(request); return new Promise(resolve => { resolvePrompt = resolve; }); },
      notice: () => {},
    });
    const signature = document.querySelector<HTMLElement>('#signature')!;
    bindAgentMenu(signature, (x, y) => menu.open('builder', x, y, 'row-document'));
    signature.focus();
    signature.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
    const labels = () => [...document.querySelectorAll('[role="menuitem"]')].map(el => el.textContent);
    expect(labels()).toEqual(['Add another agent', 'Rename agent…', 'Remove agent', 'Copy role takeover prompt']);
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(document.activeElement?.textContent).toBe('Add another agent');
    (document.activeElement as HTMLButtonElement).click();
    expect(clipboardStarted).toBe(true);
    expect(requests).toEqual([{ documentId: 'row-document', additional: true }]);
    promptResolved = true; resolvePrompt('Join row-document');
    expect(await (await writes[0]!).text()).toBe('Join row-document');
    expect(document.activeElement).toBe(signature);
    menu.open('builder', 10, 10, 'other-document');
    expect(labels()).toEqual(['Add another agent', 'Rename agent…']);
    (document.querySelectorAll('[role="menuitem"]')[1] as HTMLButtonElement).click();
    const input = document.querySelector('input')!;
    input.value = 'Reviewer';
    input.form!.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
    await Promise.resolve();
    expect(renames).toEqual(['Reviewer']);
    expect(document.querySelector('form')).toBeNull();
    menu.open('builder', 0, 0, 'row-document');
    const remove = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Remove agent')!;
    expect(remove.querySelector('.lucide-bot-off')).not.toBeNull();
    remove.click();
    expect(removed).toEqual(['builder/row-document']);
    menu.open('unknown', 0, 0);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    signature.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(signature);
    let selected = false;
    openAgentMenu({ x: 0, y: 0, choices: [{ label: 'Go to agent chat', action: () => { selected = true; } }], notice() {} });
    const choice = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    expect(choice.hidden).toBe(false);
    choice.click();
    expect(selected).toBe(true);
    openAgentMenu({ x: 0, y: 0, rename() {}, async add() {}, notice() {} });
    document.body.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    expect(document.querySelector('[role="menu"]')).toBeNull();
  } finally {
    keys.forEach((key, i) => { const descriptor = previous[i]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
    dom.window.close();
  }
});

test('chat capability is fresh per menu, hidden from keyboard navigation, and never revives a dismissed menu', async () => {
  const dom = new JSDOM('<!doctype html><body><button id="origin">Builder</button></body>', { pretendToBeVisual: true });
  const keys = ['document', 'Event', 'innerWidth', 'innerHeight'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
  try {
    const notices: string[] = [], requests: string[] = [];
    let finish!: (available: boolean) => void;
    const menu = createAgentMenu({
      identity: id => ({ id, name: 'Builder', kind: 'agent', icon: 'flame', colorSlot: 1 }),
      hasGo: () => true, saveName: async () => {}, prompt: async () => '', notice: value => notices.push(value),
      chat: {
        available: (id, documentId) => { requests.push(`${id}/${documentId}`); return new Promise(resolve => { finish = resolve; }); },
        open: async () => { throw Error('The panel closed'); },
      },
    });
    const visible = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(button => !button.hidden);
    menu.open('role', 5, 5, 'document');
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End' }));
    expect(document.activeElement?.textContent).toBe('Copy role takeover prompt');
    finish(false); await Promise.resolve(); expect(visible()).toHaveLength(3);
    menu.open('role', 5, 5, 'document');
    finish(true); await Promise.resolve(); expect(visible()).toHaveLength(4);
    expect(visible().at(0)?.querySelector('.lucide-message-circle-text')).not.toBeNull();
    visible().at(0)!.click(); await Bun.sleep(0);
    expect(notices).toEqual(['The panel closed']);
    menu.open('role', 5, 5, 'document');
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
    finish(true); await Promise.resolve();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(requests).toEqual(['role/document', 'role/document', 'role/document']);
  } finally {
    keys.forEach((key, i) => { const descriptor = previous[i]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); });
    dom.window.close();
  }
});
