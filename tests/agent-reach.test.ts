import { goDatabase } from "./go-store";
import { expect, test } from 'bun:test';
import { agentChoices } from '../src/server/agent-reach';
import { HostTurns } from '../src/server/host-turns';

const registration = { documentId: 'doc', path: '/doc.md', machineId: 'machine', agentId: 'role', recipientId: 'paseo:a', hostId: 'host', owner: 'local', behavior: 'steer' as const };
test('receiver deduplication preserves document, profile, workspace, project, host order', () => {
  const choices = agentChoices({ documentId: 'doc', documentAgents: [{ agentId: 'role' }],
    registrations: [registration, { ...registration, documentId: 'other', agentId: 'other-role', recipientId: 'paseo:b' }], names: new Map([['role', 'Builder']]), hostId: 'host', workspaceId: 'ws',
    inventory: { workspaces: [{ id: 'ws', projectId: 'project' }], agents: ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ id: `paseo:${id}`, name: id, workspaceId: i < 3 ? 'ws' : 'other', projectId: i < 4 ? 'project' : 'other' })) } });
  expect(choices.groups.map(g => g.agents.map(a => a.id))).toEqual([['paseo:a'], ['paseo:b'], ['paseo:c'], ['paseo:d'], ['paseo:e']]);
  expect(choices.groups[0]!.agents[0]!.name).toBe('Builder');
  expect(choices.create).toBe(true);
  const outside = agentChoices({ documentId: 'doc', documentAgents: [{ agentId: 'role' }], registrations: [registration], names: new Map() });
  expect(outside.create).toBe(false);
  expect(outside.groups).toHaveLength(1);
  expect(outside.groups[0]!.agents[0]!.disabled).toBe(true);
});
test('handoffs persist without registration, inherit composer behavior and share dispatch fencing', () => {
  const db = goDatabase([["doc", "/doc.md", "machine"], ["other", "/other.md", "machine"], ["new-doc", "/new.md", "machine"]]); let turns = new HostTurns(db);
  turns.behavior('local', 'host', 'paseo:a', 'queue');
  const input = { ...registration, operationId: 'op', text: 'handoff' };
  const signal = turns.invite(input);
  expect(signal.behavior).toBe('queue');
  expect(turns.subscriptions()).toEqual([]);
  turns = new HostTurns(db);
  expect(turns.invite(input).signalId).toBe(signal.signalId);
  expect(turns.snapshot('local', 'host').signals).toHaveLength(1);
  const lease = turns.lease('local', 'host', 'instance');
  turns.update('local', 'host', lease.token, signal.signalId, 'claim');
  turns.verify('local', 'host', lease.token, signal.signalId);
  const second = turns.invite({ ...input, operationId: 'second' });
  expect(() => turns.update('local', 'host', lease.token, second.signalId, 'claim')).toThrow('active delivery');
  turns.update('local', 'host', lease.token, signal.signalId, 'accepted');
  turns.update('local', 'host', lease.token, signal.signalId, 'completed');
  expect(turns.agents('doc')).toEqual([]);
  db.close();
});
test('creation binds the new receiver without registering and inventory expires with its lease', () => {
  let now = 0;
  const db = goDatabase([["doc", "/doc.md", "machine"], ["other", "/other.md", "machine"], ["new-doc", "/new.md", "machine"]]), turns = new HostTurns(db, () => now);
  const lease = turns.lease('local', 'host', 'instance');
  turns.reportInventory('local', 'host', lease.token, { agents: [], workspaces: [] });
  expect(turns.inventory('local', 'host')).toBeDefined();
  const signal = turns.invite({ ...registration, recipientId: undefined, agentId: 'paseo:new', operationId: 'create', text: 'handoff', create: { workspaceId: 'ws' } });
  const bound = turns.created('local', 'host', lease.token, signal.signalId, 'paseo:created');
  expect(bound.recipientId).toBe('paseo:created');
  expect(bound.create).toBeUndefined();
  expect(turns.subscriptions()).toEqual([]);
  now = 46_000;
  expect(turns.inventory('local', 'host')).toBeUndefined();
  db.close();
});
