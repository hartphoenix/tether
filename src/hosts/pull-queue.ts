import type { HostTarget } from "./host-adapter";

export type PullOrigin = "user" | "agent";
/** Agent announcements carry a local document or an authorized public reader address. */
export type PullIntentInput = {
  url?: string;
  path?: string;
  documentId?: string;
  machineId?: string;
  kind: "document" | "recents" | "agent-chat";
  roleId?: string;
  agentChatHost?: string;
  origin: PullOrigin;
  target?: HostTarget;
  sourceUrl?: string;
};
export type PullIntent = PullIntentInput & { seq: number; id: string; expiresAt: number };
export type PullBatch = { cursor: number; folio: number; intents: PullIntent[] };
export type PullStatus = { listening: boolean; pending: number; folio: number };

export class PullHostUnavailableError extends Error {
  readonly code = "host_not_connected";
  readonly status = 409;
  constructor(host: string) {
    super(`No ${host} consumer is connected. Open the Tether plugin in ${host}, or choose another host.`);
  }
}

type Waiter = { wake: () => void; finish: () => void };
/**
 * `streams` counts each plugin instance's open event streams; `announced` is the agent-chat host each instance shows a chat
 * on, held until that instance withdraws it or its last stream closes.
 */
type Channel = { intents: PullIntent[]; lastWait: number; waiting: number; waiters: Set<Waiter>; subscribers: Set<() => void>; streams: Map<string, number>; announced: Map<string, string> };

/**
 * Daemon-held open requests for hosts that cannot be driven from outside and
 * instead pull work: the host long-polls, carries out intents, and acks them.
 * An intent that no host carried out in time is dropped, so it never opens long after it was asked for.
 */
export class PullQueue {
  private readonly channels = new Map<string, Channel>();
  private readonly agentChatHosts = new Map<string, number>();
  private seq = 0;
  private folio = 0;

  constructor(private readonly options: { now?: () => number; ttlMs: number; listeningMs?: number }) {}

  private get now(): number { return (this.options.now ?? Date.now)(); }

  private channel(host: string): Channel {
    let channel = this.channels.get(host);
    if (!channel) this.channels.set(host, channel = { intents: [], lastWait: 0, waiting: 0, waiters: new Set(), subscribers: new Set(), streams: new Map(), announced: new Map() });
    return channel;
  }

  private prune(channel: Channel): void {
    const current = this.now;
    channel.intents = channel.intents.filter(intent => intent.expiresAt > current);
  }

  /** A host is listening while a wait is open or one ended within the last `listeningMs`. */
  listening(host: string): boolean {
    const channel = this.channels.get(host);
    if (!channel) return false;
    return channel.waiting > 0 || this.now - channel.lastWait < (this.options.listeningMs ?? 30_000);
  }

  supportsAgentChat(host: string, agentChatHost: string): boolean {
    if (!this.listening(host)) return false;
    if ((this.agentChatHosts.get(JSON.stringify([host, agentChatHost])) ?? 0) > this.now) return true;
    return [...this.channels.get(host)?.announced.values() ?? []].includes(agentChatHost);
  }

  enqueue(host: string, input: PullIntentInput): PullIntent {
    if (!this.listening(host) || input.kind === "agent-chat" && (!input.agentChatHost || !input.roleId || !this.supportsAgentChat(host, input.agentChatHost))) throw new PullHostUnavailableError(host);
    const channel = this.channel(host);
    this.prune(channel);
    const intent: PullIntent = { ...input, seq: ++this.seq, id: crypto.randomUUID(), expiresAt: this.now + this.options.ttlMs };
    channel.intents.push(intent);
    for (const waiter of [...channel.waiters]) waiter.wake();
    for (const subscriber of [...channel.subscribers]) subscriber();
    return intent;
  }

  /** Signal that Folio content changed; waiting hosts refetch it. */
  folioChanged(): void {
    this.folio += 1;
    for (const channel of this.channels.values()) {
      for (const waiter of [...channel.waiters]) waiter.wake();
      for (const subscriber of [...channel.subscribers]) subscriber();
    }
  }

  private batch(channel: Channel, after: number, agentChatHost?: string): PullBatch {
    this.prune(channel);
    return { cursor: this.seq, folio: this.folio, intents: channel.intents.filter(intent => intent.seq > after && (intent.kind !== "agent-chat" || !!agentChatHost && intent.agentChatHost === agentChatHost)) };
  }

  /** Resolve at once when intents newer than `after` or a newer Folio version exist; otherwise at the timeout. */
  async wait(host: string, after: number, folio: number, timeoutMs: number, signal?: AbortSignal, agentChatHost?: string): Promise<PullBatch> {
    const channel = this.channel(host);
    channel.waiting += 1;
    const capabilityKey = JSON.stringify([host, agentChatHost]);
    if (agentChatHost) this.agentChatHosts.set(capabilityKey, this.now + timeoutMs + (this.options.listeningMs ?? 30_000));
    try {
      const ready = () => this.folio > folio || this.batch(channel, after, agentChatHost).intents.length > 0;
      if (!ready() && timeoutMs > 0 && !signal?.aborted) {
        await new Promise<void>(resolve => {
          const waiter: Waiter = { wake: () => { if (ready()) finish(); }, finish: () => finish() };
          const timer = setTimeout(() => finish(), timeoutMs);
          const finish = () => {
            clearTimeout(timer);
            channel.waiters.delete(waiter);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          channel.waiters.add(waiter);
          signal?.addEventListener("abort", finish, { once: true });
        });
      }
      return this.batch(channel, after, agentChatHost);
    } finally {
      channel.waiting -= 1;
      channel.lastWait = this.now;
    }
  }

  /**
   * A host's open connection (the Paseo plugin's event stream from plugin `instance`): it listens for as long as it stays
   * subscribed, and `listener` runs on each new intent, Folio change and agent-chat announcement. The connection reads what
   * changed with `current`.
   */
  subscribe(host: string, instance: string, listener: () => void): () => void {
    const channel = this.channel(host);
    channel.waiting += 1;
    channel.subscribers.add(listener);
    channel.streams.set(instance, (channel.streams.get(instance) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      channel.subscribers.delete(listener);
      channel.waiting -= 1;
      channel.lastWait = this.now;
      const left = (channel.streams.get(instance) ?? 1) - 1;
      if (left) { channel.streams.set(instance, left); return; }
      channel.streams.delete(instance);
      // With its last stream closed, an instance shows no agent chat.
      if (channel.announced.delete(instance)) this.notify(channel);
    };
  }

  private notify(channel: Channel): void { for (const subscriber of [...channel.subscribers]) subscriber(); }

  /**
   * What plugin `instance` has to carry out: every pending intent, the Folio version, and agent-chat intents for the host it
   * shows a chat on, which it is told so it can correct it.
   */
  current(host: string, instance: string): PullBatch & { agentChatHost: string | null } {
    const channel = this.channel(host), announced = channel.announced.get(instance);
    return { ...this.batch(channel, 0, announced), agentChatHost: announced ?? null };
  }

  /** Plugin `instance`, which holds a stream open, shows an agent chat on `agentChatHost`, or none. */
  announceAgentChat(host: string, instance: string, agentChatHost: string | null): void {
    const channel = this.channel(host);
    if (!channel.streams.has(instance)) throw new PullHostUnavailableError(host);
    if ((channel.announced.get(instance) ?? null) === agentChatHost) return;
    if (agentChatHost) channel.announced.set(instance, agentChatHost); else channel.announced.delete(instance);
    this.notify(channel);
  }

  ack(host: string, ids: string[]): number {
    const channel = this.channels.get(host);
    if (!channel) return 0;
    const before = channel.intents.length;
    const acknowledged = new Set(ids);
    channel.intents = channel.intents.filter(intent => !acknowledged.has(intent.id));
    return before - channel.intents.length;
  }

  status(host: string): PullStatus {
    const channel = this.channels.get(host);
    if (channel) this.prune(channel);
    return { listening: this.listening(host), pending: channel?.intents.length ?? 0, folio: this.folio };
  }

  /** Release every open wait, e.g. at daemon shutdown. */
  close(): void {
    for (const channel of this.channels.values()) for (const waiter of [...channel.waiters]) waiter.finish();
  }
}
