import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostSignal, HostTurns } from "./host-turns";

/**
 * Hosts whose Go presses the daemon delivers itself. Paseo sessions keep the plugin's push;
 * these IDs never reach the Paseo adapter, whose snapshots are scoped to its own daemon ID.
 */
export const LOCAL_HOSTS = { cmux: "tether:cmux", wave: "tether:wave", terminal: "tether:terminal" } as const;
export type LocalHostId = typeof LOCAL_HOSTS[keyof typeof LOCAL_HOSTS];
export type Delivery = "paseo" | "cmux" | "pull";
export const isLocalHost = (hostId: unknown): hostId is LocalHostId => Object.values(LOCAL_HOSTS).includes(hostId as LocalHostId);
export const deliveryOf = (hostId: string): Delivery => hostId === LOCAL_HOSTS.cmux ? "cmux" : isLocalHost(hostId) ? "pull" : "paseo";
/** Agent sessions that can receive a handoff: a signed identity from a known agent runtime. */
export const isSessionIdentity = (id: unknown): id is string => typeof id === "string" && /^(?:paseo|claude|codex):[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(id);

/** The host a non-Paseo agent session runs in, read from that session's own environment. */
export function sessionHost(env: Record<string, string | undefined>): LocalHostId {
  if (env.CMUX_SURFACE_ID?.trim() && env.CMUX_WORKSPACE_ID?.trim()) return LOCAL_HOSTS.cmux;
  if (env.WAVETERM === "1") return LOCAL_HOSTS.wave;
  return LOCAL_HOSTS.terminal;
}

export type CmuxSession = { workspaceId: string; surfaceId: string; idle: boolean; updatedAt: number };
type HookSession = { sessionId?: unknown; surfaceId?: unknown; workspaceId?: unknown; agentLifecycle?: unknown; updatedAt?: unknown };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Resolve an agent session to the cmux surface running it, from the state cmux's agent hooks
 * record (`cmux hooks setup`). A surface that now runs a newer session is not this agent's.
 */
export async function cmuxSession(hookDir: string, recipientId: string): Promise<CmuxSession | undefined> {
  const separator = recipientId.indexOf(":"), kind = recipientId.slice(0, separator), id = recipientId.slice(separator + 1);
  if (kind !== "claude" && kind !== "codex") return undefined;
  let state: { sessions?: Record<string, HookSession>; activeSessionsBySurface?: Record<string, { sessionId?: unknown }> };
  try { state = JSON.parse(await readFile(join(hookDir, `${kind}-hook-sessions.json`), "utf8")); }
  catch { return undefined; }
  const sessions = state.sessions && typeof state.sessions === "object" ? Object.values(state.sessions) : [];
  const session = sessions.find(s => s?.sessionId === id);
  if (!session || typeof session.surfaceId !== "string" || typeof session.workspaceId !== "string" || !uuid.test(session.surfaceId) || !uuid.test(session.workspaceId)) return undefined;
  const surface = session.surfaceId.toLowerCase(), updatedAt = typeof session.updatedAt === "number" ? session.updatedAt : 0;
  const active = Object.entries(state.activeSessionsBySurface ?? {}).find(([key]) => key.toLowerCase() === surface)?.[1]?.sessionId;
  if (active !== undefined ? active !== id : sessions.some(s => s !== session && typeof s?.surfaceId === "string" && s.surfaceId.toLowerCase() === surface && Number(s.updatedAt ?? 0) > updatedAt)) return undefined;
  return { workspaceId: session.workspaceId, surfaceId: session.surfaceId, idle: session.agentLifecycle === "idle", updatedAt };
}

export type LocalTurnOptions = {
  hookDir: string;
  /** Types one line into a cmux surface and submits it, through the cmux bridge. */
  send(target: { workspaceId: string; surfaceId: string }, text: string): Promise<void>;
  /** Whether the cmux bridge can send now; a press waits for pull otherwise. */
  sendReady(): Promise<boolean>;
  /** A desktop notification in Wave; best effort. */
  notify(title: string, body: string): Promise<void>;
  name(roleId: string): string;
  pollMs?: number;
};
type Wait = { turn: { signalId: string; cursor: string; sequence: number; requestedAt: string; path: string; agentId: string } } | { turn: null; cursor: string };

const PULL_REASON = "Waiting for the agent's turn wait";
const cursorOf = (signal: HostSignal) => `pull:${signal.signalId}`;
const recipient = (s: { agentId: string; recipientId?: string }) => s.recipientId ?? s.agentId;
/** A press typed into a cmux surface records it; a press claimed by turn wait does not. */
const pushed = (signal: HostSignal) => typeof (signal.position as { surfaceId?: unknown } | undefined)?.surfaceId === "string";

/**
 * Delivers Go presses for agents outside Paseo. cmux: typed into the agent's own surface only
 * while cmux reports it idle; otherwise held. Everything else, and any cmux press without a
 * mapped surface or bridge, waits for the agent's `turn wait`. Never falls back to Paseo.
 */
export class LocalTurnDelivery {
  private readonly instance = `local:${crypto.randomUUID()}`;
  private timer?: ReturnType<typeof setInterval>;
  private off?: () => void;
  private driving?: Promise<void>;
  private again = false;
  private readonly notified = new Set<string>();
  private stopped = false;
  constructor(private readonly turns: HostTurns, private readonly options: LocalTurnOptions) {}

  start(): void {
    this.renew();
    this.off = this.turns.subscribe(() => void this.drive());
    this.timer = setInterval(() => { this.renew(); void this.drive(); }, this.options.pollMs ?? 1000);
    void this.drive();
  }
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer); this.off?.();
    for (const hostId of Object.values(LOCAL_HOSTS)) { const lease = this.turns.lease("local", hostId, this.instance); this.turns.release("local", hostId, lease.token); }
  }
  private renew(): void { for (const hostId of Object.values(LOCAL_HOSTS)) this.turns.lease("local", hostId, this.instance); }
  private token(hostId: LocalHostId): string { return this.turns.lease("local", hostId, this.instance).token; }

  /** One pass at a time; a change during a pass schedules another. */
  drive(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.driving) { this.again = true; return this.driving; }
    this.driving = (async () => {
      do { this.again = false; await this.pass().catch(() => {}); } while (this.again && !this.stopped);
    })().finally(() => { this.driving = undefined; });
    return this.driving;
  }

  private async pass(): Promise<void> {
    for (const hostId of Object.values(LOCAL_HOSTS)) {
      for (const signal of this.turns.snapshot("local", hostId).signals) {
        if (signal.handoff || this.stopped) continue;
        if (hostId === LOCAL_HOSTS.cmux) await this.cmux(signal);
        else if (signal.state === "pending") {
          this.note(signal, PULL_REASON);
          if (hostId === LOCAL_HOSTS.wave && !this.notified.has(signal.signalId)) {
            this.notified.add(signal.signalId);
            await this.options.notify("Tether", `Go: ${this.options.name(signal.agentId)}`).catch(() => {});
          }
        }
      }
    }
  }

  private note(signal: HostSignal, reason: string): void {
    if (signal.reason !== reason) this.turns.note("local", signal.hostId, this.token(signal.hostId as LocalHostId), signal.signalId, reason);
  }

  private async cmux(signal: HostSignal): Promise<void> {
    const session = await cmuxSession(this.options.hookDir, recipient(signal));
    const token = () => this.token(LOCAL_HOSTS.cmux);
    if (signal.state === "accepted") {
      if (!pushed(signal)) return; // turn wait completes it on rearm.
      // Completed once cmux records the agent idle again after the press was typed.
      if (session?.idle && session.updatedAt * 1000 > Date.parse(signal.acceptedAt ?? signal.requestedAt)) this.turns.update("local", signal.hostId, token(), signal.signalId, "completed");
      else if (!session) this.turns.update("local", signal.hostId, token(), signal.signalId, "uncertain", { reason: "The cmux session ended or moved; completion is unknown. No resend attempted." });
      return;
    }
    if (signal.state !== "pending") return;
    if (!session) return this.note(signal, `No cmux surface runs this agent; ${PULL_REASON.toLowerCase()}`);
    if (!session.idle) return this.note(signal, "Held until the cmux agent is idle");
    // cmux reads \n and \r as Enter; never type a line it would split.
    const line = signal.text.replace(/\s*\n\s*/g, " ");
    if (/[\\\r]/.test(line)) return this.note(signal, `This press can't be typed into cmux; ${PULL_REASON.toLowerCase()}`);
    if (!await this.options.sendReady()) return this.note(signal, `The cmux bridge is unavailable; ${PULL_REASON.toLowerCase()}`);
    const current = this.turns.signal(signal.signalId);
    if (current?.state !== "pending") return;
    try { this.turns.update("local", signal.hostId, token(), signal.signalId, "claim", { position: { surfaceId: session.surfaceId } }); }
    catch { return; }
    try { await this.options.send({ workspaceId: session.workspaceId, surfaceId: session.surfaceId }, line); }
    catch (cause) {
      this.turns.update("local", signal.hostId, token(), signal.signalId, "uncertain", { reason: `cmux delivery failed; it may have been typed. No resend attempted. ${cause instanceof Error ? cause.message : String(cause)}` });
      return;
    }
    this.turns.update("local", signal.hostId, token(), signal.signalId, "accepted");
  }

  /**
   * `turn wait` for a role this daemon delivers. Rearming with the returned cursor completes that
   * turn; any other wait returns an accepted, unconfirmed turn again to the same recipient only.
   */
  async pull(input: { documentId: string; roleId: string; recipientId: string; after?: string; timeoutMs: number; abort?: AbortSignal }): Promise<Wait> {
    const deadline = Date.now() + input.timeoutMs;
    const subscription = () => this.turns.subscriptions().find(s => s.documentId === input.documentId && s.agentId === input.roleId && recipient(s) === input.recipientId && isLocalHost(s.hostId));
    const first = subscription();
    if (!first) throw Object.assign(new Error("This session no longer receives this role's turns."), { code: "agent_role_changed", status: 409 });
    const hostId = first.hostId as LocalHostId;
    // A recipient that waits is not working on any other pull turn.
    for (const s of this.turns.subscriptions()) {
      if (s.documentId === input.documentId || recipient(s) !== input.recipientId || !isLocalHost(s.hostId) || !s.signalId) continue;
      if (this.turns.signal(s.signalId)?.state === "accepted") this.turns.update("local", s.hostId, this.token(s.hostId), s.signalId, "completed");
    }
    while (true) {
      const s = subscription();
      if (!s) throw Object.assign(new Error("This session no longer receives this role's turns."), { code: "agent_role_changed", status: 409 });
      const signal = s.signalId ? this.turns.signal(s.signalId) : undefined;
      if (signal?.state === "accepted") {
        // A waiting agent is idle: a typed press is done; a pulled one is done once rearmed with its cursor.
        if (!pushed(signal) && input.after !== cursorOf(signal)) return this.result(signal);
        this.turns.update("local", hostId, this.token(hostId), signal.signalId, "completed");
      } else if (signal?.state === "pending") {
        try {
          this.turns.update("local", hostId, this.token(hostId), signal.signalId, "claim");
          return this.result(this.turns.update("local", hostId, this.token(hostId), signal.signalId, "accepted"));
        } catch { /* Claimed elsewhere; wait for its outcome. */ }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 || input.abort?.aborted || this.stopped) return { turn: null, cursor: input.after ?? "pull:" };
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); off(); input.abort?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, remaining), off = this.turns.subscribe(done);
        input.abort?.addEventListener("abort", done, { once: true });
      });
    }
  }
  private result(signal: HostSignal): Wait {
    return { turn: { signalId: signal.signalId, cursor: cursorOf(signal), sequence: 0, requestedAt: signal.requestedAt, path: signal.path, agentId: signal.agentId } };
  }
}
