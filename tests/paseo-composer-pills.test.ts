import { expect, test } from 'bun:test';
import { registerComposerPill } from '../integrations/paseo/client/composer-pills';
type PluginClientContext = Parameters<typeof registerComposerPill>[0];
type PluginComposerPillContribution = Parameters<typeof registerComposerPill>[1];

test('late Go-docs registration precedes annotations and forwards updates and teardown', () => {
  const track: PluginComposerPillContribution[] = [];
  const client = { addComposerPill(input: PluginComposerPillContribution) {
    const entry = { ...input, button: { ...input.button } }; track.push(entry);
    return { update(patch: object) { Object.assign(entry.button, patch); }, remove() { const i = track.indexOf(entry); if (i >= 0) track.splice(i, 1); } };
  } } as unknown as PluginClientContext;
  const input = (id: string): PluginComposerPillContribution => ({ id, workspaceId: 'workspace', agentId: 'agent', button: { title: id, label: '2', icon: 'Bot', behavior: {kind: 'action', onPress() {}} } });
  const annotations = registerComposerPill(client, input('tether-annotations'));
  annotations.update({label:'3'});
  const go = registerComposerPill(client, input('tether-go-documents'));
  expect(track.map(p => p.id)).toEqual(['tether-go-documents', 'tether-annotations']);
  expect(track[1]!.button.label).toBe('3');
  annotations.update({label:'4'});
  expect(track[1]!.button.label).toBe('4');
  go.remove(); annotations.remove();
  expect(track).toEqual([]);
  const goFirst = registerComposerPill(client, input('tether-go-documents'));
  const annotationLast = registerComposerPill(client, input('tether-annotations'));
  expect(track.map(p => p.id)).toEqual(['tether-go-documents', 'tether-annotations']);
  annotationLast.remove(); goFirst.remove();
  expect(track).toEqual([]);
});
