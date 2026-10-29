import type { PluginClientContext, PluginComposerPillContribution, PluginButtonRegistration } from '@getpaseo/plugin/client';

type Entry = { input: PluginComposerPillContribution; registration: PluginButtonRegistration };
const clients = new WeakMap<PluginClientContext, Map<string, Entry>>();

/** Paseo renders its track in registration order. Keep our two asynchronous contributions adjacent. */
export function registerComposerPill(client: PluginClientContext, input: PluginComposerPillContribution): PluginButtonRegistration {
  let entries = clients.get(client);
  if (!entries) { entries = new Map(); clients.set(client, entries); }
  const scope = JSON.stringify([input.workspaceId, input.agentId]);
  const key = `${scope}:${input.id}`;
  const entry = { input, registration: client.addComposerPill(input) };
  entries.set(key, entry);
  if (input.id === 'tether-go-documents') {
    const annotations = entries.get(`${scope}:tether-annotations`);
    if (annotations) {
      annotations.registration.remove();
      annotations.registration = client.addComposerPill(annotations.input);
    }
  }
  return {
    update(patch) { entry.input = { ...entry.input, button: { ...entry.input.button, ...patch } }; entry.registration.update(patch); },
    remove() { entry.registration.remove(); if (entries.get(key) === entry) entries.delete(key); },
  };
}
