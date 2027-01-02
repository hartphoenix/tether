import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { PrivateStore } from "../src/storage/private-store";
import { ChatStore } from "../src/chat/store";
import { ChatController } from "../integrations/paseo/chat/controller";
import { hasCompletedReceipt, receiptDigest, receiptRequest } from "../integrations/paseo/chat/receipts";
import { composer, inputSelector, isReadOnlyInput, livePromptHandle, shouldSubmitOnEnter } from "../integrations/paseo/chat/native";
import { startChatAnnotations } from "../integrations/paseo/chat/client";
import { parseChatRequest, type Operation } from "../integrations/paseo/chat/model";
function writeReceipt(home: string, key: string, agentId: string, fingerprint: string, state: string) {
  const db = new Database(join(home, "paseo.db"));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS message_receipts (
      receipt_key TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )`);
    db.prepare("INSERT OR REPLACE INTO message_receipts (receipt_key, agent_id, fingerprint, state, updated_at_ms) VALUES (?, ?, ?, ?, ?)").run(key, agentId, fingerprint, state, Date.now());
  } finally { db.close(); }
}
const draft = (id: string) => ({ id, quote: `quote ${id}`, feedback: "" });
const scope = '["host","agent"]';
function fixture() {
  const owner = new PrivateStore(), store = new ChatStore(owner.db);
  const run = (operation: Operation, host = "host", agent = "agent") => store.operate({ host, agent, operation });
  return { owner, store, run };
}
describe("Paseo chat annotations", () => {
  test("ordered immutable capture, empty feedback, isolation, new edits and payload cleanup", () => {
    const { owner, store, run } = fixture();
    try {
      run({ kind: "save", draft: draft("1") }); run({ kind: "save", draft: draft("2") });
      run({ kind: "save", draft: draft("1") }, "other-host");
      run({ kind: "save", draft: { ...draft("1"), feedback: "edited", from: "assistant", code: "ts" } });
      const pending = run({ kind: "capture", id: "batch", prose: "hello", attachments: [] }).submission!;
      expect(pending.draftIds).toEqual(["1", "2"]);
      expect(pending.text).toContain('from="assistant"'); expect(pending.text).toContain('feedback: ""'); expect(pending.text).not.toContain('batch');
      expect(() => run({ kind: "remove", id: "1" })).toThrow("awaiting delivery");
      run({ kind: "dispatch", id: pending.id, messageId: "native", text: pending.text, options: { messageId: "native" } });
      expect(() => run({ kind: "cancelPrepared", id: pending.id })).toThrow("uncertain");
      expect(() => run({ kind: "dispatch", id: pending.id, messageId: "again", text: pending.text, options: { messageId: "again" } })).toThrow("Tether keeps checking whether the message arrived and won't resend until it knows.");
      run({ kind: "save", draft: draft("later") });
      run({ kind: "accepted", id: pending.id, messageId: "native" });
      expect(store.read(scope)).toEqual({ drafts: [draft("later")], submission: null });
      expect(store.read('["other-host","agent"]').drafts).toHaveLength(1);
      expect(owner.db.query("SELECT count(*) AS n FROM chat_submissions").get()).toEqual({ n: 0 });
      run({ kind: "deleteChat" }); expect(store.read(scope).drafts).toHaveLength(0);
    } finally { owner.close(); }
  });
  test("save immediately followed by capture waits; save failure blocks capture until deliberate retry", async () => {
    const { owner, run } = fixture();
    let release!: () => void, fail = false;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const c = new ChatController(async op => { if (op.kind === "save") { await barrier; if (fail) throw Error("disk full"); } return run(op); }, () => {});
    try {
      const save = c.save(draft("1")), capture = c.capture("", []); release(); await save; await capture;
      expect(c.state.submission?.draftIds).toEqual(["1"]);
      await c.run({ kind: "cancelPrepared", id: c.state.submission!.id });
      fail = true; await expect(c.save(draft("2"))).rejects.toThrow("disk full");
      await expect(c.capture("", [])).rejects.toThrow("disk full");
      fail = false; await c.save(draft("2")); await c.capture("", []);
      expect(c.state.submission?.draftIds).toEqual(["1", "2"]);
    } finally { owner.close(); }
  });
  test("delete is serialized with capture, retries failed deletes, and rejects captured annotations", async () => {
    const { owner, run } = fixture();
    let fail = true, release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const controller = new ChatController(async op => {
      if (op.kind === "remove") { await barrier; if (fail) throw Error("delete failed"); }
      return run(op);
    }, () => {});
    try {
      await controller.save(draft("delete"));
      const remove = controller.remove("delete"), capture = controller.capture("", []);
      const rejected = Promise.allSettled([remove, capture]);
      release();
      for (const result of await rejected) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(result.reason.message).toBe("delete failed");
      }
      expect(controller.state.drafts.map(d => d.id)).toEqual(["delete"]);
      fail = false;
      await controller.remove("delete");
      await controller.capture("", []);
      expect(controller.state).toEqual({ drafts: [], submission: null, removed: ["delete"], revision: expect.any(String) });
      await controller.save(draft("locked")); await controller.capture("", []);
      await expect(controller.remove("locked")).rejects.toThrow("awaiting delivery");
      expect(controller.state.drafts.map(d => d.id)).toEqual(["locked"]);
      await controller.refresh();
      await controller.run({ kind: "cancelPrepared", id: controller.state.submission!.id });
      await controller.remove("locked");
      expect(controller.state.drafts).toEqual([]);
    } finally { owner.close(); }
  });
  test("ordinary sends pass through; only identified annotation sends enter durable dispatch", async () => {
    const { owner, run } = fixture(); const c = new ChatController(async op => run(op), () => {});
    const sends: unknown[] = [], options = { messageId: "native", images: [{ data: "fixture", mimeType: "image/png" }], activeTurnBehavior: "steer" };
    const send = async (_agent: string, text: string, wire: unknown) => { sends.push({ text, wire }); };
    try {
      await c.send(send, "agent", "ordinary", options); expect(sends).toHaveLength(1);
      await c.save(draft("1")); await c.capture("", []); const pending = c.state.submission!;
      await expect(c.send(send, "agent", "changed", options, pending.id)).rejects.toThrow("changed");
      await c.send(send, "agent", pending.text, options, pending.id);
      expect((sends[1] as any).wire).toBe(options); expect(c.state).toEqual({ drafts: [], submission: null, revision: expect.any(String) });
    } finally { owner.close(); }
  });
  test("lost acceptance remains uncertain and cannot automatically resend", async () => {
    const { owner, run } = fixture(); const c = new ChatController(async op => run(op), () => {}); let sends = 0;
    try {
      await c.save(draft("1")); await c.capture("", []); const p = c.state.submission!;
      const send = async () => { sends++; throw Error("lost response"); };
      await expect(c.send(send, "agent", p.text, { messageId: "native" }, p.id)).rejects.toThrow("lost response");
      await expect(c.send(send, "agent", p.text, { messageId: "new" }, p.id)).rejects.toThrow("Tether keeps checking whether the message arrived and won't resend until it knows.");
      expect(sends).toBe(1); expect(c.state.submission?.messageId).toBe("native");
    } finally { owner.close(); }
  });
  test("completed receipt proves matching payload after reopen even when timeline loses client IDs", async () => {
    const home = await mkdtemp("/tmp/tether-chat-receipts-"); const path = join(home, "tether.sqlite"); let owner = new PrivateStore(path);
    try {
      let store = new ChatStore(owner.db);
      const run = (operation: Operation) => store.operate({ host: "host", agent: "agent", operation });
      run({ kind: "save", draft: draft("1") }); const p = run({ kind: "capture", id: "batch", prose: "", attachments: [] }).submission!;
      const options = { messageId: "native", activeTurnBehavior: "steer", images: [{ data: "base64", mimeType: "image/png" }], attachments: [{ type: "text", contextKind: "chat_history", text: "history", mimeType: "text/plain" }, { type: "uploaded_file", path: "/fixture" }] };
      run({ kind: "dispatch", id: p.id, messageId: "native", text: p.text, options });
      owner.close(); owner = new PrivateStore(path); store = new ChatStore(owner.db);
      await writeFile(join(home, "server-id"), "host\n");
      const key = receiptDigest(["send", "agent", "native"]);
      const fingerprint = receiptDigest({ activeTurnBehavior: "steer", prompt: [options.attachments[0], { type: "text", text: p.text }, { type: "image", data: "base64", mimeType: "image/png" }, options.attachments[1]] });
      const restored = store.read(scope).submission!;
      expect(await receiptRequest(restored.wire!, home)).toEqual({ activeTurnBehavior: "steer", prompt: [options.attachments[0], { type: "text", text: p.text }, { type: "image", data: "base64", mimeType: "image/png" }, options.attachments[1]] });
      writeReceipt(home, key, "agent", fingerprint, "pending");
      expect(await hasCompletedReceipt(home, "host", "agent", restored)).toBe(false);
      writeReceipt(home, key, "agent", fingerprint, "completed");
      expect(await hasCompletedReceipt(home, "wrong-host", "agent", restored)).toBe(false);
      expect(await hasCompletedReceipt(home, "host", "agent", { ...restored, wire: restored.wire!.replace("base64", "different") })).toBe(false);
      const c = new ChatController(async op => run(op), () => {});
      let timelineReads = 0;
      expect(await c.reconcile(async () => ({ accepted: await hasCompletedReceipt(home, "host", "agent", restored), state: run({ kind: "accepted", id: restored.id, messageId: restored.messageId! }) }), { sendAgentMessage: async () => {}, fetchAgentTimeline: async () => { timelineReads++; return { entries: [], hasOlder: false, startCursor: null }; } }, "agent")).toBe(true);
      expect(timelineReads).toBe(0); expect(c.state.drafts).toHaveLength(0);
    } finally { owner.close(); await rm(home, { recursive: true }); }
  });
  test("Paseo 0.23+ paseo.db receipts include uploaded images read back from uploads and optional providerSwitch", async () => {
    const home = await realpath(await mkdtemp("/tmp/tether-chat-uploads-"));
    try {
      await mkdir(join(home, "uploads")); await writeFile(join(home, "server-id"), "host\n");
      const path = join(home, "uploads", "picture.png"); await writeFile(path, "png bytes");
      const image = { type: "uploaded_file", role: "image", id: "picture", fileName: "picture.png", mimeType: "image/png", size: 1, path };
      const wire = (attachment: object, extra: Record<string, unknown> = {}) => JSON.stringify({ text: " batch ", options: { messageId: "native", activeTurnBehavior: "queue", attachments: [attachment], ...extra } });
      // Paseo's request: the image's bytes join the prompt; its listing carries the measured size and real path.
      const request = { activeTurnBehavior: "queue", prompt: [{ type: "text", text: "batch" }, { type: "image", data: Buffer.from("png bytes").toString("base64"), mimeType: "image/png" }],
        uploadedImages: [{ id: "picture", fileName: "picture.png", mimeType: "image/png", size: 9, path }] };
      expect(await receiptRequest(wire(image), home)).toEqual(request);
      const key = receiptDigest(["send", "agent", "native"]);
      writeReceipt(home, key, "agent", receiptDigest(request), "completed");
      const submission = { id: "batch", prose: "", text: "batch", attachments: [], draftIds: [], messageId: "native", state: "dispatching" as const };
      expect(await hasCompletedReceipt(home, "host", "agent", { ...submission, wire: wire(image) })).toBe(true);
      const outside = join(home, "picture.png"); await writeFile(outside, "png bytes");
      expect(await hasCompletedReceipt(home, "host", "agent", { ...submission, wire: wire({ ...image, path: outside }) })).toBe(false);
    } finally { await rm(home, { recursive: true }); }
  });
  test("a save during receipt reconciliation remains visible after the receipt returns", async () => {
    const { owner, run } = fixture();
    const c = new ChatController(async op => run(op), () => {});
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    try {
      await c.save(draft("first")); await c.capture("", []); const p = c.state.submission!;
      await c.run({ kind: "dispatch", id: p.id, messageId: "native", text: p.text, options: { messageId: "native" } });
      const reconcile = c.reconcile(async () => {
        const state = run({ kind: "accepted", id: p.id, messageId: "native" }); entered(); await barrier;
        return { accepted: true, state };
      }, { sendAgentMessage: async () => {}, fetchAgentTimeline: async () => { throw Error("Receipt should suffice"); } }, "agent");
      await started; const save = c.save(draft("newer")); release();
      await reconcile; await save;
      expect(c.state.drafts).toEqual([draft("newer")]);
    } finally { owner.close(); }
  });
  test("PromptEditor selector, sendShortcut gating, read-only checks, and live ref reading", () => {
    expect(inputSelector).toBe("[data-prompt-editor]");
    const base = { key: "Enter", shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, isComposing: false };
    expect(shouldSubmitOnEnter(base, {})).toBe(true);
    expect(shouldSubmitOnEnter(base, { sendShortcut: "enter" })).toBe(true);
    expect(shouldSubmitOnEnter({ ...base, ctrlKey: true }, { sendShortcut: "enter" })).toBe(true);
    expect(shouldSubmitOnEnter({ ...base, shiftKey: true }, { sendShortcut: "enter" })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, altKey: true }, { sendShortcut: "enter" })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, isComposing: true }, { sendShortcut: "enter" })).toBe(false);
    expect(shouldSubmitOnEnter(base, { sendShortcut: "mod-enter" })).toBe(false);
    expect(shouldSubmitOnEnter({ ...base, metaKey: true }, { sendShortcut: "mod-enter" })).toBe(true);
    expect(shouldSubmitOnEnter({ ...base, ctrlKey: true }, { sendShortcut: "mod-enter" })).toBe(true);
    expect(shouldSubmitOnEnter({ ...base, metaKey: true, shiftKey: true }, { sendShortcut: "mod-enter" })).toBe(false);

    const makeEl = (attrs: Record<string, string | null>, contentEditable = "true") => ({
      getAttribute: (name: string) => attrs[name] ?? null,
      contentEditable,
    } as unknown as HTMLElement);
    expect(isReadOnlyInput(makeEl({}))).toBe(false);
    expect(isReadOnlyInput(makeEl({ "aria-readonly": "true" }))).toBe(true);
    expect(isReadOnlyInput(makeEl({ "aria-disabled": "true" }))).toBe(true);
    expect(isReadOnlyInput(makeEl({ contenteditable: "false" }))).toBe(true);
    expect(isReadOnlyInput(makeEl({}, "false"))).toBe(true);

    const fakeInput = makeEl({});
    const props = {
      voiceServerId: "host",
      voiceAgentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      attachments: [],
      onSubmit() {},
      client: { sendAgentMessage: async () => {}, fetchAgentTimeline: async () => ({ entries: [], hasOlder: false, startCursor: null }) },
      defaultSendBehavior: "steer",
      sendShortcut: "mod-enter",
      isAgentRunning: false,
    };
    const editorReplaced: string[] = [];
    const messageInputReplaced: string[] = [];
    const editorRef = { current: { getText: () => "inner editor text", replaceText(t: string) { editorReplaced.push(t); } } };
    const messageInputRef = { current: { getText: () => "message input text", replaceText(t: string) { messageInputReplaced.push(t); } } };
    const hostWrapper = makeEl({});
    Reflect.set(hostWrapper, "__reactFiber$test", {
      memoizedProps: { ref: editorRef },
      return: { memoizedProps: props },
    });
    // TipTap/ProseMirror mounts [data-prompt-editor] imperatively inside a React-owned wrapper div.
    const imperativeInput = { ...makeEl({}), parentElement: hostWrapper } as unknown as HTMLElement;
    expect(composer(imperativeInput)).toBe(props);
    const fallbackHandle = livePromptHandle(imperativeInput)!;
    expect(fallbackHandle.getText()).toBe("inner editor text");
    fallbackHandle.replaceText("updated inner");
    expect(editorReplaced).toEqual(["updated inner"]);

    // When MessageInput also exposes a ref, prefer it so onChangeText stays in sync on remote-host writes.
    Reflect.set(hostWrapper, "__reactFiber$test", {
      memoizedProps: { ref: editorRef },
      return: { memoizedProps: props, ref: messageInputRef },
    });
    const preferredHandle = livePromptHandle(imperativeInput)!;
    expect(preferredHandle.getText()).toBe("message input text");
    preferredHandle.replaceText("updated message input");
    expect(messageInputReplaced).toEqual(["updated message input"]);
    expect(editorReplaced).toEqual(["updated inner"]);
  });
  test("sendAgentMessage forwards resolved value; remote-host fallback writes via live handle; unavailable writer sets notice", async () => {
    const dom = new JSDOM(`<!doctype html><body><div data-testid="message-input-root"><div data-prompt-editor="" contenteditable="true"></div></div></body>`, { url: "http://localhost/" });
    Object.defineProperty(dom.window.document, "hidden", { configurable: true, value: false });
    const g = globalThis as Record<string, unknown>;
    const savedGlobals = new Map<string, unknown>();
    const domGlobals: Record<string, unknown> = {
      window: dom.window, document: dom.window.document, Node: dom.window.Node, Element: dom.window.Element,
      HTMLElement: dom.window.HTMLElement, KeyboardEvent: dom.window.KeyboardEvent, MutationObserver: dom.window.MutationObserver,
      ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
      requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
      paseoDesktop: {},
    };
    for (const [k, v] of Object.entries(domGlobals)) { savedGlobals.set(k, g[k]); g[k] = v; }
    const { owner, run } = fixture();
    const agent = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    run({ kind: "save", draft: draft("remote-1") }, "remote-host", agent);
    let stop: (() => void) | undefined;
    try {
      const editor = dom.window.document.querySelector<HTMLElement>("[data-prompt-editor]")!;
      let editorText = "hello remote";
      const sent: { text: string; options: unknown }[] = [];
      const nativeClient = {
        async sendAgentMessage(_agent: string, text: string, options: { messageId: string; [key: string]: unknown }) {
          sent.push({ text, options });
          return { deliveryStatus: "queued" };
        },
        async fetchAgentTimeline() { return { entries: [], hasOlder: false, startCursor: null }; },
      };
      const props = {
        voiceServerId: "remote-host", voiceAgentId: agent, client: nativeClient, attachments: [],
        onSubmit() {}, defaultSendBehavior: "steer", isAgentRunning: false,
      };
      const handleRef = { current: { getText: () => editorText, replaceText: (t: string) => { editorText = t; } } };
      Reflect.set(editor, "__reactFiber$test", { memoizedProps: props, ref: handleRef });
      const panels = new Map<string, HTMLElement>();
      const pluginClient = {
        composers: () => [], // Remote host: plugin's own host has no PluginComposer for this agent.
        rpc: async (_contract: unknown, input: { host: string; agent: string; operation: Operation }) => run(input.operation, input.host, input.agent),
        subscribe: (_contract: unknown, _input: unknown, onEvent: (e: unknown) => void) => {
          queueMicrotask(() => onEvent({ revision: null }));
          return Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} });
        },
      };
      stop = startChatAnnotations(pluginClient as any, () => "gen-1", {
        update(key, _input, panel) { panels.set(key, panel); },
        remove(key) { panels.delete(key); },
        dispose() { panels.clear(); },
      });
      await new Promise(r => setTimeout(r, 20));
      // 1) Remote-host fallback writes via live handle on Enter, and wrapped sendAgentMessage preserves return value.
      editor.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      expect(editorText).toContain("quote remote-1");
      const sendResult = await nativeClient.sendAgentMessage(agent, editorText, { messageId: "msg-1", activeTurnBehavior: "queue" });
      expect(sendResult).toEqual({ deliveryStatus: "queued" });
      expect(sent).toHaveLength(1);
      // 2) Unavailable writer: neither client.composers nor a live handle -> surfaces notice instead of silently dropping notes.
      run({ kind: "save", draft: draft("remote-2") }, "remote-host", agent);
      Reflect.set(editor, "__reactFiber$test", { memoizedProps: props });
      await new Promise(r => setTimeout(r, 20));
      // Trigger refresh by notifying or re-starting with new draft already persisted.
      stop();
      stop = startChatAnnotations(pluginClient as any, () => "gen-1", {
        update(key, _input, panel) { panels.set(key, panel); },
        remove(key) { panels.delete(key); },
        dispose() { panels.clear(); },
      });
      await new Promise(r => setTimeout(r, 20));
      editor.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const panel = panels.get(JSON.stringify(["remote-host", agent]))!;
      expect(panel.querySelector("[aria-live]")?.textContent).toBe("Notes weren’t attached");
    } finally {
      stop?.();
      owner.close();
      dom.window.close();
      for (const [k, v] of savedGlobals) {
        if (v === undefined) delete g[k]; else g[k] = v;
      }
    }
  });
  test("service validation rejects invalid scopes and malformed anchors", () => {
    expect(() => parseChatRequest({ host: "", agent: "a", operation: { kind: "deleteChat" } })).toThrow();
    expect(() => parseChatRequest({ host: "h", agent: "a", operation: { kind: "save", draft: { ...draft("1"), anchor: { start: -1 } } } })).toThrow();
  });
});
