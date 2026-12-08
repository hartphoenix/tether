import { subscribeState } from '../client/state';
import type { CollectionHost } from './collections';
import type { PluginClientContext } from '@getpaseo/plugin/client';
import { chatEvents, chatRpc, reconcileRpc } from './contracts';
import { LocalChat } from './local';
import { composer, inputs, isNativeSendButton, queuedEdit, queueWriter, replaceText, scope, type Composer, type NativeClient, type QueueWriter } from './native';
import { queuedBatch, stripBatchCarrier } from './queue';
import type { LocalBatch } from './model';
import { startChatUi, type UiChat } from './ui';
import { startSubmittedAnnotations } from './submitted-ui';
import { RECONNECT_GIVE_UP_MS, RETRY_DELAYS_MS, reconnectDelay } from '../shared/retry';

/** Shown on a chat whose notes Tether hasn't recorded, or whose updates stopped; the next click or focus tries again. */
const UNSAVED = 'Tether didn’t answer, so these notes aren’t saved yet. Click the chat to try again.';
const UNREACHABLE = 'Tether stopped answering, so notes may be out of date. Click the chat to reconnect.';

export function startChatAnnotations(client: PluginClientContext, getGeneration: () => string | null, collections: CollectionHost, getStorageScope: () => string | null = () => 'default') {
  if (typeof document === 'undefined' || !(globalThis as { paseoDesktop?: unknown }).paseoDesktop) { collections.dispose(); return () => {}; }
  const ownership = Symbol.for('tether.paseo.annotation-adapter');
  const global = globalThis as unknown as Record<symbol, object | undefined>;
  if (document.querySelector('[data-tether-delivery-probe]') || global[ownership]) { collections.dispose(); return () => {}; }
  const owner = {}; global[ownership] = owner;
  type Chat = UiChat & { host: string; agent: string; direct?: LocalBatch; editing?: LocalBatch; queue?: QueueWriter };
  const chats = new Map<string, Chat>();
  const storageScopes = new Map<string, Map<string, Chat>>();
  let storageScope = getStorageScope();
  const ui = startChatUi(chats, collections), submitted = startSubmittedAnnotations();
  const patched = new Map<NativeClient, { original: NativeClient['sendAgentMessage']; wrapper: NativeClient['sendAgentMessage']; deleteOriginal?: NativeClient['deleteAgent']; deleteWrapper?: NativeClient['deleteAgent'] }>();
  const queues = new Map<QueueWriter, { original: QueueWriter['write']; wrapper: QueueWriter['write'] }>();
  let stopped = false;
  const update = () => {
    for (const chat of chats.values()) if (chat.notice === 'Notes weren’t attached' && !chat.controller.state.drafts.length) chat.notice = '';
    if (!stopped && !document.hidden) { ui.render(); ui.refreshMarks(); }
    queueMicrotask(() => { if (!stopped) for (const chat of chats.values()) if (chat.controller.pending) reconcilePending(chat); });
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
  const natives = new Map<Chat, Composer>();
  const reconciling = new Set<Chat>();
  const retryTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const delayRetry = (delay: number) => new Promise<void>(resolve => { const timer = setTimeout(() => { retryTimers.delete(timer); resolve(); }, delay); retryTimers.set(timer, resolve); });
  const reconcilePending = (chat: Chat) => {
    const native = natives.get(chat), generation = getGeneration(), scope = storageScope;
    if (stopped || !native || !generation || reconciling.has(chat)) return;
    reconciling.add(chat);
    // Retried on phase B's terms; after the last retry it waits for the person's next click, focus or visible page (`scan`).
    void (async () => {
      for (let attempt = 0; !stopped && generation === getGeneration() && scope === getStorageScope() && chat.controller.pending; attempt++) {
        try { await chat.controller.reconcile(() => client.rpc(reconcileRpc, { generation, host: chat.host, agent: chat.agent }), native.client, chat.agent); } catch { /* Local work stays pending; native sending never waits. */ }
        if (stopped || generation !== getGeneration() || scope !== getStorageScope() || !chat.controller.pending) break;
        const delay = RETRY_DELAYS_MS[attempt];
        if (delay === undefined) { chat.notice = UNSAVED; update(); break; }
        await delayRetry(delay);
      }
      if (chat.notice === UNSAVED && !chat.controller.pending) { chat.notice = ''; update(); }
    })().finally(() => reconciling.delete(chat));
  };
  const watches = new Map<Chat, { generation: string; scope: string | null; release: () => void }>();
  const watchChat = (chat: Chat, native: Composer) => {
    natives.set(chat, native);
    if (chat.controller.pending) reconcilePending(chat);
    const generation = getGeneration();
    const previous = watches.get(chat);
    if (!generation || previous?.generation === generation && previous.scope === storageScope) return;
    previous?.release();
    const owner = { generation, scope: storageScope, release: () => {} };
    watches.set(chat, owner);
    const live = () => !stopped && getGeneration() === generation && getStorageScope() === owner.scope && (!document.hidden && chat.input.isConnected || chat.controller.pending);
    // A live subscription: the plugin server says when the chat may have changed, at once and then on each change, and the
    // composer reads it. Closed by the plugin, it subscribes again with growing waits, and after five minutes of failure
    // stops until the next `scan`.
    void (async () => {
      let attempt = 0, failingSince = 0;
      while (live()) {
        const opened = Date.now();
        const closed = await new Promise<boolean>(resolve => {
          const handle = client.subscribe(chatEvents, { generation, host: chat.host, agent: chat.agent }, () => {
            if (!live()) { handle(); resolve(false); return; }
            if (chat.notice === UNREACHABLE) { chat.notice = ''; update(); }
            void chat.refresh().catch(() => {});
          }, { onClosed: () => resolve(true) });
          handle.ready.catch(() => resolve(true));
          owner.release = () => { handle(); resolve(false); };
        });
        if (!closed || !live()) return;
        if (Date.now() - opened > reconnectDelay(attempt)) { attempt = 0; failingSince = 0; }
        failingSince ||= Date.now();
        if (Date.now() - failingSince >= RECONNECT_GIVE_UP_MS) { chat.notice = UNREACHABLE; update(); return; }
        await delayRetry(reconnectDelay(attempt++));
      }
    })().finally(() => { if (watches.get(chat) === owner) watches.delete(chat); });
  };
  let activated = false;
  const scan = () => {
    if (stopped || document.hidden) return;
    // A composer gone from the page with nothing pending no longer listens.
    for (const [chat, owner] of watches) if (!chat.input.isConnected && !chat.controller.pending) owner.release();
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
        chat = { controller, input, host: c.voiceServerId, agent: c.voiceAgentId, notice: '',
          refresh: async () => {
            try { await controller.refresh(); chat!.notice = ''; }
            catch (error) { console.warn('[Tether chat] Load failed', error); if (error instanceof Error && error.message === 'Couldn’t load notes') chat!.notice = 'Couldn’t load notes'; }
            update();
          } };
        chats.set(key, chat);
      }
      chat.input = input; install(c, chat);
      watchChat(chat, c);
      if (activated) void chat.refresh();
    }
    activated = false;
    if (!document.hidden) { submitted.refresh(); ui.render(); }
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
          // Keep notes embedded there rather than adding them a second time.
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
    } catch (error) { console.warn('[Tether chat] Attachment failed', error); chat.notice = 'Notes weren’t attached'; update(); }
  };
  document.addEventListener('keydown', intercept, true); document.addEventListener('click', intercept, true);
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleScan = () => {
    if (stopped || document.hidden || scanTimer) return;
    scanTimer = setTimeout(() => { scanTimer = undefined; scan(); }, 50);
  };
  const own = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('[data-tether-chat],[data-tether-submitted],[data-tether-submitted-source],style');
  const observer = new MutationObserver(records => {
    if (records.some(record => !own(record.target) && (record.type === "attributes" || [...record.addedNodes, ...record.removedNodes].some(node => !own(node))))) scheduleScan();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-composer-input", "data-testid", "hidden", "aria-disabled"] });
  const offState = subscribeState(scheduleScan);
  const activate = () => { if (!document.hidden) { activated = true; scheduleScan(); } };
  document.addEventListener("visibilitychange", activate);
  window.addEventListener("online", activate);
  document.addEventListener("input", scheduleScan, true);
  document.addEventListener("focusin", scheduleScan, true);
  document.addEventListener("click", scheduleScan, true);
  scan();
  return () => {
    stopped = true; clearTimeout(scanTimer); observer.disconnect(); offState();
    for (const owner of watches.values()) owner.release();
    for (const [timer, done] of retryTimers) { clearTimeout(timer); done(); } retryTimers.clear();
    document.removeEventListener("visibilitychange", activate);
    window.removeEventListener("online", activate);
    document.removeEventListener("input", scheduleScan, true);
    document.removeEventListener("focusin", scheduleScan, true);
    document.removeEventListener("click", scheduleScan, true);
    document.removeEventListener('keydown', intercept, true); document.removeEventListener('click', intercept, true);
    ui.dispose(); submitted.dispose();
    for (const [native, patch] of patched) {
      if (native.sendAgentMessage === patch.wrapper) native.sendAgentMessage = patch.original;
      if (patch.deleteWrapper && native.deleteAgent === patch.deleteWrapper) native.deleteAgent = patch.deleteOriginal;
    }
    for (const [queue, patch] of queues) if (queue.write === patch.wrapper) queue.write = patch.original;
    natives.clear(); chats.clear(); if (global[ownership] === owner) delete global[ownership];
  };
}
