import { isHumanId } from '../shared/agent-identity';

export type ThreadActivity = { id: string; type: string; actor: string; seq: number; threadId?: string };

/** One reader snapshot; seen heartbeats do not change the cards while someone reads. */
export function changedThreadsSince(events: readonly ThreadActivity[], sequence: number): Set<string> {
  return new Set(events.flatMap(event => {
    if (event.seq <= sequence || event.type === 'ack' || isHumanId(event.actor)) return [];
    const threadId = event.type === 'comment' ? event.id : event.threadId;
    return threadId ? [threadId] : [];
  }));
}
