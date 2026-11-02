import { turnBehaviorRpc } from "../shared/contracts";
import type { CollectionHost } from "./collections";
/// <reference lib="dom" />
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { chatRpc, reconcileRpc } from "./contracts";
import { LocalChatController } from "./local-controller";
import { composer, inputs, isNativeSendButton, queuedEdit, queueWriter, replaceText, scope, type Composer, type NativeClient, type QueueWriter } from "./native";
import { queuedBatch, stripBatchCarrier } from "./queue";
import { startChatUi, type UiChat } from "./ui";
import { startSubmittedAnnotations } from "./submitted-ui";

export function startChatAnnotations(client: PluginClientContext, getGeneration: () => string | null, collections: CollectionHost) {
  if (typeof document === "undefined" || !(globalThis as { paseoDesktop?: unknown }).paseoDesktop) { collections.dispose(); return () => {}; }
  // Prototype and production must never wrap the same native transport together.
  const ownership = Symbol.for("tether.paseo.annotation-adapter");
  const global = globalThis as unknown as Record<symbol, object | undefined>;
  if (document.querySelector('[data-tether-delivery-probe]') || global[ownership]) { collections.dispose(); return () => {}; }
  const owner = {}; global[ownership] = owner;
  const submitted = startSubmittedAnnotations();
  type Chat = UiChat & { host: string; agent: string; busy: boolean; pendingDirect: Map<string, symbol>; editing?: string; generation: string | null; direct?: string; queue?: QueueWriter; refreshing?: boolean; refreshedAt?: number };
  const chats = new Map<string, Chat>();
  const behaviors = new Map<string, { value: string; at: number; pending: boolean }>();
  const ui = startChatUi(chats, collections);
  const patched = new Map<NativeClient, { original: NativeClient["sendAgentMessage"]; wrapper: NativeClient["sendAgentMessage"]; requestOriginal?: NativeClient["sendRequest"]; requestWrapper?: NativeClient["sendRequest"]; deleteOriginal?: NativeClient["deleteAgent"]; deleteWrapper?: NativeClient["deleteAgent"] }>();
  const queues = new Map<QueueWriter, { original: QueueWriter["write"]; wrapper: QueueWriter["write"] }>();
  let stopped = false;
  const update = () => { ui.render(); ui.refreshMarks(); };
  const notice = (chat: Chat, message: string) => { chat.notice = message; ui.render(); };
  const install = (c: Composer, chat: Chat) => {
    const queue = queueWriter(chat.input);
    if (queue) {
      chat.queue = queue;
      if (!queues.has(queue)) {
        const write = queue.write;
        const wrapper: QueueWriter["write"] = updater => write(before => {
          const next = updater(before);
          for (const [key, active] of chats) {
            if (active.host !== c.voiceServerId) continue;
            const p = [...active.pendingDirect.keys()].map(id => active.controller.snapshots.get(id)).find(p => p && (next.get(active.agent) ?? []).some(i => i.attachments.some((a: any) => a?.attachment?.id === `tether-annotation-batch:${p.id}`)));
            if (!p) continue;
            const oldIds = new Set((before.get(active.agent) ?? []).map(i => i.id));
            const items = next.get(active.agent) ?? [];
            const added = items.filter(i => !oldIds.has(i.id) && i.text === p.text);
            if (added.length === 1) {
              // Attach durable identity before the native store publishes the queue row.
              const item = added[0];
              next.set(active.agent, items.map(i => i === item ? { ...queuedBatch({ ...p, attachments: item.attachments.filter((a: any) => !a?.attachment?.id?.startsWith("tether-annotation-batch:")) }, active.host, active.agent), id: item.id } : i));
              active.controller.queue(p);
              active.pendingDirect.delete(p.id); active.direct = undefined;
            }
          }
          // Native deletion/cancellation releases ownership; native edit and
          // dispatch claim it synchronously before this deferred observation.
          setTimeout(() => {
            for (const active of chats.values()) {
              for (const [id, snapshot] of active.controller.snapshots) {
                if (!snapshot.queued || snapshot.released || snapshot.state !== "prepared" || active.pendingDirect.has(id) || active.editing === id) continue;
                if (!(active.queue?.read(active.agent) ?? []).some(i => i.attachments.some((a: any) => a?.attachment?.id === `tether-annotation-batch:${id}`))) active.controller.release(id);
              }
            }
          }, 0);
          return next;
        });
        queues.set(queue, { original: write, wrapper });
        queue.write = wrapper;
      }
    }
    if (patched.has(c.client)) return;
    const original = c.client.sendAgentMessage;
    const rejected = new Set<string>();
    const requestOriginal = c.client.sendRequest;
    const requestWrapper: NativeClient["sendRequest"] = requestOriginal ? async request => {
      const result = await requestOriginal.call(c.client, request);
      if (request.message?.type === "send_agent_message_request" && request.message.messageId && result.accepted === false) rejected.add(request.message.messageId);
      return result;
    } : undefined;
    if (requestWrapper) c.client.sendRequest = requestWrapper;
    const wrapper: NativeClient["sendAgentMessage"] = async (agent, text, options) => {
      if (!options) return original.call(c.client, agent, text, options);
      const active = chats.get(JSON.stringify([c.voiceServerId, agent]));
      const carrier = stripBatchCarrier(options);
      if (!active) return original.call(c.client, agent, text, carrier.options);
      const id = carrier.id;
      let snapshot = id ? active.controller.snapshots.get(id) : undefined;
      if (!snapshot && carrier.id && carrier.drafts) {
        snapshot = { id: carrier.id, prose: text, text, attachments: [], drafts: carrier.drafts, draftIds: carrier.drafts.map(d => d.id), state: "prepared", messageId: null, wire: null };
        active.controller.snapshots.set(snapshot.id, snapshot);
      }
      // No annotation readiness or persistence boundary precedes native sending.
      if (!snapshot) return original.call(c.client, agent, text, carrier.options);
      const fromComposer = active.pendingDirect.has(snapshot.id);
      active.pendingDirect.delete(snapshot.id); active.direct = undefined;
      if (snapshot.state === "dispatching") throw new Error("This annotation message is uncertain. Check acceptance before resending it.");
      active.editing = undefined;
      snapshot.queued = !!snapshot.queued && !fromComposer; snapshot.released = false; snapshot.state = "dispatching"; snapshot.messageId = options.messageId;
      snapshot.text = text; snapshot.wire = JSON.stringify({ text, options: carrier.options });
      active.controller.dispatch(snapshot);
      update();
      try {
        const result = await original.call(c.client, agent, text, carrier.options);
        active.controller.accept(snapshot, options.messageId);
        notice(active, "");
        return result;
      } catch (error) {
        if (rejected.delete(options.messageId)) {
          snapshot.state = "prepared"; active.controller.dispatch(snapshot);
          notice(active, "Message rejected. Its text and comments are retained for retry.");
        } else notice(active, "Delivery uncertain. Check acceptance before retrying this message; other messages remain usable.");
        throw error;
      }
    };
    const deleteOriginal = c.client.deleteAgent;
    const deleteWrapper = deleteOriginal ? async (agent: string) => {
      await deleteOriginal.call(c.client, agent);
      const active = chats.get(JSON.stringify([c.voiceServerId, agent]));
      // Only a successful permanent delete, never archive/close/list absence.
      if (active) { await active.controller.refresh(); await active.controller.run({ kind: "deleteChat" }); }
      else await client.rpc(chatRpc, { generation: getGeneration() ?? undefined, host: c.voiceServerId, agent, operation: { kind: "deleteChat" } });
    } : undefined;
    c.client.sendAgentMessage = wrapper;
    if (deleteWrapper) c.client.deleteAgent = deleteWrapper;
    patched.set(c.client, { original, wrapper, requestOriginal, requestWrapper, deleteOriginal, deleteWrapper });
  };
  const scan = () => {
    if (stopped) return;
    for (const input of inputs()) {
      const c = composer(input); if (!c) continue;
      const key = scope(c); let chat = chats.get(key);
      const behavior = c.defaultSendBehavior;
      const generation = getGeneration();
      if (generation && ["steer", "interrupt", "queue"].includes(behavior)) {
        const value = `${generation}:${behavior}`, previous = behaviors.get(key);
        if (!previous?.pending && previous?.value !== value && Date.now() - (previous?.at ?? 0) > 5_000) {
          const record = { value: previous?.value ?? "", at: Date.now(), pending: true }; behaviors.set(key, record);
          void client.rpc(turnBehaviorRpc, { generation, hostId: c.voiceServerId, agentId: c.voiceAgentId, behavior: behavior as "steer" | "interrupt" | "queue" })
            .then(() => { record.value = value; }, () => {}).finally(() => { record.pending = false; });
        }
      }
      if (!chat) {
        const controller = new LocalChatController(operation => {
          const generation = getGeneration();
          if (!generation) return Promise.reject(new Error("Tether is not connected yet."));
          return client.rpc(chatRpc, { generation, host: c.voiceServerId, agent: c.voiceAgentId, operation });
        }, update);
        chat = { controller, input, generation, host: c.voiceServerId, agent: c.voiceAgentId, busy: false, pendingDirect: new Map(), notice: "", ready: Promise.resolve(),
          refresh: async () => { await controller.sync(true); },
          recover: async () => {
            const p = controller.state.submission, queue = chat!.queue;
            if (!p || p.state !== "prepared" || !queue) throw new Error("No saved queue batch is available to restore.");
            const snapshot = { ...p, drafts: controller.state.drafts.filter(d => p.draftIds.includes(d.id)), queued: true };
            controller.snapshots.set(p.id, snapshot);
            if (!queue.read(c.voiceAgentId).some(i => i.id === p.id)) queue.write(before => new Map(before).set(c.voiceAgentId, [...(before.get(c.voiceAgentId) ?? []), queuedBatch(snapshot, c.voiceServerId, c.voiceAgentId)]));
            notice(chat!, "Restored to Paseo’s queue.");
          },
          reconcile: async () => {
            const legacy = controller.state.submission;
            if (legacy?.state === "dispatching") {
              const proof = await client.rpc(reconcileRpc, { generation: getGeneration()!, host: c.voiceServerId, agent: c.voiceAgentId });
              if (proof.accepted) await controller.sync(true);
              else { notice(chat!, "Acceptance is still uncertain. Saved text retained; no resend attempted."); return; }
            }
            for (const snapshot of controller.snapshots.values()) {
              if (!snapshot.messageId || snapshot.state !== "dispatching") continue;
              await controller.sync(true);
              let found = false;
              try { found = (await client.rpc(reconcileRpc, { generation: getGeneration()!, host: c.voiceServerId, agent: c.voiceAgentId, id: snapshot.id })).accepted; } catch {}
              let cursor: unknown;
              for (let page = 0; !found && page < 20; page++) {
                const result = await c.client.fetchAgentTimeline(c.voiceAgentId, { projection: "canonical", limit: 100, ...(cursor ? { direction: "before", cursor } : { direction: "tail" }) });
                if (result.entries.some(e => e.item.type === "user_message" && e.item.clientMessageId === snapshot.messageId)) { found = true; break; }
                if (!result.hasOlder || !result.startCursor) break;
                cursor = result.startCursor;
              }
              if (found) {
                controller.accept(snapshot, snapshot.messageId);
                if (chat!.input.value === snapshot.text) replaceText(chat!.input, "");
              }
            }
            notice(chat!, [...controller.snapshots.values()].some(s => s.state === "dispatching") ? "Acceptance is still uncertain. Text retained; no resend attempted." : "Acceptance confirmed.");
          },
        };
        chats.set(key, chat);
        void controller.sync();
      }
      chat.input = input; install(c, chat);
      // The worker retries reads, saves and accepted-message cleanup independently.
      if (Date.now() - (chat.refreshedAt ?? 0) >= 2_000) {
        chat.refreshedAt = Date.now(); void chat.controller.sync();
      }
      for (const item of chat.queue?.read(chat.agent) ?? []) {
        const carrier = item.attachments.find((a: any) => a?.attachment?.id?.startsWith("tether-annotation-batch:")) as any;
        if (!carrier?.attachment?.annotationDrafts) continue;
        const id = carrier.attachment.id.slice("tether-annotation-batch:".length);
        if (!chat.controller.snapshots.has(id)) chat.controller.snapshots.set(id, { id, prose: item.text, text: item.text, attachments: item.attachments.filter(a => a !== carrier), drafts: carrier.attachment.annotationDrafts, draftIds: carrier.attachment.annotationDrafts.map((d: any) => d.id), queued: true, state: "prepared", messageId: null, wire: null });
      }
    }
    submitted.refresh(); ui.render();
  };
  const intercept = (event: Event) => {
    if (stopped) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('[data-tether-chat]')) return;
    let input: HTMLTextAreaElement | null = null;
    if (event instanceof KeyboardEvent) {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.defaultPrevented) return;
      if (target.matches('textarea[data-composer-input]')) input = target as HTMLTextAreaElement;
    } else {
      const pressed = target.closest<HTMLElement>('button,[role="button"]');
      if (!pressed) return;
      const edit = queuedEdit(pressed);
      if (edit) {
        const carrier = edit.item.attachments.find((a: any) => a?.attachment?.id?.startsWith("tether-annotation-batch:")) as any;
        const id = carrier?.attachment.id.slice("tether-annotation-batch:".length);
        const chat = [...chats.values()].find(a => a.controller.snapshots.has(id));
        if (chat) chat.editing = id;
        // Let Paseo restore its own text and attachments without interception.
        return;
      }
      const root = pressed.closest('[data-testid="message-input-root"]');
      if (!root || !isNativeSendButton(pressed) || pressed.getAttribute("aria-disabled") === "true" || (pressed as HTMLButtonElement).disabled) return;
      input = root.querySelector('textarea[data-composer-input]');
    }
    if (!input) return;
    const c = composer(input); if (!c) return;
    if (event instanceof KeyboardEvent && c.sendShortcut === "mod-enter" && !event.metaKey && !event.ctrlKey) return;
    const key = scope(c), chat = chats.get(key); if (!chat) return;
    if (input.value.trimStart().startsWith("/") || input.getAttribute("aria-expanded") === "true") return;
    if (input.disabled || input.readOnly || c.disabled || c.readOnly) return;
    // An earlier gesture may still have its temporary marker in this array.
    // Native conversion has already copied it; retries need exactly one marker.
    for (let i = c.attachments.length - 1; i >= 0; i--) {
      const attachment = c.attachments[i] as { attachment?: { id?: string } };
      if (attachment?.attachment?.id?.startsWith("tether-annotation-batch:")) c.attachments.splice(i, 1);
    }
    ui.stage(key);
    const existing = chat.editing && chat.controller.snapshots.get(chat.editing)
      || [...chat.controller.snapshots.values()].find(s => s.text === input!.value && (s.messageId || chat.pendingDirect.has(s.id)));
    const before = input.value;
    const snapshot = existing || chat.controller.snapshot(before, c.attachments);
    if (!snapshot) return;
    if (existing) existing.text = before;
    const marker = queuedBatch(snapshot, chat.host, chat.agent).attachments.at(-1)!;
    const gesture = Symbol();
    chat.pendingDirect.set(snapshot.id, gesture); chat.direct = snapshot.id;
    try {
      if (!existing) replaceText(input, snapshot.text);
      // Paseo converts this native attachment synchronously before image encoding.
      // Its identity survives async dispatch; the transport removes it from both
      // the outgoing payload and the optimistic transcript's shared attachment array.
      c.attachments.push(marker);
    } catch {
      if (input.value === snapshot.text && !existing) replaceText(input, before);
      chat.pendingDirect.delete(snapshot.id); chat.direct = undefined;
      if (!existing) chat.controller.release(snapshot.id);
      notice(chat, "Automatic attachment unavailable. Copy the comments from the annotations control to include them."); return;
    }
    // The original event proceeds with the live textarea value. If Paseo did
    // nothing, undo only our exact insertion, preserving any later typing.
    setTimeout(() => {
      const markerIndex = c.attachments.indexOf(marker);
      if (markerIndex >= 0) c.attachments.splice(markerIndex, 1);
      if (existing || chat.pendingDirect.get(snapshot.id) !== gesture || snapshot.messageId || snapshot.queued) return;
      const current = input!.value;
      const block = snapshot.text.slice(before.trim().length);
      if (current !== snapshot.text && (!block || !current.includes(block))) return; // Native dispatch may still encode attachments.
      chat.pendingDirect.delete(snapshot.id); chat.direct = undefined;
      replaceText(input!, current === snapshot.text ? before : current.replace(block, ""));
      chat.controller.release(snapshot.id);
    }, 0);
  };
  document.addEventListener("keydown", intercept, true); document.addEventListener("click", intercept, true);
  const timer = setInterval(scan, 500); scan();
  return () => {
    stopped = true; clearInterval(timer);
    document.removeEventListener("keydown", intercept, true); document.removeEventListener("click", intercept, true);
    ui.dispose();
    submitted.dispose();
    for (const [native, patch] of patched) {
      if (patch.requestWrapper && native.sendRequest === patch.requestWrapper) native.sendRequest = patch.requestOriginal;
      if (native.sendAgentMessage === patch.wrapper) native.sendAgentMessage = patch.original;
      if (patch.deleteWrapper && native.deleteAgent === patch.deleteWrapper) native.deleteAgent = patch.deleteOriginal;
    }
    for (const [queue, patch] of queues) if (queue.write === patch.wrapper) queue.write = patch.original;
    chats.clear();
    if (global[ownership] === owner) delete global[ownership];
  };
}
