import { expect, test } from 'bun:test';
import { PrivateStore } from '../src/storage/private-store';
import { ChatStore } from '../src/chat/store';
import { LocalChat } from '../integrations/paseo/chat/local';
import type { Operation } from '../integrations/paseo/chat/model';
const draft = (id: string, feedback = '') => ({ id, quote: `quote ${id}`, feedback });
function fixture() {
  const owner = new PrivateStore(), store = new ChatStore(owner.db);
  const run = (operation: Operation) => store.operate({ host: 'host', agent: 'agent', operation });
  return { owner, run };
}
test('local sends include unsaved latest text despite unavailable storage; retry recovers without resurrection', async () => {
  const { owner, run } = fixture(); let available = false;
  const local = new LocalChat(async op => { if (!available) throw Error('offline'); return run(op); }, () => {});
  try {
    await local.save(draft('a', 'latest'));
    const batch = local.snapshot('hello', [{ file: 'fixture' }])!;
    expect(batch.text).toContain('latest'); expect(batch.attachments).toEqual([{ file: 'fixture' }]);
    local.dispatch(batch, 'native', batch.text, { messageId: 'native' }); local.finish(batch);
    await local.sync().catch(() => {}); available = true; await local.sync(); await local.refresh();
    expect(local.state.drafts).toEqual([]); expect(run({ kind: 'read' }).drafts).toEqual([]);
    expect(run({ kind: 'read' }).batches).toBeUndefined();
  } finally { owner.close(); }
});
test('queued A, separately accepted B, queue completion idempotence and newer versions remain independent', async () => {
  const { owner, run } = fixture(); const local = new LocalChat(async op => run(op), () => {});
  try {
    await local.save(draft('a', 'A')); const a = local.snapshot('queue A', [])!; local.stage(a);
    await local.save(draft('b', 'B')); const b = local.snapshot('send B', [])!;
    expect(b.text).not.toContain('feedback: "A"'); local.dispatch(b, 'message-b', b.text, { messageId: 'message-b' }); local.finish(b);
    await local.sync();
    expect(run({ kind: 'read' }).batches?.map(b => b.id)).toEqual([a.id]);
    await local.save(draft('a', 'newer A'));
    local.finish(a); local.finish(a); await local.sync();
    expect(local.state.drafts).toEqual([draft('a', 'newer A')]);
    expect(run({ kind: 'read' }).drafts).toEqual([draft('a', 'newer A')]);
  } finally { owner.close(); }
});
test('delayed reads preserve edits and delivery differs from explicit deletion', async () => {
  const { owner, run } = fixture(); let release!: () => void, entered!: () => void;
  const start = new Promise<void>(r => entered = r), barrier = new Promise<void>(r => release = r);
  let delay = false;
  const local = new LocalChat(async op => { const result = run(op); if (delay && op.kind === 'read') { entered(); await barrier; } return result; }, () => {});
  try {
    await local.save(draft('a')); await local.sync();
    delay = true; const reading = local.refresh(); await start;
    await local.save(draft('a', 'newer')); release(); await reading; delay = false; await local.sync();
    expect(local.state.drafts[0].feedback).toBe('newer');
    const batch = local.snapshot('', [])!; local.stage(batch); await local.sync();
    run({ kind: 'remove', id: 'a' });
    local.finish(batch); await local.sync();
    expect(run({ kind: 'read' }).drafts).toEqual([]);
  } finally { owner.close(); }
});
test('older daemon unsupported batch operations do not poison ordinary saves after reconnect', async () => {
  const { owner, run } = fixture(); let unsupported = 0;
  const local = new LocalChat(async op => {
    if (op.kind === 'stageBatch' || op.kind === 'finishBatch') { unsupported++; throw Error('Invalid chat operation.'); }
    return run(op);
  }, () => {});
  try {
    await local.save(draft('a')); const a = local.snapshot('', [])!; local.stage(a); local.finish(a); await local.sync();
    await local.save(draft('b')); await local.sync();
    expect(unsupported).toBe(1); expect(local.state.drafts.map(d => d.id)).toEqual(['b']);
  } finally { owner.close(); }
});
test('failed acceptance cleanup cannot block unrelated saves or become a transport failure', async () => {
  const { owner, run } = fixture(); let failCleanup = true;
  const local = new LocalChat(async op => { if (op.kind === 'finishBatch' && failCleanup) throw Error('cleanup failed'); return run(op); }, () => {});
  try {
    await local.save(draft('a')); const batch = local.snapshot('', [])!;
    local.dispatch(batch, 'message', batch.text, { messageId: 'message' }); local.finish(batch);
    await local.save(draft('b', 'unrelated')); await local.sync();
    expect(run({ kind: 'read' }).drafts).toEqual([draft('b', 'unrelated')]);
    expect(local.state.drafts).toEqual([draft('b', 'unrelated')]);
    failCleanup = false; await local.sync(); expect(run({ kind: 'read' }).batches).toBeUndefined();
  } finally { owner.close(); }
});
