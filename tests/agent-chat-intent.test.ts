import { openAgentChat } from "../integrations/paseo/client/agent-chat";
import { expect, test } from "bun:test";
import { PullQueue } from "../src/hosts/pull-queue";
import { intentSchema, type PumpBatch } from "../integrations/paseo/shared/contracts";
import { Hub, type HubOptions, type WaitBatch } from "../integrations/paseo/server/hub";
import { acceptBatch, lendAgentOpener, lendOpener, runOrHold, sourceKey, type Delivery } from "../integrations/paseo/client/state";

const documentId = crypto.randomUUID();
const chat = { kind: "agent-chat" as const, id: "chat", roleId: "paseo:role", documentId, workspaceId: "workspace" };

test("agent chat is a distinct validated intent; legacy, unsupported and wrong-host polls never receive it", async () => {
  expect(intentSchema.parse(chat)).toEqual(chat);
  expect(intentSchema.safeParse({ ...chat, roleId: undefined, url: "https://example.com" }).success).toBe(false);
  expect(intentSchema.safeParse({ ...chat, kind: "unknown", url: "https://example.com" }).success).toBe(false);
  let now = 100_000;
  const queue = new PullQueue({ ttlMs: 60_000, now: () => now });
  const input = { kind: "agent-chat" as const, origin: "user" as const, roleId: "paseo:role", documentId, agentChatHost: "host" };
  await queue.wait("paseo", 0, -1, 0);
  expect(() => queue.enqueue("paseo", input)).toThrow();
  await queue.wait("paseo", 0, -1, 0, undefined, "host");
  queue.enqueue("paseo", input);
  expect((await queue.wait("paseo", 0, -1, 0)).intents).toEqual([]);
  expect((await queue.wait("paseo", 0, -1, 0, undefined, "other-host")).intents).toEqual([]);
  expect((await queue.wait("paseo", 0, -1, 0, undefined, "host")).intents).toHaveLength(1);
  now += 30_001;
  await queue.wait("paseo", 0, -1, 0); // Old plugins keep listening, without new capabilities.
  expect(() => queue.enqueue("paseo", input)).toThrow();
  queue.close();
});

test("hub announces only mounted navigation and leases chat only to capable clients", async () => {
  let receiver = "old", now = 100_000;
  const calls: Array<{ path: string; body: any }> = [];
  const hub = new Hub({ now: () => now, agentChatHost: () => "host", readerHost: async () => "host", tether: {
    on: () => () => {}, start: () => true, reconnect: () => false,
    request: async (path: string, body: unknown) => {
      calls.push({ path, body });
      if (path === "/control/folio/list") return { files: [] };
      if (path === "/control/hosts/paseo/agent-chat") return { agentId: receiver, hostId: "host" };
      return {};
    },
  } as unknown as HubOptions["tether"] });
  const showing = () => calls.filter(call => call.path === "/control/hosts/paseo/agent-chat-host").map(call => call.body.agentChatHost);
  // Tether's stream says which agent-chat host it shows intents to; the hub tells it only when that should change.
  const batch = (agentChatHost: string | null, intents: unknown[] = []) => ({ cursor: 1, folio: 0, instanceId: "daemon", intents, agentChatHost }) as WaitBatch;
  try {
    await hub.absorb(batch(null, [{ ...chat, seq: 1, origin: "user", target: { workspaceId: "workspace" }, expiresAt: 200_000 }]));
    expect(showing()).toEqual([]);
    expect(hub.batch(true).intents).toEqual([]);
    // A client's subscription that shows an agent chat: Tether is told while it stays open.
    const controller = new AbortController();
    let watching!: Promise<void>;
    const offered = await new Promise<PumpBatch>(resolve => { watching = hub.watch(true, true, controller.signal, resolve); });
    expect(offered.intents).toEqual([chat]);
    expect(showing()).toEqual(["host"]);
    await hub.absorb(batch("host"));
    expect(showing()).toEqual(["host"]);
    receiver = "replacement";
    expect(await hub.agentChat(documentId, chat.roleId)).toEqual({ agentId: "replacement", hostId: "host" });
    // The subscription closes: Tether is told no client shows an agent chat.
    controller.abort();
    await watching;
    await Bun.sleep(0);
    expect(showing()).toEqual(["host", null]);
  } finally { hub.stop(); }
});

test("navigation runs once and acknowledges only after asynchronous role resolution and open succeed", async () => {
  acceptBatch({ connection: { generation: "chat-generation", tetherPath: "", profile: "test" }, revision: 0, folio: [], notices: {}, intents: [], buttons: true, status: { connected: true, tether: "chat-daemon", error: null } });
  const delivery: Delivery = { ...chat, generation: "chat-generation", source: sourceKey() };
  const acked: string[] = [], opened: string[] = [];
  const ack = (intent: Delivery) => { acked.push(intent.id); };
  const browser = lendOpener(() => { throw Error("Chat reached the browser opener"); }, ack);
  let finish!: () => void;
  let receiver = "old";
  const release = lendAgentOpener(async () => { await new Promise<void>(resolve => { finish = resolve; }); opened.push(receiver); }, ack);
  try {
    expect(runOrHold(delivery, ack)).toBe(true);
    expect(runOrHold(delivery, ack)).toBe(true);
    expect(acked).toEqual([]);
    receiver = "replacement";
    finish(); await Bun.sleep(0);
    expect(opened).toEqual(["replacement"]);
    expect(acked).toEqual(["chat"]);
    runOrHold(delivery, ack);
    expect(opened).toHaveLength(1);
  } finally { release(); browser(); }
});


test("the panel navigation resolves the current role and calls openAgent on its own server", async () => {
  const delivery: Delivery = { ...chat, generation: "generation", source: "source" };
  const calls: unknown[] = [];
  let current = true;
  const resolve = async (input: unknown) => { calls.push(input); return { agentId: "replacement", hostId: "host" }; };
  const openAgent = async (input: unknown) => { calls.push(input); };
  await openAgentChat(delivery, resolve, openAgent, "selected-server", () => current);
  expect(calls).toEqual([{ generation: "generation", documentId, roleId: chat.roleId }, { agentId: "replacement", serverId: "selected-server" }]);
  current = false;
  await expect(openAgentChat(delivery, resolve, openAgent, "selected-server", () => current)).rejects.toThrow("context changed");
  expect(calls).toHaveLength(3);
});
