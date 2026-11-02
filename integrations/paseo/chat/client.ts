import { turnBehaviorRpc } from '../shared/contracts';
import type { CollectionHost } from './collections';
import type { PluginClientContext } from '@getpaseo/plugin/client';
import { chatRpc, reconcileRpc } from './contracts';
import { LocalChat } from './local';
import { composer, inputs, isNativeSendButton, queuedEdit, queueWriter, replaceText, scope, type Composer, type NativeClient, type QueueWriter } from './native';
import { queuedBatch, stripBatchCarrier } from './queue';
import type { LocalBatch } from './model';
import { startChatUi, type UiChat } from './ui';
import { startSubmittedAnnotations } from './submitted-ui';

export function startChatAnnotations(client: PluginClientContext, getGeneration: () => string | null, collections: CollectionHost, getStorageScope: () => string | null = () => 'default') {
  if (typeof document === 'undefined' || !(globalThis as { paseoDesktop?: unknown }).paseoDesktop) { collections.dispose(); return () => {}; }
  const ownership = Symbol.for('tether.paseo.annotation-adapter');
  const global = globalThis as unknown as Record<symbol, object | undefined>;
  if (document.querySelector('[data-tether-delivery-probe]') || global[ownership]) { collections.dispose(); return () => {}; }
  const owner = {}; global[ownership] = owner;
  type Chat = UiChat & { host: string; agent: string; direct?: LocalBatch; editing?: LocalBatch; queue?: QueueWriter; refreshing: boolean; refreshedAt: number; behavior?: string };
  const chats = new Map<string, Chat>();
  const storageScopes = new Map<string, Map<string, Chat>>();
  let storageScope = getStorageScope();
  const ui = startChatUi(chats, collections), submitted = startSubmittedAnnotations();
  const patched = new Map<NativeClient, { original: NativeClient['sendAgentMessage']; wrapper: NativeClient['sendAgentMessage']; deleteOriginal?: NativeClient['deleteAgent']; deleteWrapper?: NativeClient['deleteAgent'] }>();
  const queues = new Map<QueueWriter, { original: QueueWriter['write']; wrapper: QueueWriter['write'] }>();
  let stopped = false;
  const update = () => {
    for (const chat of chats.values()) if (chat.notice === 'Comments weren’t attached' && !chat.controller.state.drafts.length) chat.notice = '';
    ui.render(); ui.refreshMarks();
  };
  const selectStorage = () => {
    const next = getStorageScope();
    if (!next || next === storageScope) return;
    if (storageScope) {
      for (const key of chats.keys()) ui.stageOpen(key);
      storageScopes.set(storageScope, new Map(chats)); chats.clear();
      for (const [key, chat] of storageScopes.get(next) ?? []) chats.set(key, chat);
      update();
    }
    storageScope = next;
  };
  const install = (c: Composer, chat: Chat) => {
    const queue = queueWriter(chat.input);
    if (queue) {
      chat.queue = queue;
      if (!queues.has(queue)) {
        const original = queue.write;
        const wrapper: QueueWriter['write'] = updater => original(before => {
          const next = updater(before);
          for (const active of chats.values()) {
            if (active.queue !== queue || !active.direct) continue;
            const batch = active.direct, oldIds = new Set((before.get(active.agent) ?? []).map(i => i.id));
            const items = next.get(active.agent) ?? [];
            const added = items.filter(i => !oldIds.has(i.id) && i.text === batch.text);
            if (added.length === 1) {
              // Native row identity and its internal carrier survive native dispatch/reload.
              const item = added[0]; batch.id = item.id; batch.attachments = item.attachments;
              next.set(active.agent, items.map(i => i === item ? queuedBatch(batch, active.host, active.agent) : i));
              active.controller.stage(batch); if (active.editing) active.controller.finish(active.editing); active.direct = undefined; active.editing = undefined;
            }
          }
          return next;
        });
        queue.write = wrapper; queues.set(queue, { original, wrapper });
      }
    }
    if (patched.has(c.client)) return;
    const original = c.client.sendAgentMessage;
    const wrapper: NativeClient['sendAgentMessage'] = (agent, text, options) => {
      if (!options) return original.call(c.client, agent, text, options);
      selectStorage();
      const active = chats.get(JSON.stringify([c.voiceServerId, agent]));
      const carrier = stripBatchCarrier(options);
      const batch = active && (carrier.id ? active.controller.batches.get(carrier.id) : active.direct?.text === text ? active.direct : [...active.controller.batches.values()].find(b => b.state === 'dispatching' && b.text === text));
      if (active && batch) { active.direct = undefined; active.controller.dispatch(batch, options.messageId, text, carrier.options); if (active.editing) active.controller.finish(active.editing); active.editing = undefined; }
      // Transport starts immediately. No RPC, read, save, or receipt can delay Paseo.
      const result = original.call(c.client, agent, text, carrier.options);
      if (active && carrier.id && !batch) {
        void active.controller.sync().then(() => {
          const recovered = active.controller.batches.get(carrier.id!);
          if (!recovered) return;
          active.controller.dispatch(recovered, options.messageId, text, carrier.options);
          void result.then(() => active.controller.finish(recovered), () => {});
        }).catch(error => console.warn('[Tether chat] Queue bookkeeping deferred', error));
      }
      return result.then(() => { if (active && batch) { active.controller.finish(batch); active.notice = ''; update(); } });
    };
    const deleteOriginal = c.client.deleteAgent;
    const deleteWrapper = deleteOriginal ? async (agent: string) => {
      await deleteOriginal.call(c.client, agent);
      void client.rpc(chatRpc, { generation: getGeneration() ?? undefined, host: c.voiceServerId, agent, operation: { kind: 'deleteChat' } }).catch(error => console.warn('[Tether chat] Delete failed', error));
    } : undefined;
    c.client.sendAgentMessage = wrapper; if (deleteWrapper) c.client.deleteAgent = deleteWrapper;
    patched.set(c.client, { original, wrapper, deleteOriginal, deleteWrapper });
  };
  const scan = () => {
    if (stopped) return;
    selectStorage();
    for (const input of inputs()) {
      const c = composer(input); if (!c) continue;
      const key = scope(c); let chat = chats.get(key);
      if (!chat) {
        let origin = storageScope;
        const controller = new LocalChat(operation => {
          origin ??= getStorageScope();
          if (origin && getStorageScope() && origin !== getStorageScope()) return Promise.reject(Error('Tether storage scope changed'));
          const generation = getGeneration();
          if (!generation) return Promise.reject(Error('Tether is unavailable'));
          return client.rpc(chatRpc, { generation, host: c.voiceServerId, agent: c.voiceAgentId, operation });
        }, update);
        chat = { controller, input, host: c.voiceServerId, agent: c.voiceAgentId, notice: '', refreshing: false, refreshedAt: 0,
          refresh: async () => {
            try { await controller.refresh(); chat!.notice = ''; }
            catch (error) { console.warn('[Tether chat] Load failed', error); if (error instanceof Error && error.message === 'Couldn’t load comments') chat!.notice = 'Couldn’t load comments'; }
            update();
          } };
        chats.set(key, chat);
      }
      chat.input = input; install(c, chat);
      const generation = getGeneration();
      if (generation && ['steer', 'interrupt', 'queue'].includes(c.defaultSendBehavior) && chat.behavior !== `${generation}:${c.defaultSendBehavior}`) {
        chat.behavior = `${generation}:${c.defaultSendBehavior}`;
        void client.rpc(turnBehaviorRpc, { generation, hostId: c.voiceServerId, agentId: c.voiceAgentId, behavior: c.defaultSendBehavior as 'steer' | 'interrupt' | 'queue' }).catch(() => {});
      }
      if (!chat.refreshing && Date.now() - chat.refreshedAt >= 2_000) {
        const active = chat; active.refreshing = true; active.refreshedAt = Date.now();
        void active.refresh().then(async () => {
          if (!getGeneration() || !active.controller.state.submission?.messageId && ![...active.controller.batches.values()].some(b => b.messageId)) return;
          await active.controller.reconcile(() => client.rpc(reconcileRpc, { generation: getGeneration()!, host: active.host, agent: active.agent }), c.client, active.agent);
        }).catch(error => console.warn('[Tether chat] Confirmation deferred', error)).finally(() => { active.refreshing = false; });
      }
    }
    submitted.refresh(); ui.render();
  };
  const intercept = (event: Event) => {
    if (stopped || event.defaultPrevented) return;
    selectStorage();
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('[data-tether-chat]')) return;
    let input: HTMLTextAreaElement | null = null;
    if (event instanceof KeyboardEvent) {
      if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing) return;
      if (target.matches('textarea[data-composer-input]')) input = target as HTMLTextAreaElement;
    } else {
      const pressed = target.closest<HTMLElement>('button,[role="button"]'); if (!pressed) return;
      const edit = queuedEdit(pressed);
      if (edit) {
        const active = [...chats.values()].find(a => a.controller.batches.has(edit.item.id));
        if (active) {
          active.editing = active.controller.batches.get(edit.item.id);
          // Native edit returns the combined text and original user attachments.
          // Keep comments embedded there rather than adding them a second time.
        }
        return;
      }
      if (!isNativeSendButton(pressed) || pressed.getAttribute('aria-disabled') === 'true' || (pressed as HTMLButtonElement).disabled) return;
      input = pressed.closest('[data-testid="message-input-root"]')?.querySelector('textarea[data-composer-input]') ?? null;
    }
    if (!input) return;
    const c = composer(input); if (!c || input.disabled || input.readOnly || c.disabled || c.readOnly || c.isSubmitDisabled) return;
    if (input.value.trimStart().startsWith('/') || input.getAttribute('aria-expanded') === 'true') return;
    const key = scope(c), chat = chats.get(key); if (!chat) return;
    ui.stageOpen(key);
    const before = input.value;
    const fresh = chat.controller.snapshot(before, c.attachments);
    const editing = chat.editing;
    let batch = fresh;
    if (editing) batch = { ...(fresh ?? editing), id: crypto.randomUUID(), prose: before, text: fresh?.text ?? before,
      drafts: [...editing.drafts, ...(fresh?.drafts ?? [])], draftIds: [...editing.draftIds, ...(fresh?.draftIds ?? [])], attachments: c.attachments, state: 'prepared', messageId: null, wire: null };
    if (!batch) return;
    try {
      if (batch.text !== before) replaceText(input, batch.text);
      chat.direct = batch;
      // The original gesture continues. If native validation sends nothing, remove
      // only our unchanged insertion; subsequent user typing always wins.
      setTimeout(() => {
        if (chats.get(key) !== chat || chat.direct !== batch) return;
        if (input!.value.startsWith(batch!.text)) {
          const subsequent = input!.value.slice(batch!.text.length);
          chat.direct = undefined; replaceText(input!, before + subsequent);
        }
      }, 0);
    } catch (error) { console.warn('[Tether chat] Attachment failed', error); chat.notice = 'Comments weren’t attached'; update(); }
  };
  document.addEventListener('keydown', intercept, true); document.addEventListener('click', intercept, true);
  const timer = setInterval(scan, 500); scan();
  return () => {
    stopped = true; clearInterval(timer);
    document.removeEventListener('keydown', intercept, true); document.removeEventListener('click', intercept, true);
    ui.dispose(); submitted.dispose();
    for (const [native, patch] of patched) {
      if (native.sendAgentMessage === patch.wrapper) native.sendAgentMessage = patch.original;
      if (patch.deleteWrapper && native.deleteAgent === patch.deleteWrapper) native.deleteAgent = patch.deleteOriginal;
    }
    for (const [queue, patch] of queues) if (queue.write === patch.wrapper) queue.write = patch.original;
    chats.clear(); if (global[ownership] === owner) delete global[ownership];
  };
}
