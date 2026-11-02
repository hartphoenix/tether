/** Execute the installed editor and native send/queue actions without starting Paseo. */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { installedPaseo } from './fixtures/installed-paseo';
import { queuedBatch } from '../integrations/paseo/chat/queue';
import { hasCompletedReceipt, receiptDigest, receiptRequest } from '../integrations/paseo/chat/receipts';
const { source, ids } = await installedPaseo(process.argv[2]);
function moduleId(signature: string) {
  const matches = source.split('\n__d(').filter(body => body.includes(signature));
  assert.equal(matches.length, 1, `Installed module ${signature}`);
  return Number(/},(\d+),\[[\d,]*\]\);\s*$/.exec(matches[0])![1]);
}
const editor = moduleId('getText:()=>{const t=b.current,n=t?.value??I.current');
const actions = moduleId('e.dispatchComposerAgentMessage=async function');
const shortcuts = moduleId('e.resolveMessageInputEnterAction=function');
const build = await Bun.build({ entrypoints: ['integrations/paseo/chat/native.ts'], target: 'browser' });
assert(build.success);
const helper = await build.outputs[0].text();
const queueBuild = await Bun.build({ entrypoints: ['integrations/paseo/chat/queue.ts'], target: 'browser' });
assert(queueBuild.success);
const queueSource = await queueBuild.outputs[0].text();
const snapshot = { id: 'annotation-snapshot', prose: 'prose', text: 'prose\n\n<chat-selection>\n  text: "quote"\n  feedback: "local feedback"\n</chat-selection>', attachments: [{ kind: 'file', attachment: { type: 'uploaded_file', id: 'file', path: '/fixture' } }], draftIds: ['draft'], drafts: [{ id: 'draft', quote: 'quote', feedback: 'local feedback', revision: 1 }], messageId: null, wire: null, state: 'prepared' as const };
const row = JSON.parse(JSON.stringify(queuedBatch(snapshot, 'host', 'agent')));
const server = Bun.serve({ port: 0, fetch: request => new URL(request.url).pathname === '/host.js'
  ? new Response(source, { headers: { 'content-type': 'text/javascript' } })
  : new Response('<!doctype html><div id="root"></div><button id="send">Send</button><script src="/host.js"></script>', { headers: { 'content-type': 'text/html' } }) });
const browser = await chromium.launch();
const home = await mkdtemp('/tmp/tether-chat-installed-');
try {
  const page = await browser.newPage();
  await page.goto(server.url.toString());
  await page.evaluate(async ({ ids, editor, actions, shortcuts, helper, queueSource, row }) => {
    const w = window as any, r = w.__r, React = r(ids.react);
    w.queueHelpers = await import(URL.createObjectURL(new Blob([queueSource], { type: "text/javascript" })));
    const native = r(actions); w.native = native; w.row = row;
    const editing = React.createRef(); w.editing = editing; w.payloads = []; w.optimistic = [];
    w.helpers = await import(URL.createObjectURL(new Blob([helper], { type: 'text/javascript' })));
    const submit = async () => {
      const text = editing.current.getText();
      await native.dispatchComposerAgentMessage({ agentId: 'agent', text, attachments: row.attachments, activeTurnBehavior: 'steer', encodeImages: async () => [], submission: { begin(_agent: string, message: any) { w.optimistic.push(message); }, accept() {}, reject() {} }, client: { async sendAgentMessage(agent: string, text: string, options: any) { const identity = w.queueHelpers.stripBatchCarrier(options); w.payloads.push({ agent, text, options, id: identity.id }); } } });
    };
    r(ids.reactDOM).createRoot(document.querySelector('#root')).render(React.createElement(r(editor).EditingTextInput, {
      ref: editing, multiline: true, initialValue: 'prose', dataSet: { composerInput: '' },
      onKeyPress: (e: any) => { if (e.nativeEvent.key === 'Enter' && r(shortcuts).resolveMessageInputEnterAction({ submitOnEnter: true, sendShortcut: 'enter', shiftKey: e.shiftKey, metaKey: e.metaKey, ctrlKey: e.ctrlKey, isAgentRunning: false }) === 'default-send') { e.preventDefault(); void submit(); } },
    }));
    document.querySelector<HTMLButtonElement>('#send')!.onclick = () => { void submit(); };
    // Synchronous insertion lets the original event reach the installed editor/actions.
    const inject = () => { const input = document.querySelector<HTMLTextAreaElement>('textarea')!; if (input.value === 'prose') w.helpers.replaceText(input, row.text); };
    document.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && !e.shiftKey) inject(); }, true);
    document.querySelector('#send')!.addEventListener('click', inject, true);
  }, { ids, editor, actions, shortcuts, helper, queueSource, row });
  await page.locator('textarea').waitFor();
  await page.locator('textarea').press('Enter');
  await page.waitForFunction(() => (window as any).payloads.length === 1);
  await page.locator('textarea').fill('prose'); await page.locator('#send').click();
  await page.waitForFunction(() => (window as any).payloads.length === 2);
  const immediate = await page.evaluate(() => ({ payloads: (window as any).payloads, optimistic: (window as any).optimistic }));
  for (let i = 0; i < 2; i++) {
    assert.equal(immediate.payloads[i].id, snapshot.id);
    assert.equal(immediate.optimistic[i].attachments.length, 1);
    assert.equal(immediate.payloads[i].text, snapshot.text);
    assert.equal(immediate.optimistic[i].text, snapshot.text);
    assert.deepEqual(immediate.payloads[i].options.attachments, [snapshot.attachments[0].attachment]);
    assert.equal(immediate.payloads[i].options.activeTurnBehavior, 'steer');
  }
  const queued = await page.evaluate(async () => {
    const w = window as any, native = w.native; let rows = new Map([['agent', [w.row]]]), sent: any, optimistic: any;
    const result = await native.sendQueuedComposerMessageNow({ agentId: 'agent', messageId: w.row.id,
      queue: { read: (id: string) => rows.get(id), write: (update: any) => { rows = update(rows); } },
      submitMessage: ({ text, attachments }: any) => native.dispatchComposerAgentMessage({ agentId: 'agent', text, attachments, activeTurnBehavior: 'steer', encodeImages: async () => [], submission: { begin(_agent: string, message: any) { optimistic = message; }, accept() {}, reject() {} }, client: { async sendAgentMessage(agent: string, text: string, options: any) { const identity = w.queueHelpers.stripBatchCarrier(options); sent = { agent, text, options, id: identity.id, drafts: identity.drafts }; } } }),
    });
    return { result, sent, optimistic, rows: rows.get('agent') };
  });
  const carrier = { options: queued.sent.options };
  assert.equal(queued.sent.id, snapshot.id); assert.deepEqual(queued.sent.drafts, snapshot.drafts);
  assert.equal(queued.optimistic.attachments.length, 1);
  assert.equal(queued.result.status, 'submitted'); assert.deepEqual(queued.rows, []);
  assert.equal(queued.sent.text, snapshot.text); assert.equal(queued.optimistic.text, snapshot.text);
  assert(Array.isArray(carrier.options.attachments)); assert.equal(carrier.options.attachments.length, 1);
  await writeFile(join(home, 'server-id'), 'host\n'); await mkdir(join(home, 'agent-requests'));
  await writeFile(join(home, 'agent-requests', `${receiptDigest(['send', 'agent', queued.sent.options.messageId])}.json`), JSON.stringify({ agentId: 'agent', state: 'completed', fingerprint: receiptDigest(receiptRequest(JSON.stringify({ text: queued.sent.text, options: carrier.options }))) }));
  assert.equal(await hasCompletedReceipt(home, 'host', 'agent', { ...snapshot, state: 'dispatching', messageId: queued.sent.options.messageId, wire: JSON.stringify({ text: queued.sent.text, options: carrier.options }) }), true);
  console.log('PASS installed Paseo: live editor Enter/click, optimistic transcript, outgoing text/attachments/behavior, native queued send, snapshot carrier and durable receipt. No app entrypoint or host connection.');
} finally { await browser.close(); server.stop(true); await rm(home, { recursive: true, force: true }); }
