import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { requestConfirmation } from "../src/web/confirmation-dialog";
import { mountFlySettings } from "../src/web/fly-settings";

function fixture(state: any, request?: (action: string) => Promise<any>, localOwner = true) {
  const dom = new JSDOM('<section id="fly"></section>', { url: "http://127.0.0.1:1234/settings", runScripts: "outside-only" });
  let offline = false;
  const calls: Array<{action:string;body:any}> = [];
  (dom.window as any).request = async (action: string, body: any) => {
    if (offline) throw new Error("offline");
    calls.push({ action, body });
    return action === "status" ? structuredClone(state) : request ? request(action) : {};
  };
  Object.defineProperty(dom.window.HTMLDialogElement.prototype, "showModal", { value() { this.open = true; } });
  Object.defineProperty(dom.window.HTMLDialogElement.prototype, "close", { value() { this.open = false; this.dispatchEvent(new dom.window.Event("close")); } });
  let scheduled: (() => Promise<void>) | undefined, nextTimer = 0;
  const timers = new Map<number, { callback: () => Promise<void>; delay: number }>();
  dom.window.setTimeout = ((callback: () => Promise<void>, delay: number) => { if (delay === 3000) scheduled = callback; const id = ++nextTimer; timers.set(id, { callback, delay }); return id; }) as any;
  dom.window.clearTimeout = (id) => { timers.delete(id!); };
  const dispose = dom.window.eval(`const requestConfirmation = ${requestConfirmation.toString()}; (${mountFlySettings.toString()})(document.querySelector('#fly'),request,${localOwner})`) as () => void;
  const click = (label: string) => { const button = [...dom.window.document.querySelectorAll('button')].find(button => button.textContent === label); if (!button) throw new Error(`Missing button: ${label}`); button.click(); };
  return { dom, calls, click, dispose, timers, disconnect: () => { offline = true; }, poll: async () => { await scheduled?.(); } };
}
const state = { configured: true, enabled: true, origin: "https://hub.example", localMachineId: "local", machines: [{ id: "local", name: "Mac", qualifyPaths: false }, { id: "remote", name: "Phoenix", qualifyPaths: true }], clients: [], attempts: [] };

test("hub selection uses enrolled machines and retains the chosen identity", async () => {
  const f = fixture(state);
  try {
    await Bun.sleep(0); f.click("All my computers are connected");
    const picker = f.dom.window.document.querySelector('.hub-picker')!;
    expect(picker.querySelector('summary strong')?.textContent).toBe('Mac (this machine)');
    expect(picker.querySelector('input:checked')?.getAttribute('value')).toBe('local');
    const remote = picker.querySelector<HTMLInputElement>('input[value="remote"]')!;
    remote.checked = true; remote.dispatchEvent(new f.dom.window.Event('change'));
    f.click('Continue'); await Bun.sleep(0);
    expect(f.calls.find(call => call.action === 'attempt')?.body.answers).toMatchObject({ relocate: true, hub: 'Phoenix', machineId: 'remote', qualifyPaths: true });
  } finally { f.dom.window.close(); }
});

test("editing a relocation retains its selected destination", async () => {
  const attempt = { id: "move", phase: "awaiting agent", answers: { hub: "Phoenix", machine: "Phoenix", machineId: "remote", access: "browser", qualifyPaths: true, internet: false, relocate: true } };
  const f = fixture({ ...state, attempts: [attempt] });
  try {
    await Bun.sleep(0); f.click("Change answers");
    expect(f.dom.window.document.querySelector('.hub-picker summary')?.textContent).toBe("Phoenix");
    f.click("Continue"); await Bun.sleep(0);
    expect(f.calls.find(call => call.action === "attempt")?.body).toEqual({ id: "move", answers: attempt.answers });
  } finally { f.dom.window.close(); }
});

test("first setup uses this computer and postpones hub and machine selection", async () => {
  const f = fixture({ ...state, configured: false });
  try {
    await Bun.sleep(0); f.click('Set up Tether Fly');
    const select = f.dom.window.document.querySelector('select')!;
    expect([...select.options].map(option => option.textContent)).toEqual(['Paseo','cmux','Wave','Browser']);
    expect(f.dom.window.document.querySelector('h4')?.textContent).toBe('Where will you primarily use Tether?');
    f.click('Next'); f.click('Next'); f.click('Prepare setup'); await Bun.sleep(0);
    expect(f.calls.find(call => call.action === 'attempt')?.body.answers).toMatchObject({ initialSetup: true, hub: 'Mac', machine: 'Mac', machineId: 'local' });
  } finally { f.dom.window.close(); }
});

test("owner enrollment reserves its popup in the click before awaiting authorization", async () => {
  let release!: (value: any) => void;
  const f = fixture(state, async () => new Promise(resolve => { release = resolve; }));
  const child = { location: { href: "about:blank" }, close() {}, postMessage() {} };
  let opened = false;
  (f.dom.window as any).open = () => { opened = true; return child; };
  try {
    await Bun.sleep(0); f.click("Set up or recover owner passkey"); expect(opened).toBe(true);
    expect(child.location.href).toBe("about:blank");
    release({ verificationUrl: "https://hub.example/auth/enroll", code: "fixture" }); await Bun.sleep(0);
    expect(child.location.href).toBe("https://hub.example/auth/enroll");
  } finally { f.dom.window.close(); }
});

test("polling preserves unsaved machine edits and expanded sections", async () => {
  const current = structuredClone(state), f = fixture(current);
  try {
    await Bun.sleep(0);
    const group = [...f.dom.window.document.querySelectorAll('details')].find(item => item.textContent?.startsWith('File machines'))!;
    group.open = true;
    expect(group.querySelector('form')).toBeNull();
    expect(group.querySelectorAll('tbody tr')).toHaveLength(2);
    (group.querySelector('[data-edit-machine="local"]') as HTMLButtonElement).click();
    const name = group.querySelector('input')!;
    name.value = 'Unfinished'; name.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    current.machines[1]!.name = 'Changed remotely';
    await f.poll();
    expect(name.isConnected).toBe(true); expect(name.value).toBe('Unfinished');
    f.click('Save machine'); await Bun.sleep(0);
    expect(f.calls.find(call => call.action === 'machine')?.body.name).toBe('Unfinished');
    expect([...f.dom.window.document.querySelectorAll('details')].find(item => item.textContent?.startsWith('File machines'))!.open).toBe(true);
    expect(f.dom.window.document.querySelector('[role=status]')?.textContent).toBe('Machine saved.');
    expect(f.dom.window.document.querySelector('.machine-table')?.hasAttribute('hidden')).toBe(false);
    expect(f.dom.window.document.activeElement?.getAttribute('data-edit-machine')).toBe('local');
  } finally { f.dom.window.close(); }
});

test("verification choices still refresh after selecting a machine", async () => {
  const current: any = { ...structuredClone(state), verificationDocuments: [], attempts: [{ id:'setup', phase:'waiting', answers:{ access:'paseo', machineId:'remote' } }] };
  const f = fixture(current, undefined, false);
  try {
    await Bun.sleep(0);
    f.dom.window.document.querySelector('select[aria-label="File machine to verify"]')!.dispatchEvent(new f.dom.window.Event('change', { bubbles:true }));
    current.clients.push({id:'new-client',name:'Paseo',machineId:'remote',kind:'agent',revokedAt:null});
    current.verificationDocuments.push({id:'doc',machineId:'remote',path:'/notes.md'});
    await f.poll();
    expect(f.dom.window.document.querySelector('select[aria-label="Paseo client to verify"]')?.textContent).toBe('Paseo');
    expect(f.dom.window.document.querySelector('select[aria-label="Document to verify"]')?.textContent).toBe('/notes.md');
  } finally { f.dom.window.close(); }
});

test("machine save failures retain the editor and Cancel discards only that machine's draft", async () => {
  const current = structuredClone(state), f = fixture(current, async () => { throw new Error("Machine unavailable"); });
  try {
    await Bun.sleep(0);
    const password = f.dom.window.document.querySelector<HTMLInputElement>('input[type="password"]')!;
    password.value = 'An unfinished password'; password.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    const table = f.dom.window.document.querySelector('table')!;
    (table.querySelector('[data-edit-machine="remote"]') as HTMLButtonElement).click();
    const form = f.dom.window.document.querySelector<HTMLFormElement>('form[aria-label="Edit Phoenix"]')!;
    const name = form.querySelector('input')!;
    expect(f.dom.window.document.querySelectorAll('.settings-section')).toHaveLength(1);
    name.value = 'Unsaved machine'; name.dispatchEvent(new f.dom.window.Event('input', { bubbles: true }));
    f.click('Save machine'); await Bun.sleep(0);
    expect(form.isConnected).toBe(true); expect(table.hidden).toBe(true); expect(name.value).toBe('Unsaved machine');
    expect(f.dom.window.document.querySelector('[role=status]')?.textContent).toBe('Machine unavailable');
    f.click('Cancel');
    expect(form.isConnected).toBe(false); expect(table.hidden).toBe(false);
    expect(table.textContent).toContain('Phoenix'); expect(table.textContent).not.toContain('Unsaved machine');
    expect(f.dom.window.document.activeElement?.getAttribute('data-edit-machine')).toBe('remote');
    (f.dom.window.document.activeElement as HTMLElement).blur();
    current.machines[0]!.name = 'Changed remotely'; await f.poll();
    expect(password.isConnected).toBe(true); expect(password.value).toBe('An unfinished password');
  } finally { f.dom.window.close(); }
});

test("setup cancellation is immediate even when the hub is offline", async () => {
  const f = fixture(state);
  try {
    await Bun.sleep(0); f.click('Connect a machine or browser');
    f.disconnect();
    f.click('Cancel');
    expect(f.dom.window.document.querySelector('h3')?.textContent).toBe('Tether Fly');
    expect(f.dom.window.document.body.textContent).toContain('Connections enabled');
    await Bun.sleep(0);
    expect(f.dom.window.document.querySelector('[role=status]')?.textContent).toContain('Waiting for the hub');
  } finally { f.dom.window.close(); }
});

test("successful setup leaves the wizard even when draft storage is unavailable", async () => {
  const f = fixture(state);
  try {
    await Bun.sleep(0); f.click('Connect a machine or browser');
    const select = f.dom.window.document.querySelector('select')!;
    select.value = 'browser'; select.dispatchEvent(new f.dom.window.Event('change'));
    f.click('Next');
    f.dom.window.Storage.prototype.removeItem = () => { throw new Error('Storage disabled'); };
    f.click('Prepare setup'); await Bun.sleep(0);
    expect(f.calls.filter(call => call.action === 'attempt')).toHaveLength(1);
    expect(f.dom.window.document.querySelector('h3')?.textContent).toBe('Tether Fly');
  } finally { f.dom.window.close(); }
});

test("disposing Fly removes its body modal and makes retained controls inert", async () => {
  const f = fixture(state);
  try {
    await Bun.sleep(0); f.click("Disable Tether Fly…");
    const dialog = f.dom.window.document.querySelector('dialog')!;
    const confirm = dialog.querySelector('button')!;
    expect(dialog.open).toBe(true);
    f.dispose(); f.dom.window.document.querySelector('#fly')!.replaceChildren();
    expect(f.dom.window.document.querySelector('dialog')).toBeNull();
    const before = f.calls.length;
    confirm.click(); await f.poll(); await Bun.sleep(0);
    expect(f.calls.length).toBe(before);
    expect(f.timers.size).toBe(0);
  } finally { f.dispose(); f.dom.window.close(); }
});

test("disposing enrollment clears its timeout and message listener and closes its child", async () => {
  const f = fixture(state, async () => ({ verificationUrl: "https://hub.example/auth/enroll", code: "fixture" }));
  let closed = 0, messages = 0;
  const listeners = new Set<unknown>();
  const add = f.dom.window.addEventListener.bind(f.dom.window), remove = f.dom.window.removeEventListener.bind(f.dom.window);
  f.dom.window.addEventListener = ((type: string, listener: any, options: any) => { if (type === 'message') listeners.add(listener); add(type, listener, options); }) as typeof add;
  f.dom.window.removeEventListener = ((type: string, listener: any, options: any) => { if (type === 'message') listeners.delete(listener); remove(type, listener, options); }) as typeof remove;
  const child = { location: { href: "about:blank" }, close() { closed++; }, postMessage() { messages++; } };
  (f.dom.window as any).open = () => child;
  try {
    await Bun.sleep(0); f.click("Set up or recover owner passkey"); await Bun.sleep(0);
    expect([...f.timers.values()].map(timer => timer.delay)).toContain(300_000);
    expect(listeners.size).toBe(1);
    f.dispose();
    expect(listeners.size).toBe(0);
    expect(f.timers.size).toBe(0); expect(closed).toBe(1);
    f.dom.window.dispatchEvent(new f.dom.window.MessageEvent('message', { origin: 'https://hub.example', source: child as any, data: { type: 'tether-enrollment-ready' } }));
    expect(messages).toBe(0);
  } finally { f.dispose(); f.dom.window.close(); }
});

test("disposing pending enrollment prevents a late response from navigating its child", async () => {
  let release!: (value: any) => void;
  const f = fixture(state, async () => new Promise(resolve => { release = resolve; }));
  let closed = 0;
  const child = { location: { href: "about:blank" }, close() { closed++; }, postMessage() {} };
  (f.dom.window as any).open = () => child;
  try {
    await Bun.sleep(0); f.click("Set up or recover owner passkey"); f.dispose();
    expect(closed).toBe(1);
    release({ verificationUrl: "https://hub.example/auth/enroll", code: "fixture" }); await Bun.sleep(0);
    expect(child.location.href).toBe("about:blank"); expect(f.timers.size).toBe(0);
    expect(f.dom.window.document.querySelector('[role=status]')!.textContent).toBe('');
  } finally { f.dispose(); f.dom.window.close(); }
});

for (const target of ['machine', 'client'] as const) for (const outcome of ['confirm', 'cancel', 'escape', 'close', 'backdrop', 'remove', 'dispose'] as const) {
  test(`${target} revoke requires explicit confirmation (${outcome})`, async () => {
    const clients = [
      { id: 'machine-client', name: 'Paseo', kind: 'agent', machineId: 'local', revokedAt: null },
      { id: 'browser-client', name: 'Browser', kind: 'browser', revokedAt: null, expiresAt: 0 },
    ];
    const f = fixture({ ...structuredClone(state), clients });
    try {
      await Bun.sleep(0);
      if (target === 'machine') f.dom.window.document.querySelector<HTMLButtonElement>('[data-edit-machine="local"]')!.click();
      const trigger = [...f.dom.window.document.querySelectorAll('button')].find(button => button.textContent === 'Revoke access')!;
      trigger.focus(); trigger.click();
      const dialog = f.dom.window.document.querySelector('dialog')!;
      const confirm = dialog.querySelector('button')!;
      expect(dialog.open).toBe(true);
      expect(dialog.classList.contains('tether-dialog')).toBe(true);
      expect(dialog.querySelector('p')!.textContent).toBe(target === 'machine' ? 'Revoke Mac?\nPaseo (agent)' : 'Revoke Browser?');
      expect(f.calls.some(call => call.action.startsWith('revoke'))).toBe(false);
      if (outcome === 'confirm') confirm.click();
      else if (outcome === 'cancel') dialog.querySelectorAll('button')[1]!.click();
      else if (outcome === 'escape') dialog.dispatchEvent(new f.dom.window.Event('cancel', { cancelable: true }));
      else if (outcome === 'close') dialog.close('confirm');
      else if (outcome === 'backdrop') dialog.dispatchEvent(new f.dom.window.MouseEvent('click', { clientX: -1, clientY: -1 }));
      else if (outcome === 'remove') dialog.remove();
      else f.dispose();
      if (outcome !== 'confirm') confirm.click(); // Retained controls cannot approve a dismissed dialog.
      await Bun.sleep(0);
      const revokes = f.calls.filter(call => call.action.startsWith('revoke'));
      expect(revokes).toHaveLength(outcome === 'confirm' ? 1 : 0);
      if (outcome === 'confirm') expect(revokes[0]).toEqual(target === 'machine'
        ? { action: 'revoke-machine', body: { machineId: 'local', clientIds: ['machine-client'], confirmed: true } }
        : { action: 'revoke', body: { clientId: 'browser-client', confirmed: true } });
      expect(f.dom.window.document.querySelector('dialog')).toBeNull();
      if (outcome !== 'confirm') expect(f.dom.window.document.activeElement).toBe(trigger);
    } finally { f.dispose(); f.dom.window.close(); }
  });
}
