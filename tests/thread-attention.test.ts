import { expect, test } from 'bun:test';
import { changedThreadsSince, type ThreadActivity } from '../src/web/thread-attention';

test('attention includes agent message and status activity after the reader snapshot, excluding human events and acknowledgements', () => {
  const events: ThreadActivity[] = [
    { id: 'old', type: 'comment', actor: 'assistant', seq: 1 },
    { id: 'new', type: 'comment', actor: 'assistant', seq: 2 },
    ...['reply', 'edit', 'resolve', 'reopen', 'reanchor', 'delete'].map((type, i) => ({ id: type, type, actor: 'agent:reviewer', seq: i + 3, threadId: type })),
    { id: 'human', type: 'reply', actor: ' HUMAN ', seq: 9, threadId: 'old' },
    { id: 'ack', type: 'ack', actor: 'assistant', seq: 10 },
  ];
  expect([...changedThreadsSince(events, 1)]).toEqual(['new', 'reply', 'edit', 'resolve', 'reopen', 'reanchor', 'delete']);
  expect([...changedThreadsSince(events, 10)]).toEqual([]);
  expect([...changedThreadsSince([...events, { id: 'live', type: 'reply', actor: 'assistant', seq: 11, threadId: 'old' }], 10)]).toEqual(['old']);
});
