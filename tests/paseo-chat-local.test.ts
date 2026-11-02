import { expect, test } from 'bun:test';
import { PrivateStore } from '../src/storage/private-store';
import { ChatStore } from '../src/chat/store';
import { LocalChatController } from '../integrations/paseo/chat/local-controller';
import { draftVersion, type Draft, type Operation } from '../integrations/paseo/chat/model';
const draft = (feedback: string): Draft => ({ id: 'one', quote: 'quote', feedback });
function fixture() {
  const owner = new PrivateStore(), store = new ChatStore(owner.db);
  const run = (operation: Operation) => store.operate({ host: 'host', agent: 'agent', operation });
  return { owner, run };
}
test('view snapshot includes unsaved edits, excludes queue ownership, and deletes only accepted versions', async () => {
  const { owner, run } = fixture(); let unavailable = true;
  const c = new LocalChatController(async op => { if (unavailable) throw Error('offline'); return run(op); }, () => {});
  try {
    await c.save(draft('unsaved')); expect(c.unsaved(draft('unsaved'))).toBe(true);
    const snapshot = c.snapshot('prose', [{ image: true }])!;
    expect(snapshot.text).toContain('unsaved'); expect(c.snapshot('another', [])).toBeUndefined();
    await c.save(draft('newer'));
    c.accept(snapshot, 'native-id');
    expect(c.state.drafts).toEqual([{ ...draft('newer'), revision: 2 }]);
    unavailable = false; await c.sync(true);
    expect(run({ kind: 'read' }).drafts).toEqual([{ ...draft('newer'), revision: 2 }]);
    expect(c.unsaved(draft('newer'))).toBe(false);
    expect(() => run({ kind: 'save', draft: draft('unsaved') })).toThrow('delivered');
  } finally { owner.close(); }
});
test('delayed save cannot overwrite a newer local edit or restore an accepted version', async () => {
  const { owner, run } = fixture(); let release!: () => void, entered!: () => void;
  const started = new Promise<void>(r => entered = r), barrier = new Promise<void>(r => release = r);
  let delay = true;
  const c = new LocalChatController(async op => { const result = run(op); if (op.kind === 'save' && delay) { entered(); await barrier; } return result; }, () => {});
  try {
    await c.save(draft('first')); await started;
    c.stage(draft('newer')); release(); delay = false; await c.sync(true);
    expect(c.state.drafts).toEqual([{ ...draft('newer'), revision: 2 }]); expect(c.unsaved(draft('newer'))).toBe(true);
    await c.sync(true); expect(run({ kind: 'read' }).drafts).toEqual([{ ...draft('newer'), revision: 2 }]);
    const snapshot = c.snapshot('', [])!; c.accept(snapshot, 'native'); await c.sync(true);
    expect(c.state.drafts).toEqual([]);
  } finally { owner.close(); }
});
test('Go acceptance suppresses its saved version while preserving an unsaved edit', async () => {
  const { owner, run } = fixture(); const c = new LocalChatController(async op => run(op), () => {});
  try {
    await c.save(draft('saved')); await c.sync(true);
    c.stage(draft('local'));
    const p = run({ kind: 'capture', id: 'go', prose: '', attachments: [] }).submission!;
    run({ kind: 'dispatch', id: p.id, messageId: 'go-native', text: p.text, options: { messageId: 'go-native' } });
    run({ kind: 'accepted', id: p.id, messageId: 'go-native' });
    await c.sync(true);
    expect(c.state.drafts).toEqual([{ ...draft('local'), revision: 2 }]);
    expect(run({ kind: 'read' }).acceptedVersions).toContain(draftVersion({ ...draft('saved'), revision: 1 }));
  } finally { owner.close(); }
});
test('accepted-message cleanup retries without transport and survives another controller read', async () => {
  const { owner, run } = fixture(); let failCleanup = true;
  const c = new LocalChatController(async op => { if (op.kind === 'recordAcceptance' && failCleanup) throw Error('disk'); return run(op); }, () => {});
  try {
    await c.save(draft('first')); await c.sync(true);
    const snapshot = c.snapshot('hello', [])!;
    snapshot.state = 'dispatching'; snapshot.messageId = 'native'; snapshot.wire = JSON.stringify({ text: snapshot.text, options: { messageId: 'native' } });
    c.dispatch(snapshot); await c.sync(true);
    c.accept(snapshot, 'native'); await c.sync(true);
    expect(c.state.drafts).toEqual([]);
    const reopened = new LocalChatController(async op => run(op), () => {}); await reopened.sync(true);
    expect(reopened.snapshots.get(snapshot.id)?.messageId).toBe('native');
    failCleanup = false; await c.sync(true);
    expect(run({ kind: 'read' }).drafts).toEqual([]); expect(run({ kind: 'read' }).sends).toBeUndefined();
  } finally { owner.close(); }
});
test('native queue ownership keeps Go from capturing held versions and cancellation releases them', async () => {
  const { owner, run } = fixture(); const c = new LocalChatController(async op => run(op), () => {});
  try {
    await c.save(draft('queued')); await c.sync(true);
    const snapshot = c.snapshot('queue prose', [])!; c.queue(snapshot); await c.sync(true);
    expect(run({ kind: 'capture', id: 'go', prose: '', attachments: [] }).submission).toBeNull();
    c.release(snapshot.id); await c.sync(true);
    expect(c.snapshots.get(snapshot.id)?.text).toContain('queue prose');
    expect(run({ kind: 'capture', id: 'go-after-cancel', prose: '', attachments: [] }).submission?.text).toContain('queued');
  } finally { owner.close(); }
});
test('a synchronously throwing service does not poison automatic retry', async () => {
  const { owner, run } = fixture(); let fail = true;
  const c = new LocalChatController(op => { if (fail) throw Error('synchronous failure'); return Promise.resolve(run(op)); }, () => {});
  try {
    await c.save(draft('keep')); await c.sync(true); expect(c.state.drafts[0]?.feedback).toBe('keep');
    fail = false; await c.sync(true); expect(c.unsaved(draft('keep'))).toBe(false);
  } finally { owner.close(); }
});
test('accepting a restored legacy prepared batch clears its storage lock', async () => {
  const { owner, run } = fixture();
  try {
    run({ kind: 'save', draft: draft('legacy') });
    run({ kind: 'capture', id: 'legacy-batch', prose: 'message', attachments: [] });
    run({ kind: 'recordAcceptance', messageId: 'native', drafts: [draft('legacy')] });
    expect(run({ kind: 'read' }).submission).toBeNull(); expect(run({ kind: 'read' }).drafts).toEqual([]);
  } finally { owner.close(); }
});
