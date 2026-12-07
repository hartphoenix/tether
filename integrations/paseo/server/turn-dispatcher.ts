import type { HostSignal } from "../shared/turns";
import type { AgentSnapshot, Position, TurnAgentHandle, TurnHost } from "./turn-sdk";
import type { TurnSnapshot, TurnTransport } from "./turn-transport";
import { hasCompletedReceipt } from "../chat/receipts";

// A persisted closed session is resumable through Paseo's timeline/send APIs.
// Merely refreshing metadata must not start its provider process.
const gone = (agent: AgentSnapshot | undefined) => !agent || !!agent.archivedAt;
function unavailable(agent: AgentSnapshot | undefined): string | undefined {
  if (gone(agent)) return "Paseo agent is missing or archived.";
  if (agent!.pendingPermissions?.length) return "Paseo agent is waiting for permission.";
  if (!["idle", "running", "closed"].includes(agent!.status)) return "Paseo agent is unavailable.";
}
/** Every Go steers a running turn: Paseo's default, and the plugin cannot read the app's send setting. */
export const sendOptions = (signal: HostSignal) => ({ messageId: signal.signalId, activeTurnBehavior: "steer" as const });
export const PASEO_REASONS = {
  unconfirmed: "Paseo didn't confirm the Go arrived.",
  undelivered: "Paseo didn't deliver the Go.",
  restore: "Paseo couldn't reopen the agent's conversation.",
  turnFailed: "Paseo reported a failed turn. Review the agent conversation.",
} as const;

const delay = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
  if (signal.aborted) done();
});

/**
 * Look a Go up in the recipient's log by its message ID: `absent` only when the whole range after
 * the pre-send position was read; `unknown` when it could not be.
 */
export async function findTurnInput(agent: TurnAgentHandle, signal: HostSignal): Promise<"found" | "absent" | "unknown"> {
  const matches = (page: Awaited<ReturnType<TurnAgentHandle["timeline"]["refetch"]>>) => page.entries.some(({ item }) =>
    item.type === "user_message" && (item.clientMessageId === signal.signalId || item.messageId === signal.signalId || item.text?.includes(`signal-id="${signal.signalId}"`)));
  const latest = await agent.timeline.refetch({ direction: "tail", limit: 1, projection: "canonical" });
  if (matches(latest)) return "found";
  let position = signal.position as Position | undefined;
  if (!position || typeof position.epoch !== "string" || !Number.isSafeInteger(position.seq) || position.epoch !== latest.epoch) return "unknown";
  for (let page = 0; page < 8; page++) {
    const result = await agent.timeline.refetch({ direction: "after", cursor: position, limit: 128, projection: "canonical" });
    if (result.epoch !== position.epoch) return "unknown";
    if (matches(result)) return "found";
    if (!result.hasNewer || !result.endCursor || result.endCursor.seq <= position.seq) return "absent";
    position = result.endCursor;
  }
  return "unknown";
}

/** Reconciles that run at once, each asking Paseo for an agent and possibly telling Tether. */
const CONCURRENT = 4;

/** A plugin-owned event consumer. No timer invokes a model or repeats a send. */
export class TurnDispatcher {
  private snapshot: TurnSnapshot = { revision: -1, subscriptions: [], signals: [] };
  private watchers = new Map<string, () => void>();
  private active = new Map<string, Promise<void>>();
  private rerun = new Set<string>();
  /** Each agent's own entries in the last snapshot: a new snapshot wakes only agents whose entries changed. */
  private entries = new Map<string, string>();
  /** Agents waiting for a free reconcile; at most `CONCURRENT` run at once, so K agents never mean K connections at once. */
  private waiting = new Set<string>();
  /** The availability last reported for each agent on this connection; for an agent with no Go in flight, an unchanged one isn't sent again. */
  private reported = new Map<string, string>();
  constructor(private host: TurnHost, private transport: TurnTransport, private token: () => string, private lifetime: AbortSignal,
    private recoveryDelays = [250, 1000, 2000, 4000], private onFailure: () => void = () => {}) {}
  update(snapshot: TurnSnapshot): void {
    if (this.lifetime.aborted || snapshot.revision < this.snapshot.revision) return;
    this.snapshot = snapshot;
    const agents = new Set([...snapshot.subscriptions, ...snapshot.signals].map(s => s.recipientId ?? s.agentId));
    for (const [id, off] of this.watchers) if (!agents.has(id)) { off(); this.watchers.delete(id); }
    const entries = new Map([...agents].map(id => [id, JSON.stringify([
      snapshot.subscriptions.filter(s => (s.recipientId ?? s.agentId) === id), snapshot.signals.filter(s => (s.recipientId ?? s.agentId) === id)])]));
    for (const id of agents) {
      // Paseo's own news of an agent arrives through its watcher; Tether's snapshot matters to an agent only where it changed.
      const changed = this.entries.get(id) !== entries.get(id);
      if (!snapshot.signals.some(s => s.create && s.agentId === id) && !this.watchers.has(id)) this.watchers.set(id, this.host.agent(id.slice(6)).subscribe(() => this.wake(id)));
      if (changed) this.wake(id);
    }
    this.entries = entries;
  }
  wake(agentId: string): void {
    if (this.lifetime.aborted) return;
    if (this.active.has(agentId)) { this.rerun.add(agentId); return; }
    if (this.active.size >= CONCURRENT) { this.waiting.add(agentId); return; }
    this.waiting.delete(agentId);
    const task = this.reconcile(agentId).catch(() => { if (!this.lifetime.aborted) this.onFailure(); }).finally(() => {
      this.active.delete(agentId);
      if (this.rerun.delete(agentId)) this.wake(agentId);
      for (const next of [...this.waiting]) { if (this.active.size >= CONCURRENT) break; this.wake(next); }
    });
    this.active.set(agentId, task);
  }
  private current(signal: HostSignal): boolean {
    return !this.lifetime.aborted && this.snapshot.signals.some(s => s.signalId === signal.signalId) && (signal.handoff === true || this.snapshot.subscriptions.some(s => s.signalId === signal.signalId));
  }
  private async receipt(signal: HostSignal, action: string, input: Record<string, unknown> = {}): Promise<HostSignal> {
    this.lifetime.throwIfAborted();
    return this.transport.command({ hostId: this.host.hostId, token: this.token(), signalId: signal.signalId, action, ...input });
  }
  /** The cheapest checks the plugin can make: the recipient's log, then Paseo's durable receipt. */
  private async lookup(agent: TurnAgentHandle, signal: HostSignal): Promise<"found" | "absent" | "unknown"> {
    let found: "found" | "absent" | "unknown" = "unknown";
    try { found = await findTurnInput(agent, signal); } catch { /* A durable receipt is independent evidence. */ }
    if (found === "found") return found;
    const receipt = await hasCompletedReceipt(this.host.home, this.host.hostId, (signal.recipientId ?? signal.agentId).slice(6), {
      id: signal.signalId, messageId: signal.signalId, state: "dispatching", text: signal.text, prose: "", attachments: [], draftIds: [],
      wire: JSON.stringify({ text: signal.text, options: sendOptions(signal) }),
    }).catch(() => false);
    return receipt ? "found" : found;
  }
  /** A short wait for a lost answer to show up. */
  private async recover(agent: TurnAgentHandle, signal: HostSignal): Promise<"found" | "absent" | "unknown" | "gone"> {
    let result: "found" | "absent" | "unknown" = "unknown";
    for (const ms of this.recoveryDelays) {
      await delay(ms, this.lifetime);
      if (!this.current(signal)) return "gone";
      result = await this.lookup(agent, signal);
      if (result === "found") return result;
    }
    return result;
  }
  /**
   * Settle a send whose answer was lost. Found: it arrived. Proven absent: send it again once, with
   * the same message ID, which Paseo also deduplicates. Not established: the Go failed, and pressing
   * Go again is safe.
   */
  private async settle(agent: TurnAgentHandle, signal: HostSignal): Promise<void> {
    const result = await this.recover(agent, signal);
    if (result === "gone") return;
    if (result === "found") await this.receipt(signal, "accepted");
    else if (result === "absent" && !signal.resent) { await this.receipt(signal, "requeue"); this.wake(signal.recipientId ?? signal.agentId); }
    else await this.receipt(signal, "failed", { reason: result === "absent" ? PASEO_REASONS.undelivered : PASEO_REASONS.unconfirmed });
  }
  private async reconcile(agentId: string): Promise<void> {
    const signals = this.snapshot.signals.filter(s => (s.recipientId ?? s.agentId) === agentId);
    const creation = signals.find(s => s.create);
    if (creation) {
      if (!this.host.createAgent) return;
      try {
        const recipientId = await this.host.createAgent(creation.create!.workspaceId, creation.create!.templateId, creation.operationId);
        if (this.current(creation)) await this.receipt(creation, "created", { agentId: recipientId });
      } catch {
        if (this.current(creation)) await this.receipt(creation, "failed", { reason: "Agent creation could not be confirmed. Check the workspace before retrying." });
      }
      return;
    }
    const agent = this.host.agent(agentId.slice(6));
    const initial = (await agent.refresh())?.agent;
    const reason = unavailable(initial);
    // The host's report of the agent: completion and busy are decided from it in Tether. With a Go in flight every report
    // counts (an idle report settles the turn); without one, an unchanged report isn't sent again.
    const availability = { agentId, ...(reason ? { reason } : {}),
      // A turn waiting on a permission prompt has not finished.
      ...(initial && !initial.archivedAt ? { running: initial.status === "running" || !!initial.pendingPermissions?.length,
        ...(initial.status !== "running" && initial.lastError ? { error: PASEO_REASONS.turnFailed } : {}) } : {}) };
    const key = JSON.stringify(availability);
    if (signals.length || this.reported.get(agentId) !== key) {
      await this.transport.command({ action: "availability", hostId: this.host.hostId, token: this.token(), ...availability });
      this.reported.set(agentId, key);
    }
    if (reason) {
      // A missing agent can't take any Go; one waiting on a permission prompt holds them.
      if (gone(initial)) for (const signal of signals) if (this.current(signal)) await this.receipt(signal, "failed", { reason });
      return;
    }
    for (let signal of signals) {
      if (!this.current(signal)) continue;
      if (signal.state === "dispatching") { await this.settle(agent, signal); continue; }
      if (signal.state !== "pending") continue;
      let snapshot = (await agent.refresh())?.agent;
      if (!snapshot || unavailable(snapshot)) return;
      let page;
      try {
        // This restores a closed provider only for a durable human invitation.
        page = await agent.timeline.refetch({ direction: "tail", limit: 1, projection: "canonical" });
      } catch {
        if (this.current(signal)) await this.receipt(signal, "failed", { reason: PASEO_REASONS.restore });
        continue;
      }
      if (!this.current(signal)) continue;
      // Restoring can reveal an archive or a permission prompt.
      snapshot = (await agent.refresh())?.agent;
      if (unavailable(snapshot)) { if (gone(snapshot)) await this.receipt(signal, "failed", { reason: unavailable(snapshot) }); return; }
      signal = await this.receipt(signal, "claim", { position: page.endCursor ?? { epoch: page.epoch, seq: 0 } });
      if (this.lifetime.aborted) return;
      // Verify the lease immediately before crossing the host acceptance boundary.
      // A competing adapter sees "dispatching" and can only reconcile.
      try {
        snapshot = (await agent.refresh())?.agent;
        const blocked = unavailable(snapshot);
        if (blocked) { await this.receipt(signal, "failed", { reason: blocked }); continue; }
        await this.transport.command({ hostId: this.host.hostId, token: this.token(), signalId: signal.signalId, action: "verify" });
        this.lifetime.throwIfAborted();
        await agent.send(signal.text, sendOptions(signal));
        // Paseo's direct send acknowledges startup or steering before returning.
        await this.receipt(signal, "accepted");
      } catch {
        if (this.lifetime.aborted) return;
        await this.settle(agent, signal);
      }
    }
  }
  async settled(): Promise<void> { while (this.active.size) await Promise.all([...this.active.values()]); }
  stop(): void { for (const off of this.watchers.values()) off(); this.watchers.clear(); this.waiting.clear(); }
}

export { delay as waitForTurnConnection };
