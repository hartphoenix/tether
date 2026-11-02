import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { builtInDesign, contrastRatio } from "../src/shared/themes";
import { themePresets } from "../src/shared/theme-presets";
import { chromium, webkit } from "playwright";
import assert from "node:assert/strict";
import { PrivateStore } from "../src/storage/private-store";
import { ChatStore } from "../src/chat/store";
import { captureTurnAnnotations } from "../src/server/turn-annotations";
import { formatDrafts, parseChatRequest } from "../integrations/paseo/chat/model";
// Isolate browser runtimes, as in the other daemon-backed geometry checks.
const engineName = process.argv.find(arg => arg.startsWith('--engine='))?.slice(9);
if (!engineName) {
  for (const engine of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${engine}`], { stdout: 'inherit', stderr: 'inherit' });
    assert.equal(await child.exited, 0, `${engine}: Paseo chat checks failed`);
  }
  process.exit(0);
}
assert(['chromium', 'webkit'].includes(engineName));
const a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const build = await Bun.build({ entrypoints: ["integrations/paseo/chat/client.ts"], target: "browser" });
if (!build.success) throw new Error(build.logs.join("\n"));
const pillBuild = await Bun.build({ entrypoints: ["integrations/paseo/chat/pill-style.ts"], target: "browser" });
if (!pillBuild.success) throw Error(pillBuild.logs.join("\n"));
const pillSource = await pillBuild.outputs[0].text();
const windowBuild = await Bun.build({ entrypoints: ['src/web/comment-window.ts'], target: 'browser' });
assert(windowBuild.success);
const windowSource = await windowBuild.outputs[0].text();
const screenshots = process.env.TETHER_PASEO_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });
const source = await build.outputs[0].text(), owner = new PrivateStore(), store = new ChatStore(owner.db);
const browser = await (engineName === 'webkit' ? webkit : chromium).launch({ headless: true });
const saved = (agent = a) => store.read(JSON.stringify(["host", agent]));
let phase = "setup"; let diagnostics: (() => Promise<unknown>) | undefined;
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  diagnostics = () => page.evaluate(() => ({ events: (window as any).fixtureEvents?.slice(-25), sent: (window as any).sent?.length, lastError: (window as any).lastError, input: document.querySelector<HTMLTextAreaElement>('#a textarea[data-composer-input]')?.value }));
  page.setDefaultTimeout(10000);
  const applyTheme = async (theme: 'tether' | 'tether-dark' | 'paseo-claude' | 'custom') => {
    const colors = theme === 'custom' ? { ...themePresets.tether.colors, background: '#f7f1fa', primary: '#713a82', annotation: '#a84667' } : builtInDesign(theme)!.colors;
    const ink = contrastRatio(colors.primary, '#18212b') >= contrastRatio(colors.primary, '#ffffff') ? '#18212b' : '#ffffff';
    await page.evaluate(({ colors, dark, ink }) => {
      const root = document.documentElement;
      root.style.colorScheme = dark ? 'dark' : 'light';
      for (const [key, value] of Object.entries({ surface0: colors.background, surface1: colors.surface, surface2: colors['surface-low'], foreground: colors['on-background'], 'foreground-muted': colors['on-surface-variant'], border: colors.outline, destructive: colors.error, accent: colors.primary, 'accent-foreground': ink })) root.style.setProperty(`--colors-${key}`, value);
    }, { colors, dark: theme === 'tether-dark' || theme === 'paseo-claude', ink });
    await page.waitForTimeout(600); // Adapter's theme refresh interval.
  };
  const errors: string[] = []; page.on("pageerror", e => errors.push(e.message));
  await page.route("http://localhost/chat", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
  await page.goto("http://localhost/chat");
  let failSave = false, failRemove = false, failRead = true, failAcceptance = false;
  let holdRead: Promise<void> | undefined, releaseRead: (() => void) | undefined;
  let holdSave: Promise<void> | undefined, releaseSave: (() => void) | undefined;
  let failSaveFeedback: string | undefined;
  await page.exposeFunction("chatRpc", async (raw: unknown) => {
    const request = parseChatRequest(raw);
    if (request.operation.kind === "read" && failRead) throw Error("fixture read failure");
    if (request.operation.kind === "recordAcceptance" && failAcceptance) throw Error("fixture cleanup failure");
    if (request.operation.kind === "save") { await new Promise(r => setTimeout(r, 80)); if (failSave || request.operation.draft.feedback === failSaveFeedback) throw Error("fixture disk failure"); }
    if (request.operation.kind === "remove" && failRemove) throw Error("fixture delete failure");
    const result = store.operate(request);
    if (request.operation.kind === "read") await holdRead;
    if (request.operation.kind === "save") await holdSave;
    return result;
  });
  await page.exposeFunction("receiptRpc", async ({ host, agent, id }: { host: string; agent: string; id?: string }) => {
    const state = store.read(JSON.stringify([host, agent])), viewSend = state.sends?.find(s => s.id === id), pending = viewSend ?? state.submission;
    const accepted = pending?.messageId && await page.evaluate(id => (window as any).receipts.has(id), pending.messageId);
    return { accepted: !!accepted, state: accepted ? store.operate({ host, agent, operation: viewSend ? { kind: "recordAcceptance", messageId: pending!.messageId!, drafts: (pending as any).drafts } : { kind: "accepted", id: pending!.id, messageId: pending!.messageId! } }) : state };
  });
  await page.setContent(`<style>:root { --colors-foreground:#eee; --colors-foreground-muted:#ccc; --colors-surface0:#171717; --colors-surface1:#242424; --colors-surface2:#333; --colors-border:#666; --colors-border-accent:#aaa; --colors-accent:#e7a641; --colors-accent-foreground:#111; } body {background:var(--colors-surface0);color:var(--colors-foreground);display:flex;gap:30px;padding:30px;font:16px system-ui} .fixture-pill {height:28px;padding:0 10px;background:#444;border:2px solid #666;border-radius:6px;display:inline-flex;cursor:pointer} .fixture-pill span {font-size:14px;color:#999} section.pane {width:450px} .scroll {height:250px;overflow:auto;border:1px solid #777} .content {min-height:650px;padding:20px} p {margin-top:20px} textarea[data-composer-input] {height:70px;width:340px} .tool {width:250px;overflow:auto} pre {width:1400px}</style>
  ${["a", "b"].map(key => `<section class="pane" id="${key}"><div class="scroll" data-testid="agent-chat-scroll"><div class="content"><div data-message-id="row-${key}" data-testid="assistant-message"><p>First passage in chat ${key} with useful text.</p><p>Second passage in chat ${key}.</p><div class="tool"><pre data-pmono>Long tool line with a unique anchor and more content ${"abcdef ".repeat(50)}</pre></div></div></div></div><div data-testid="message-input-root"><textarea data-composer-input></textarea><button aria-label="Send">Send</button></div></section>`).join("")}<section id="new"><div data-testid="message-input-root"><textarea data-composer-input></textarea></div></section>`);
  await page.evaluate(async ({ source, pillSource, windowSource, a, b }) => {
    const pill = await import(URL.createObjectURL(new Blob([pillSource], { type: "text/javascript" })));
    const w = window as any; w.paseoDesktop = {}; w.zeroTimers = []; w.holdCleanup = false;
    const nativeTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: any[]) => {
      if (w.holdCleanup && delay === 0 && typeof callback === 'function') { w.zeroTimers.push(() => callback(...args)); return 0; }
      return nativeTimeout(callback, delay, ...args);
    }) as typeof window.setTimeout;
    w.releaseCleanup = () => { w.holdCleanup = false; for (const callback of w.zeroTimers.splice(0)) callback(); };
    w.fixtureEvents = []; w.sent = []; w.queues = new Map(); w.props = {}; w.receipts = new Set(); w.lose = false; w.newSends = 0;
    w.native = { async sendRequest() { const accepted = !w.rejectResponse; w.fixtureEvents.push({ action: "response", accepted }); w.rejectResponse = false; return { accepted }; }, async sendAgentMessage(agent: string, text: string, options: any = { messageId: crypto.randomUUID() }) { const response = await w.native.sendRequest({ message: { type: "send_agent_message_request", messageId: options.messageId } }); if (!response.accepted) throw Error("fixture explicit rejection"); if (w.reject) { w.reject = false; throw Error("fixture rejected"); } w.sent.push({ agent, text, options }); w.receipts.add(options.messageId); if (w.lose) { w.lose = false; throw Error("fixture lost acceptance"); } }, async fetchAgentTimeline() { return { entries: [...w.receipts].map(clientMessageId => ({ item: { type: "user_message", clientMessageId } })), hasOlder: false, startCursor: null }; }, async deleteAgent() {} };
    w.createCommentWindow = (await import(URL.createObjectURL(new Blob([windowSource], { type: 'text/javascript' })))).createCommentWindow;
    w.original = w.native.sendAgentMessage;
    for (const [key, agent] of [["a", a], ["b", b], ["new", "tab_draft"]]) {
      const input = document.querySelector<HTMLTextAreaElement>(`#${key} textarea`)!;
      const q = { read: (id: string) => w.queues.get(id) ?? [], write: (update: any) => { w.queues = update(w.queues); } };
      const p = { voiceServerId: "host", voiceAgentId: agent, client: w.native, attachments: [{ kind: "file", attachment: { type: "uploaded_file", id: "fixture-file", path: "/fixture" } }], onSubmit() {}, defaultSendBehavior: "steer", isAgentRunning: false, disabled: false, sendShortcut: "enter" };
      w.props[key] = p; w.props[key].q = q;
      Reflect.set(input, "__reactFiber$fixture", { memoizedProps: p, memoizedState: { memoizedState: [q, []] } });
      const send = async (alternate = false) => {
        w.fixtureEvents.push({ action: "gesture", key, text: input.value, alternate });
        if (key === "new") { w.newSends++; input.value = ""; return; }
        if (w.unhandled || input.disabled || p.disabled || (input.getAttribute("aria-expanded") === "true")) return;
        const text = input.value.trim(); if (!text) return; input.value = "";
        if (p.isAgentRunning && ((p.defaultSendBehavior === "queue") !== alternate)) { q.write((before: Map<string, any[]>) => new Map(before).set(agent, [...(before.get(agent) ?? []), { id: crypto.randomUUID(), text, attachments: p.attachments }])); return; }
        try { const wireAttachments = p.attachments.map((x: any) => x.attachment); if (w.encodeReject) { w.encodeReject = false; throw Error("fixture image encoding failure"); } if (w.encodeDelay) await new Promise(r => setTimeout(r, w.encodeDelay)); await w.native.sendAgentMessage(agent, text, { messageId: crypto.randomUUID(), activeTurnBehavior: p.defaultSendBehavior, images: [{ data: "fixture-png", mimeType: "image/png" }], attachments: wireAttachments }); }
        catch (error) { w.lastError = String(error); input.value = text; w.fixtureEvents.push({ action: "failure", error: String(error), text }); }
      };
      input.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !e.defaultPrevented && (p.sendShortcut !== "mod-enter" || e.metaKey || e.ctrlKey)) { e.preventDefault(); void send((e.metaKey || e.ctrlKey) && p.sendShortcut !== "mod-enter"); } });
      const button = document.querySelector<HTMLButtonElement>(`#${key} button`);
      if (button) { button.onclick = () => { void send(); }; Reflect.set(button, "__reactFiber$fixture", { memoizedProps: { onDefaultSendAction() {}, submitAccessibilityLabel: "Send", shouldShow: true } }); }
    }
    w.drain = async (agent: string) => {
      const item = w.queues.get(agent)?.[0]; if (!item) return;
      w.queues.set(agent, w.queues.get(agent).slice(1));
      try { await w.native.sendAgentMessage(agent, item.text, { messageId: crypto.randomUUID(), activeTurnBehavior: "steer", images: [], attachments: item.attachments.map((x: any) => x.attachment) }); }
      catch (e) { w.queues.set(agent, [item, ...(w.queues.get(agent) ?? [])]); throw e; }
    };
    const module = await import(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    w.start = () => module.startChatAnnotations({ rpc: (contract: any, input: any) => contract.name === "tether.chat-reconcile" ? w.receiptRpc(input) : w.chatRpc(input) }, () => "fixture-generation", (() => {
      const hosts = new Map();
      return {
        update(key: string, input: HTMLTextAreaElement, panel: HTMLElement, label: string, visible: boolean) {
          let host = hosts.get(key);
          if (!host) { host = document.createElement('details'); host.dataset.tetherChat = 'collection-host'; const padded = document.createElement('div'); padded.style.padding = '12px'; padded.append(panel); const summary = document.createElement('summary'); summary.setAttribute('role', 'button'); summary.className = 'fixture-pill'; summary.innerHTML = '<div><div></div></div><span></span>'; summary.addEventListener('pointerover', () => { summary.dataset.tooltipShown = 'true'; }); host.append(summary, padded); host.releasePill = pill.styleComposerPillIcon(summary.querySelector('div div'));  input.closest('[data-testid="message-input-root"]')!.before(host); hosts.set(key, host); }
          host.querySelector('summary span').textContent = String(parseInt(label, 10) || 0); host.hidden = !visible;
        },
        remove(key: string) { hosts.get(key)?.releasePill(); hosts.get(key)?.remove(); hosts.delete(key); },
        dispose() { for (const host of hosts.values()) { host.releasePill(); host.remove(); } hosts.clear(); },
      };
    })());
    w.stop = w.start();
  }, { source, pillSource, windowSource, a, b });
  const input = page.locator('#a textarea[data-composer-input]');
  const sendButton = page.locator('#a button[aria-label="Send"]');
  const card = page.locator('[data-tether-chat="card"]');
  const waitSaved = async (count: number, feedback?: string) => {
    for (let i = 0; i < 100; i++) {
      if (saved().drafts.length === count && (feedback === undefined || saved().drafts[0]?.feedback === feedback)) return;
      await page.waitForTimeout(100);
    }
    assert.fail(`Saved drafts did not reach ${count}, ${feedback}: ${JSON.stringify(saved())}`);
  };
  const select = async () => {
    await page.evaluate(() => {
      const text = document.querySelector('#a [data-message-id] p')!.firstChild!;
      const range = document.createRange(); range.selectNodeContents(text);
      getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await page.getByRole('button', { name: 'Comment', exact: true }).click();
  };
  const comment = async (text: string, finish = true) => {
    phase = `comment: ${text}`;
    await select(); await card.locator('textarea').fill(text);
    if (finish) { await card.getByRole('button', { name: 'Comment', exact: true }).click(); await card.waitFor({ state: 'detached' }); }
  };
  const send = async (text: string, gesture: 'enter' | 'click' = 'enter') => {
    phase = `send: ${text}`;
    await input.fill(text);
    if (gesture === 'click') await sendButton.click(); else await input.press('Enter');
  };
  const sentCount = () => page.evaluate(() => (window as any).sent.length);
  const latest = () => page.evaluate(() => (window as any).sent.at(-1));
  const waitCount = (n: number) => page.waitForFunction(n => (window as any).sent.length === n, n);
  const openPanel = async () => { if (await page.locator('#a details').getAttribute('open') === null) await page.locator('#a summary').click(); };

  // Startup and refresh failures never gate either native send gesture.
  await page.waitForFunction(() => document.querySelector('#a [aria-live]')?.textContent?.includes('fixture read failure'));
  await send('startup Enter'); await send('startup click', 'click'); await waitCount(2);
  await send('after failed refresh'); await send('after failed refresh click', 'click'); await waitCount(4);
  failRead = false;
  await comment('saved feedback'); await waitSaved(1, 'saved feedback');
  await input.fill('with saved annotation'); await sendButton.click(); await waitCount(5); await waitSaved(0);
  const successful = await latest();
  assert.equal(successful.text, ['with saved annotation', formatDrafts([{ id: 'ignored', quote: 'First passage in chat a with useful text.', feedback: 'saved feedback', from: 'assistant' }])].join('\n\n'));
  assert.equal(successful.options.images[0].data, 'fixture-png');
  assert.deepEqual(successful.options.attachments, [{ type: 'uploaded_file', id: 'fixture-file', path: '/fixture' }]);

  // Latest open-editor text joins Enter synchronously, despite failed storage.
  failSave = true;
  await comment('unsaved local'); await openPanel();
  await page.getByText('Not saved. Send can include this version; Go cannot yet. Reloading may lose it.', { exact: true }).waitFor();
  assert.equal(saved().drafts.length, 0);
  await page.locator('#a [data-tether-chat="batch"] button[aria-label="Edit annotation 1"]').click();
  await card.locator('textarea').fill('latest open editor text');
  await send('local with attachment'); await waitCount(6); await card.waitFor({ state: 'detached' });
  assert.match((await latest()).text, /latest open editor text/);
  assert.equal((await latest()).text.match(/<chat-selection/g).length, 1);
  failSave = false; await waitSaved(0);

  // Failed saves retry automatically; warnings apply to edits as well as new drafts.
  failSave = true; await comment('retry new'); await openPanel();
  await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  failSave = false; await waitSaved(1, 'retry new');
  await page.waitForFunction(() => !document.querySelector('#a [data-tether-chat="batch"]')?.textContent?.includes('Not saved.'));
  failSave = true;
  await page.locator('#a [data-tether-chat="badge"]').click(); await card.locator('textarea').fill('retry edit');
  await card.getByRole('button', { name: 'Save', exact: true }).click(); await card.waitFor({ state: 'detached' });
  assert.equal(saved().drafts[0].feedback, 'retry new'); // Go still sees the older version.
  await page.getByRole('button', { name: 'Retry', exact: true }).waitFor();
  failSave = false; await waitSaved(1, 'retry edit');
  await send('after retry', 'click'); await waitCount(7); await waitSaved(0);

  // A delayed saved response cannot restore a delivered draft.
  holdSave = new Promise<void>(resolve => { releaseSave = resolve; });
  await comment('slow save');
  await waitSaved(1, 'slow save');
  await send('send before save response'); await waitCount(8);
  releaseSave!(); holdSave = undefined; await waitSaved(0);
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === '0');

  // A delayed read preserves the newer local edit and external Go acceptance.
  await comment('before delayed read'); await waitSaved(1);
  holdRead = new Promise<void>(resolve => { releaseRead = resolve; });
  await page.waitForTimeout(2200);
  await page.locator('#a [data-tether-chat="badge"]').click(); await card.locator('textarea').fill('newer than read');
  await card.getByRole('button', { name: 'Save', exact: true }).click(); await card.waitFor({ state: 'detached' });
  releaseRead!(); holdRead = undefined; await waitSaved(1, 'newer than read');
  const external = captureTurnAnnotations(store, { host: 'host', agent: a }, 'external-go', '<tether-turn path="/tmp/doc.md" />');
  external.dispatch('external-go', { messageId: 'external-go', activeTurnBehavior: 'steer' }); external.accepted('external-go');
  await page.waitForFunction(() => document.querySelector('#a summary')?.textContent === '0');

  // Preserve a newer unsaved edit when Go accepts its older saved version.
  await comment('Go saved version'); await waitSaved(1);
  failSave = true;
  await page.locator('#a [data-tether-chat="badge"]').click(); await card.locator('textarea').fill('Send local version');
  await card.getByRole('button', { name: 'Save', exact: true }).click(); await card.waitFor({ state: 'detached' });
  const go = captureTurnAnnotations(store, { host: 'host', agent: a }, 'go-old', '<tether-turn path="/tmp/doc.md" />');
  assert.match(go.text, /Go saved version/); assert(!go.text.includes('Send local version'));
  go.dispatch('go-old', { messageId: 'go-old', activeTurnBehavior: 'steer' }); go.accepted('go-old');
  await page.waitForTimeout(2500);
  await send('after Go old version'); await waitCount(9); assert.match((await latest()).text, /Send local version/);
  failSave = false; await waitSaved(0);

  // Native queue owns a snapshot; another ordinary send does not attach it twice.
  await comment('queued snapshot'); await waitSaved(1);
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = true; w.props.a.defaultSendBehavior = 'queue'; });
  await send('native queue', 'click');
  await page.waitForFunction(a => (window as any).queues.get(a)?.length === 1, a);
  const queued = await page.evaluate(a => (window as any).queues.get(a)[0], a);
  assert.match(queued.text, /queued snapshot/); assert.equal(queued.text.match(/<chat-selection/g).length, 1);
  await openPanel(); assert(await page.getByRole('button', { name: 'Remove all annotations', exact: true }).isDisabled());
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer'; });
  await send('separate ordinary'); await waitCount(10); assert.equal((await latest()).text, 'separate ordinary');
  // Queue carrier survives plugin reload without a service-side capture prerequisite.
  await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await page.waitForTimeout(700);
  await page.evaluate(a => (window as any).drain(a), a); await waitCount(11); await waitSaved(0);
  assert.equal((await latest()).text, queued.text); assert.equal((await latest()).options.attachments.length, 1);
  assert(!JSON.stringify(await latest()).includes('tether-annotation-batch'));

  // Queue cancellation returns comments to the next send.
  await comment('cancelled queue'); await waitSaved(1);
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = true; w.props.a.defaultSendBehavior = 'queue'; });
  await send('cancel queue');
  await page.evaluate(a => { const w = window as any; w.props.a.q.write((before: Map<string, any[]>) => new Map(before).set(a, [])); w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer'; }, a);
  await page.waitForTimeout(100); await send('after cancellation'); await waitCount(12); await waitSaved(0);
  assert.match((await latest()).text, /cancelled queue/);

  // Native editing retains its text, attachments and snapshot, excluding newer comments.
  await comment('queue edit original'); await waitSaved(1);
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = true; w.props.a.defaultSendBehavior = 'queue'; });
  await send('edit me');
  await page.evaluate(a => {
    const w = window as any, item = w.queues.get(a)[0], button = document.createElement('button'); button.id = 'queue-edit'; button.setAttribute('aria-label', 'Edit queue');
    const edit = () => { w.props.a.q.write((before: Map<string, any[]>) => new Map(before).set(a, [])); const input = document.querySelector<HTMLTextAreaElement>('#a textarea[data-composer-input]')!; input.value = item.text; w.props.a.attachments = item.attachments.filter((x: any) => !x.attachment?.id?.startsWith('tether-annotation-batch:')); };
    Reflect.set(button, '__reactFiber$fixture', { memoizedProps: { item, onEdit: edit, editLabel: 'Edit queue' } }); button.onclick = edit; document.body.append(button);
  }, a);
  await page.locator('#queue-edit').click();
  await comment('newer than queue edit'); await waitSaved(2);
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer'; });
  await input.press('Enter'); await waitCount(13); await waitSaved(1, 'newer than queue edit');
  assert.equal((await latest()).text.match(/<chat-selection/g).length, 1);
  assert(!(await latest()).text.includes('newer than queue edit'));
  await send('next comments'); await waitCount(14); await waitSaved(0);

  // Native rejection preserves text; uncertainty blocks only retrying that snapshot.
  await comment('rejected annotation'); await waitSaved(1);
  await page.evaluate(() => { (window as any).reject = true; (window as any).holdCleanup = true; });
  await send('rejected'); await page.waitForFunction(() => (window as any).lastError?.includes('fixture rejected'));
  const rejectedText = await input.inputValue(); assert.match(rejectedText, /rejected annotation/);
  phase = 'retry: uncertain rejection';
  await input.press('Enter'); await page.evaluate(() => (window as any).releaseCleanup()); await page.waitForTimeout(100); assert.equal(await sentCount(), 14);
  assert.match(await page.evaluate(() => (window as any).lastError), /uncertain/, 'Retry must retain its single snapshot identity');
  assert.equal(await input.inputValue(), rejectedText, 'An older gesture cleanup must preserve the uncertain retry snapshot');
  await send('unrelated after rejection', 'click'); await waitCount(15); assert.equal((await latest()).text, 'unrelated after rejection');

  // Lost acceptance recovers from history after reload, without an automatic resend.
  await comment('lost response annotation'); await waitSaved(2);
  await page.evaluate(() => { const w = window as any; w.lose = true; w.lastError = null; });
  await send('lost response'); await waitCount(16);
  await page.waitForFunction(() => (window as any).lastError?.includes('lost acceptance'));
  await page.waitForTimeout(2500); // persist observation, independent of transport
  await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await page.waitForTimeout(700); await openPanel();
  await page.getByRole('button', { name: 'Check acceptance', exact: true }).click();
  await waitSaved(1, 'rejected annotation'); assert.equal(await sentCount(), 16);
  assert.equal(await input.inputValue(), '');

  // An accepted transport stays successful when recording acceptance fails.
  failAcceptance = true;
  await comment('cleanup failure'); await waitSaved(2);
  await send('accepted cleanup failure'); await waitCount(17);
  await page.waitForFunction(() => document.querySelector('#a [aria-live]')?.textContent?.includes('cleanup failure'));
  await send('ordinary during cleanup failure', 'click'); await waitCount(18); assert.equal((await latest()).text, 'ordinary during cleanup failure');
  failAcceptance = false; await waitSaved(1, 'rejected annotation');

  // Unhandled events undo only an unchanged insertion; modified typing survives.
  await page.evaluate(() => { (window as any).unhandled = true; });
  await comment('unhandled local'); await waitSaved(2);
  await send('not handled'); await page.waitForTimeout(100); assert.equal(await input.inputValue(), 'not handled'); assert.equal(await sentCount(), 18);
  await input.evaluate(el => el.addEventListener('keydown', e => { if ((e as KeyboardEvent).key === 'Enter') (el as HTMLTextAreaElement).value += ' later typing'; }, { once: true }));
  await send('preserve'); await page.waitForTimeout(100); assert.equal(await input.inputValue(), 'preserve later typing');
  await input.fill('/command'); await input.press('Enter'); assert.equal(await input.inputValue(), '/command');
  await input.fill('autocomplete'); await input.evaluate(el => el.setAttribute('aria-expanded', 'true')); await input.press('Enter'); assert.equal(await input.inputValue(), 'autocomplete'); await input.evaluate(el => el.removeAttribute('aria-expanded'));
  await input.fill('composition'); await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true }); assert.equal(await input.inputValue(), 'composition');
  await page.evaluate(() => { const w = window as any; w.props.a.sendShortcut = 'mod-enter'; });
  await input.fill('plain enter'); await input.press('Enter'); assert.equal(await input.inputValue(), 'plain enter\n');
  await page.evaluate(() => { (window as any).props.a.sendShortcut = 'enter'; (window as any).unhandled = false; (window as any).encodeDelay = 100; });
  await send('slow image encoding'); await waitCount(19); await waitSaved(1, 'rejected annotation');
  assert.match((await latest()).text, /unhandled local/);
  await page.evaluate(() => { (window as any).encodeDelay = 0; });

  // Available and unavailable reloads leave ordinary sending usable.
  failRead = true;
  await page.evaluate(() => { const w = window as any; w.stop(); w.stop = w.start(); });
  await send('reload unavailable'); await send('reload unavailable click', 'click'); await waitCount(21);
  failRead = false;
  await page.waitForTimeout(2500);
  // The uncertain rejected version is owned after loading; unrelated messages work.
  await send('reload available', 'click'); await waitCount(22);
  assert.equal((await latest()).text, 'reload available');
  await comment('explicit rejection retry'); await waitSaved(2);
  await page.evaluate(() => { (window as any).rejectResponse = true; (window as any).lastError = null; (window as any).holdCleanup = true; });
  await send('explicit rejection'); await page.waitForFunction(() => (window as any).lastError?.includes('explicit rejection'));
  // An unrelated queue update must not release a prepared transport retry.
  await page.evaluate(() => { const w = window as any; w.props.a.q.write((before: Map<string, any[]>) => new Map(before)); w.zeroTimers.pop()(); });
  phase = 'retry: explicit rejection';
  await input.press('Enter'); await page.evaluate(() => (window as any).releaseCleanup()); await waitCount(23); await waitSaved(1, 'rejected annotation');
  assert.equal((await latest()).text.match(/<chat-selection/g).length, 1);
  assert.match((await latest()).text, /explicit rejection retry/);
  await comment('alternate queue'); await waitSaved(2);
  await input.fill('disabled gesture'); await input.evaluate(el => { (el as HTMLTextAreaElement).disabled = true; });
  await input.dispatchEvent('keydown', { key: 'Enter' }); assert.equal(await input.inputValue(), 'disabled gesture');
  await input.evaluate(el => { (el as HTMLTextAreaElement).disabled = false; });
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = true; w.props.a.defaultSendBehavior = 'steer'; });
  await input.fill('alternate queue prose'); await input.press('Control+Enter');
  await page.waitForFunction(a => (window as any).queues.get(a)?.length === 1, a);
  await page.evaluate(a => (window as any).drain(a), a); await waitCount(24); await waitSaved(1, 'rejected annotation');
  assert.match((await latest()).text, /alternate queue/);
  await comment('alternate immediate'); await waitSaved(2);
  await page.evaluate(() => { (window as any).props.a.defaultSendBehavior = 'queue'; });
  await input.fill('alternate immediate prose'); await input.press('Control+Enter'); await waitCount(25); await waitSaved(1, 'rejected annotation');
  assert.match((await latest()).text, /alternate immediate/);
  await comment('pre-transport retry'); await waitSaved(2);
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer'; w.encodeReject = true; w.lastError = null; });
  await send('encoding retry'); await page.waitForFunction(() => (window as any).lastError?.includes('image encoding failure'));
  await input.press('Enter'); await waitCount(26); await waitSaved(1, 'rejected annotation');
  assert.match((await latest()).text, /pre-transport retry/); assert.equal((await latest()).text.match(/<chat-selection/g).length, 1);
  await comment('queue rejection then cancellation'); await waitSaved(2);
  await page.evaluate(() => { const w = window as any; w.props.a.isAgentRunning = true; w.props.a.defaultSendBehavior = 'queue'; });
  await send('queued rejection');
  await page.evaluate(async a => { const w = window as any; w.rejectResponse = true; try { await w.drain(a); } catch {} }, a);
  await page.evaluate(a => { const w = window as any; w.props.a.q.write((before: Map<string, any[]>) => new Map(before).set(a, [])); w.props.a.isAgentRunning = false; w.props.a.defaultSendBehavior = 'steer'; }, a);
  await page.waitForTimeout(100);
  await send('after rejected queue cancellation'); await waitCount(27); await waitSaved(1, 'rejected annotation');
  assert.match((await latest()).text, /queue rejection then cancellation/);
  assert.equal((await latest()).text.match(/<chat-selection/g).length, 1);
  await page.evaluate(() => (window as any).stop());
  assert.equal(await page.locator('[data-tether-chat]').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).native.sendAgentMessage === (window as any).original), true);
  assert.deepEqual(errors, []);
  console.log(`PASS ${engineName}: nonblocking Enter/click, local/open-editor comments, attachments, automatic retries, delayed reads/saves, Go versions, native queue ownership/reload/edit/cancel, rejection, lost acceptance, cleanup failure, gesture guards and teardown.`);
} catch (error) { console.error(`Failed phase: ${phase}`, JSON.stringify(await diagnostics?.())); throw error; } finally { await browser.close(); owner.close(); }
