import "./no-system-browser";
/** Installed editor and native dispatch/queue functions, isolated from app/profile state.
 * Optional argument: a Paseo web entry bundle, for checking a release other than the installed one.
 * Paseo 0.19 queues on the host through `sendAgentMessage`; earlier releases queue in the client. */
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { installedPaseo } from './fixtures/installed-paseo';
const selected = process.argv.find(a => a.startsWith('--engine='))?.slice(9);
if (!selected) {
  for (const name of ['chromium', 'webkit']) {
    const child = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2), `--engine=${name}`], { stdout: 'inherit', stderr: 'inherit', timeout: 60_000 });
    assert.equal(await child.exited, 0, name);
  }
  process.exit(0);
}
const { source, ids } = await installedPaseo(process.argv.slice(2).find(a => !a.startsWith('--')));
// Matched by shape, not minified names, which change between Paseo builds.
function moduleId(signature: string | RegExp) {
  const matches = source.split('\n__d(').filter(body => typeof signature === 'string' ? body.includes(signature) : signature.test(body));
  assert.equal(matches.length, 1, `Installed boundary changed: ${signature}`);
  return Number(/},(\d+),\[[\d,]*\]\);\s*$/.exec(matches[0])![1]);
}
// Paseo 0.22 reads the textarea through a function; earlier releases read its ref.
const editor = moduleId(/getText:\(\)=>\{const (?:\w+=\w+\.current,\w+=\w+\?\.value|\w+=\w+\(\)\?\.value)\?\?\w+\.current/);
const actions = moduleId('e.dispatchComposerAgentMessage=async function');
// Both native Send and Queue must still read the live editor ref.
assert.match(source, /getText\(\)\?\?\w+\.current;.*?value:\w+,attachments:/);
assert.match(source, /value:\w+\.current\?\.getText\(\)\?\?\w+\.current,attachments:/);
const build = await Bun.build({ entrypoints: ['integrations/paseo/chat/client.ts'], target: 'browser' });
assert(build.success); const plugin = await build.outputs[0].text();
const server = Bun.serve({ port: 0, fetch: req => new URL(req.url).pathname === '/host.js'
  ? new Response(source, { headers: { 'content-type': 'text/javascript' } })
  : new Response('<!doctype html><div id="root"></div><script src="/host.js"></script>', { headers: { 'content-type': 'text/html' } }) });
const browser = await (selected === 'webkit' ? webkit : chromium).launch();
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  await page.goto(server.url.toString());
  await page.evaluate(async ({ ids, editor, actions, plugin }) => {
    const w = window as any, r = w.__r; r(ids.theme);
    const React = r(ids.react), { EditingTextInput } = r(editor), native = r(actions);
    w.hostQueue = typeof native.enqueueComposerAgentMessage === 'function';
    const uploadImages = async () => { await new Promise(resolve => setTimeout(resolve, 30)); return []; };
    w.paseoDesktop = {}; w.sent = []; w.optimistic = []; w.queues = new Map(); w.offline = false;
    w.saved = { drafts: [], submission: null }; w.agent = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const client = w.client = { async sendAgentMessage(agent: string, text: string, options: any) { w.sent.push({ agent, text, options }); }, async fetchAgentTimeline() { return { entries: [], hasOlder: false }; } };
    const q = w.q = { read: (id: string) => w.queues.get(id) ?? [], write: (update: any) => { w.queues = update(w.queues); } };
    const attachments = w.attachments = [{ kind: 'file', attachment: { type: 'uploaded_file', id: 'fixture', path: '/fixture' } }];
    const props = w.props = { voiceServerId: 'host', voiceAgentId: w.agent, client, attachments, onSubmit() {}, defaultSendBehavior: 'steer', isAgentRunning: false };
    function Harness(p: any) {
      React.useMemo(() => q, []);
      const ref = React.useRef(null); w.editor = ref;
      const send = (queue = false) => {
        const text = ref.current.getText();
        if (!text.trim()) return;
        if (w.blockSend) { if (w.appendNext) ref.current.replaceText(text + 'later'); return; }
        ref.current.reset();
        if (queue && w.hostQueue) { void native.enqueueComposerAgentMessage({ agentId: w.agent, text, attachments, client, uploadImages }); return; }
        if (queue) { native.queueComposerMessage({ agentId: w.agent, text, attachments, queue: q }); return; }
        void native.dispatchComposerAgentMessage({ agentId: w.agent, text, attachments, client, activeTurnBehavior: p.defaultSendBehavior, uploadImages,
          submission: { begin(_agent: string, message: any) { w.optimistic.push(message); }, accept() {}, reject() {} } });
      };
      return React.createElement('div', { 'data-testid': 'message-input-root' },
        React.createElement(EditingTextInput, { ref, multiline: true, dataSet: { composerInput: 'true' }, onChangeText() {}, onKeyPress: (e: any) => { if (e.nativeEvent.key === 'Enter' && !e.nativeEvent.shiftKey) { e.preventDefault(); send(e.nativeEvent.metaKey || e.nativeEvent.ctrlKey || p.defaultSendBehavior === 'queue'); } } }),
        React.createElement(SendButton, { onDefaultSendAction: () => send(p.defaultSendBehavior === 'queue'), submitAccessibilityLabel: 'Send', shouldShow: true }));
    }
    function SendButton(p: any) { return React.createElement('button', { onClick: p.onDefaultSendAction, 'aria-label': 'Send' }, 'Send'); }
    r(ids.reactDOM).createRoot(document.querySelector('#root')).render(React.createElement(Harness, props));
    const pluginModule = await import(URL.createObjectURL(new Blob([plugin], { type: 'text/javascript' })));
    w.start = () => pluginModule.startChatAnnotations({ async rpc(contract: any, input: any) {
      if (w.offline) throw Error('offline');
      const op = input.operation;
      if (op?.kind === 'read' && w.readGate) await w.readGate;
      if (op?.kind === 'save') { w.saved.drafts = [...w.saved.drafts.filter((d: any) => d.id !== op.draft.id), op.draft]; }
      if (op?.kind === 'stageBatch') w.saved.drafts = w.saved.drafts.filter((d: any) => !op.batch.draftIds.includes(d.id));
      return structuredClone(w.saved);
    },
    // A composer's chat subscription, as the plugin serves it: one event at once, so the composer reads.
    subscribe(_contract: any, _input: any, onEvent: (event: unknown) => void) {
      queueMicrotask(() => onEvent({ revision: null }));
      return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
    } }, () => 'test', { update() {}, remove() {}, dispose() {} });
    w.seed = (feedback: string) => { w.saved.drafts = [{ id: crypto.randomUUID(), quote: 'installed editor passage', feedback }]; };
  }, { ids, editor, actions, plugin });
  await page.locator('textarea[data-composer-input]').waitFor();
  await page.evaluate(() => { const w = window as any; w.stop = w.start(); });
  const input = page.locator('textarea');
  for (const mode of ['Enter', 'button']) {
    await input.fill(`plain ${mode}`);
    if (mode === 'Enter') await input.press('Enter'); else await page.getByRole('button', { name: 'Send', exact: true }).click();
  }
  await page.waitForFunction(() => (window as any).sent.length === 2);
  assert.deepEqual(await page.evaluate(() => (window as any).sent.map((s: any) => s.text)), ['plain Enter', 'plain button']);
  await page.evaluate(() => {
    const w = window as any; w.stop(); w.seed('restored after delayed read');
    w.readGate = new Promise(resolve => { w.releaseRead = resolve; }); w.stop = w.start();
  });
  await input.fill('plain before restoration'); await input.press('Enter');
  await page.waitForFunction(() => (window as any).sent.at(-1).text === 'plain before restoration');
  await page.evaluate(() => { const w = window as any; w.readGate = null; w.releaseRead(); });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => (window as any).sent.at(-1).text), 'plain before restoration');
  for (const mode of ['Enter', 'button', 'alternate-queue']) {
    await page.evaluate(mode => { const w = window as any; w.stop(); w.seed(`note ${mode}`); w.stop = w.start(); }, mode);
    await page.waitForTimeout(100);
    await input.fill(`message ${mode}`);
    if (mode === 'Enter') await input.press('Enter');
    else if (mode === 'button') await page.getByRole('button', { name: 'Send', exact: true }).click();
    else await input.press('Control+Enter');
    if (mode === 'alternate-queue' && await page.evaluate(() => (window as any).hostQueue)) {
      await page.waitForFunction(() => (window as any).sent.at(-1).text.includes('note alternate-queue'));
      const sent = await page.evaluate(() => (window as any).sent.at(-1));
      assert.equal(sent.options.activeTurnBehavior, 'queue'); assert.equal(sent.options.attachments[0].id, 'fixture');
      assert.equal((sent.text.match(/<chat-selection/g) ?? []).length, 1); assert.ok(!JSON.stringify(sent).includes('tether-annotation-batch'));
    } else if (mode === 'alternate-queue') {
      await page.waitForFunction(() => (window as any).q.read((window as any).agent).length === 1);
      const row = await page.evaluate(() => (window as any).q.read((window as any).agent)[0]);
      assert.match(row.text, /note alternate-queue/);
      await page.evaluate(async actions => {
        const w = window as any, native = w.__r(actions), row = w.q.read(w.agent)[0];
        await native.sendQueuedComposerMessageNow({ agentId: w.agent, messageId: row.id, queue: w.q,
          submitMessage: ({ text, attachments }: any) => native.dispatchComposerAgentMessage({ agentId: w.agent, text, attachments, client: w.client, activeTurnBehavior: 'interrupt', uploadImages: async () => [],
            submission: { begin(_agent: string, message: any) { w.optimistic.push(message); }, accept() {}, reject() {} } }) });
      }, actions);
      const sent = await page.evaluate(() => (window as any).sent.at(-1));
      assert.equal(sent.text, row.text); assert.equal(sent.options.activeTurnBehavior, 'interrupt');
      assert.equal(sent.options.attachments.length, 1); assert.ok(!JSON.stringify(sent).includes('tether-annotation-batch'));
    } else {
      await page.waitForFunction(mode => (window as any).sent.at(-1).text.includes(`note ${mode}`), mode);
      const pair = await page.evaluate(() => { const w = window as any; return [w.optimistic.at(-1), w.sent.at(-1)]; });
      assert.equal(pair[0].text, pair[1].text); assert.equal(pair[1].options.attachments[0].id, 'fixture');
      assert.equal(pair[1].options.activeTurnBehavior, 'steer');
      assert.equal((pair[1].text.match(/<chat-selection/g) ?? []).length, 1);
    }
  }
  for (const appendNext of [false, true]) {
    await page.evaluate(appendNext => { const w = window as any; w.stop(); w.seed('not dispatched'); w.blockSend = true; w.appendNext = appendNext; w.stop = w.start(); }, appendNext);
    await page.waitForTimeout(100); await input.fill('not sent'); await input.press('Enter');
    await page.waitForTimeout(50);
    assert.equal(await input.inputValue(), appendNext ? 'not sentlater' : 'not sent');
  }
  await page.evaluate(() => { const w = window as any; w.stop(); w.blockSend = false; w.offline = true; w.saved.drafts = []; w.stop = w.start(); });
  await input.fill('plain offline'); await input.press('Enter');
  await page.waitForFunction(() => (window as any).sent.at(-1).text === 'plain offline');
  assert.equal(await page.getByRole('button', { name: /Check status|Check acceptance|Restore queued batch/ }).count(), 0);
  const queuePath = await page.evaluate(() => (window as any).hostQueue) ? 'host queue' : 'client queue, Send now interrupts';
  console.log(`PASS ${selected}: installed EditingTextInput live insertion, original Enter/button/alternate queue (${queuePath}), native optimistic/transport equality, attachments, immediate plain send offline.`);
} finally { await browser.close(); server.stop(true); }
