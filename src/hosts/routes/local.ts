import type { PushRoute } from "./push";
import { CmuxClaudeRoute } from "./cmux-claude";
import { CodexQueueRoute } from "./codex-queue";
import { CmuxTypeRoute } from "./cmux-type";
import { PullRoute } from "./pull";
import { receiptOf, type Readiness, type Receipt, type TurnRoute } from "../turn-route";
import { watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostSignal, HostTurns } from "../../server/host-turns";

/**
 * Hosts whose Go presses the daemon delivers itself. Paseo sessions keep the plugin's push;
 * these IDs never reach the Paseo adapter, whose snapshots are scoped to its own daemon ID.
 */
export const LOCAL_HOSTS = { cmux: "tether:cmux", terminal: "tether:terminal" } as const;
// Preserve existing registrations as ordinary pull-only terminal sessions.
const LOCAL_HOST_IDS = [...Object.values(LOCAL_HOSTS), "tether:wave"] as const;
export type LocalHostId = typeof LOCAL_HOST_IDS[number];
export type Delivery = "paseo" | "cmux" | "pull";
export const isLocalHost = (hostId: unknown): hostId is LocalHostId => LOCAL_HOST_IDS.includes(hostId as LocalHostId);
export const deliveryOf = (hostId: string): Delivery => hostId === LOCAL_HOSTS.cmux ? "cmux" : isLocalHost(hostId) ? "pull" : "paseo";
/** Agent sessions that can receive a handoff: a signed identity from a known agent runtime. */
export const isSessionIdentity = (id: unknown): id is string => typeof id === "string" && /^(?:paseo|claude|codex):[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(id);

/** The host a non-Paseo agent session runs in, read from that session's own environment. */
export function sessionHost(env: Record<string, string | undefined>): LocalHostId {
  if (env.CMUX_SURFACE_ID?.trim() && env.CMUX_WORKSPACE_ID?.trim()) return LOCAL_HOSTS.cmux;
  return LOCAL_HOSTS.terminal;
}

export type CmuxSession = { workspaceId: string; surfaceId: string; idle: boolean; updatedAt: number; pid?: number; startedAt?: number };
type HookSession = { sessionId?: unknown; surfaceId?: unknown; workspaceId?: unknown; agentLifecycle?: unknown; updatedAt?: unknown; pid?: unknown; pidStartSeconds?: unknown };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Resolve an agent session to the cmux surface running it, from the state cmux's agent hooks
 * record (`cmux hooks setup`). A surface that now runs a newer session is not this agent's.
 */
export async function cmuxSession(hookDir: string, recipientId: string, alive = processAlive): Promise<CmuxSession | undefined> {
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
  if (active !== undefined) {
    if (active !== id) return undefined;
  } else {
    for (const other of sessions.filter(s => s !== session && typeof s?.surfaceId === "string" && s.surfaceId.toLowerCase() === surface && Number(s.updatedAt ?? 0) > updatedAt)) {
      // cmux can refresh an ended session's hook after its replacement's. Only a proven-dead
      // process may be ignored; live or unverified newer sessions still fence this recipient.
      if (!Number.isSafeInteger(other.pid) || (other.pid as number) <= 1 || typeof other.pidStartSeconds !== "number" ||
        await alive(other.pid as number, other.pidStartSeconds).catch(() => true)) return undefined;
    }
  }
  return { workspaceId: session.workspaceId, surfaceId: session.surfaceId, idle: session.agentLifecycle === "idle", updatedAt,
    ...(Number.isSafeInteger(session.pid) && (session.pid as number) > 1 ? { pid: session.pid as number } : {}),
    ...(typeof session.pidStartSeconds === "number" ? { startedAt: session.pidStartSeconds } : {}) };
}

/** The agent process the hook recorded is still running: same PID, same start time (no PID reuse). */
export async function processAlive(pid: number, startedAt: number): Promise<boolean> {
  try { process.kill(pid, 0); } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EPERM") return false; }
  const child = Bun.spawn(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", PATH: "/bin:/usr/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  const started = Date.parse(out.trim());
  return code === 0 && Number.isFinite(started) && Math.abs(started / 1000 - startedAt) < 2;
}

/**
 * The only line Tether sends to a cmux agent: built from IDs, never paths or names, and inert
 * anywhere (no quoting, expansion, redirection, globbing or control characters).
 */
export const cmuxTurnLine = (documentId: string, signalId: string) => `tether-turn: take your next turn on document id:${documentId} signal ${signalId}`;
export const SAFE_TYPED_LINE = /^[A-Za-z0-9][A-Za-z0-9 :.-]{0,399}$/;

/** What a bridge may do with a redeemed ticket; the bridge never chooses text or target. */
export type DeliveryTicket =
  | { kind: "cmux-send"; workspaceId: string; surfaceId: string; agent: "claude" | "codex"; text: string; via: "message" | "type" };
/** A bridge reports whether delivery could have started; only then is the outcome uncertain. */
export class DeliveryError extends Error {
  constructor(message: string, readonly typingStarted: boolean) { super(message); }
}

export type LocalTurnOptions = {
  hookDir: string;
  /** Asks the cmux bridge to redeem a send ticket. Throws DeliveryError on refusal or failure. */
  send(ticket: string): Promise<void>;
  /** Whether the cmux bridge can send now; a press waits for pull otherwise. */
  sendReady(): Promise<boolean>;
  /** cmux bridge reports only a known input blocker, never draft contents. */
  inputBlocker?(target: { workspaceId: string; surfaceId: string }): Promise<"draft" | "dialog" | undefined>;
  /** Queues a Go line on a Codex thread (`codex queue`). Throws DeliveryError on refusal or failure. */
  codexQueue?(threadId: string, text: string): Promise<void>;
  /** Whether the Codex process is a client of Codex's shared daemon, so a queued line reaches its loaded thread. */
  codexReady?(pid: number): Promise<boolean>;
  /** Whether the hook-recorded agent process still runs. */
  alive?(pid: number, startedAt: number): Promise<boolean>;
  pollMs?: number;
  /** Cheap runtime capability generation; changes invalidate readiness observations. */
  capabilityKey?(): Promise<string>;
  /** Cheap liveness only; actual delivery always validates the recorded start time. */
  probe?(pid: number): boolean | Promise<boolean>;
};
const TICKET_MS = 15_000, RETRY_MS = 10_000;
type Wait = { turn: { signalId: string; cursor: string; sequence: number; requestedAt: string; path: string; agentId: string } } | { turn: null; cursor: string };

const PULL_REASON = "Waiting for the agent's turn wait";
const cursorOf = (signal: HostSignal) => `pull:${signal.signalId}`;
const recipient = (s: { agentId: string; recipientId?: string }) => s.recipientId ?? s.agentId;
/** A press sent to a cmux surface records it; a press claimed by turn wait does not. */
const pushed = (signal: HostSignal) => typeof (signal.position as { surfaceId?: unknown } | undefined)?.surfaceId === "string";

/**
 * Delivers Go presses for agents outside Paseo, only while cmux reports the agent idle; otherwise
 * held. Claude Code in cmux: a cmux agent message, which wakes it through its hooks. Codex in cmux:
 * `codex queue` when it is a client of Codex's shared daemon; otherwise the line is typed, only at
 * an empty idle prompt as cmux reads it. Everything else, and any cmux press that can't be pushed,
 * waits for the agent's `turn wait`. Never falls back to Paseo.
 */
export class LocalTurnDelivery {
  private readonly instance = `local:${crypto.randomUUID()}`;
  private timer?: ReturnType<typeof setInterval>;
  private off?: () => void;
  private driving?: Promise<void>;
  private again = false;
  private readonly tickets = new Map<string, { value: DeliveryTicket; expiresAt: number; redeemed: boolean }>();
  private readonly retryAt = new Map<string, number>();
  private readonly observedInput = new Map<string, { at: number; blocker?: "draft" | "dialog" }>();
  private stopped = false;
  private hookWatcher?: FSWatcher;
  private capability?: string;
  private hookGeneration = 0;
  private readonly observations = new Map<string, { session?: CmuxSession; valid: boolean; queue: boolean }>();
  private observeHooks(): void {
    if (this.hookWatcher || this.stopped) return;
    try {
      this.hookWatcher = watch(this.options.hookDir, (_event, name) => {
        if (name && !/^(claude|codex)-hook-sessions\.json$/.test(String(name))) return;
        this.hookGeneration++;
        this.observations.clear();
        void this.drive();
      });
      this.hookWatcher.on("error", () => { this.hookWatcher?.close(); this.hookWatcher = undefined; this.observations.clear(); });
    } catch { /* Hooks may be installed after this service starts. */ }
  }
  private async observation(id: string): Promise<{ session?: CmuxSession; valid: boolean; queue: boolean }> {
    this.observeHooks();
    let value = this.observations.get(id);
    if (!value) {
      // Share identity/capability observations across document subscriptions.
      const generation = this.hookGeneration;
      const session = await cmuxSession(this.options.hookDir, id, this.options.alive);
      const valid = !!session && session.pid !== undefined && session.startedAt !== undefined && await (this.options.alive ?? processAlive)(session.pid, session.startedAt);
      const queue = valid && id.startsWith("codex:") && !!this.options.codexQueue && !!await this.options.codexReady?.(session!.pid!);
      value = { session, valid, queue };
      if (generation === this.hookGeneration) this.observations.set(id, value);
      else return this.observation(id);
    }
    return value;
  }
  private readonly waiting = new Map<string, number>();
  readonly routes: TurnRoute[];
  constructor(private readonly turns: HostTurns, private readonly options: LocalTurnOptions) {
    this.routes = [new CmuxClaudeRoute(this), new CodexQueueRoute(this), new CmuxTypeRoute(this), new PullRoute(this)];
  }
  async probe(recipientId: string, typed: boolean): Promise<Readiness> {
    const reason = await this.unavailable(LOCAL_HOSTS.cmux, recipientId, "");
    if (reason) return { state: "unknown", reason };
    const { session } = await this.observation(recipientId);
    if (!session) return { state: "unknown" };
    const blocker = await this.inputBlocker(session);
    const input = blocker === "dialog" || typed && blocker === "draft" ? blocker : undefined;
    return { state: input ? "blocked" : session.idle ? "idle" : "alive", ...(input ? { reason: input } : {}) };
  }
  pullReadiness(recipientId: string): Readiness {
    return { state: [...this.waiting.keys()].some(key => JSON.parse(key)[1] === recipientId) ? "idle" : "unknown" };
  }
  async deliverPull(signal: HostSignal): Promise<Receipt> {
    const current = this.turns.signal(signal.signalId) ?? signal;
    if (current.state === "pending") this.note(current, PULL_REASON);
    return receiptOf(this.turns.signal(signal.signalId) ?? current);
  }
  async deliverPush(signal: HostSignal): Promise<Receipt> {
    // Always reread durable state: a stale caller cannot resend an already claimed press.
    const current = this.turns.signal(signal.signalId) ?? signal;
    await this.cmux(current);
    return receiptOf(this.turns.signal(signal.signalId) ?? current);
  }
  async route(recipientId: string, hostId: string): Promise<TurnRoute> {
    const candidates = this.routes.filter(route => route.supports(recipientId, hostId));
    if (hostId === LOCAL_HOSTS.cmux && recipientId.startsWith("codex:")) {
      const observed = await this.observation(recipientId);
      return candidates.find(route => route.id === (observed.queue ? "codex-queue" : "cmux-type"))!;
    }
    return candidates[0] ?? this.routes[this.routes.length - 1]!;
  }

  start(): void {
    this.renew();
    this.off = this.turns.subscribe(() => void this.drive());
    this.timer = setInterval(() => { this.renew(); void this.drive(); }, this.options.pollMs ?? 1000);
    void this.drive();
  }
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer); this.off?.();
    this.hookWatcher?.close(); this.observations.clear();
    for (const hostId of LOCAL_HOST_IDS) { const lease = this.turns.lease("local", hostId, this.instance); this.turns.release("local", hostId, lease.token); }
  }
  private renew(): void {
    for (const hostId of LOCAL_HOST_IDS) this.turns.lease("local", hostId, this.instance);
    for (const [id, ticket] of this.tickets) if (ticket.expiresAt <= Date.now()) this.tickets.delete(id);
  }
  private issue(value: DeliveryTicket): string {
    const id = crypto.randomUUID();
    this.tickets.set(id, { value, expiresAt: Date.now() + TICKET_MS, redeemed: false });
    return id;
  }
  redeemRequest(ticket: unknown, kind: unknown): DeliveryTicket {
    if (kind !== "cmux-send") throw Object.assign(new Error("Unknown delivery kind."), { code: "invalid_request", status: 400 });
    return this.redeem(ticket, kind);
  }
  /** Single use and short-lived. A bridge acts only on what the daemon put in the ticket. */
  redeem(id: unknown, kind: DeliveryTicket["kind"]): DeliveryTicket {
    const ticket = typeof id === "string" ? this.tickets.get(id) : undefined;
    if (!ticket || ticket.redeemed || ticket.expiresAt <= Date.now() || ticket.value.kind !== kind) throw Object.assign(new Error("The delivery ticket is invalid or used."), { code: "ticket_invalid", status: 403 });
    ticket.redeemed = true;
    return ticket.value;
  }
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

  /** A local adapter lease alone does not mean a recipient can hear Go. */
  private async unavailable(hostId: LocalHostId, recipientId: string, documentId: string): Promise<string | undefined> {
    if (this.waiting.has(JSON.stringify([documentId, recipientId]))) return undefined;
    if (hostId !== LOCAL_HOSTS.cmux) return "The agent is not listening; run turn wait";
    const observed = await this.observation(recipientId);
    const session = observed.session;
    if (!session) return "No cmux surface runs this agent; run cmux hooks setup or turn wait";
    const probe = this.options.probe ?? (this.options.alive ? (pid: number) => this.options.alive!(pid, session.startedAt!) : (pid: number) => { try { process.kill(pid, 0); return true; } catch (cause) { return (cause as NodeJS.ErrnoException).code === "EPERM"; } });
    if (!observed.valid || session.pid === undefined || !await probe(session.pid)) {
      observed.valid = false; observed.queue = false;
      return "The agent's cmux process is not running; run turn wait";
    }
    if (observed.queue) return undefined;
    if (!await this.options.sendReady()) return "The cmux bridge is unavailable; run turn wait";
    return undefined;
  }

  private async pass(): Promise<void> {
    const relevant = this.turns.snapshot("local", LOCAL_HOSTS.cmux).subscriptions;
    if (relevant.length && this.options.capabilityKey) {
      const key = await this.options.capabilityKey();
      if (key !== this.capability) { this.capability = key; this.observations.clear(); }
    }
    const ids = new Set(relevant.map(recipient));
    for (const id of this.observations.keys()) if (!ids.has(id)) this.observations.delete(id);
    if (!relevant.length) { this.hookWatcher?.close(); this.hookWatcher = undefined; }
    for (const hostId of LOCAL_HOST_IDS) {
      for (const s of this.turns.snapshot("local", hostId).subscriptions) {
        const reason = await this.unavailable(hostId, recipient(s), s.documentId).catch(() => "Agent delivery could not be checked");
        if (this.stopped) return;
        this.turns.availability("local", hostId, this.token(hostId), recipient(s), reason, s.documentId);
      }
      for (const signal of this.turns.snapshot("local", hostId).signals) {
        if (signal.handoff || this.stopped) continue;
        await (await this.route(recipient(signal), hostId)).deliver(signal);
      }
    }
  }

  private note(signal: HostSignal, reason: string, wait?: HostSignal["wait"]): void {
    this.turns.note("local", signal.hostId, this.token(signal.hostId as LocalHostId), signal.signalId, reason, wait);
  }

  private async inputBlocker(session: CmuxSession): Promise<"draft" | "dialog" | undefined> {
    if (!this.options.inputBlocker) return undefined;
    const previous = this.observedInput.get(session.surfaceId);
    if (previous && Date.now() - previous.at < 2000) return previous.blocker;
    const blocker = await this.options.inputBlocker({ workspaceId: session.workspaceId, surfaceId: session.surfaceId }).catch(() => undefined);
    this.observedInput.set(session.surfaceId, { at: Date.now(), blocker });
    return blocker;
  }

  private async cmux(signal: HostSignal): Promise<void> {
    if (signal.state === "pending") this.observations.delete(recipient(signal));
    const session = signal.state === "accepted" ? (await this.observation(recipient(signal))).session : await cmuxSession(this.options.hookDir, recipient(signal), this.options.alive);
    const token = () => this.token(LOCAL_HOSTS.cmux);
    if (signal.state === "accepted") {
      if (!pushed(signal)) return; // turn wait completes it on rearm.
      // Completed once cmux records the agent idle again after the press was sent.
      if (session?.idle && session.updatedAt * 1000 > Date.parse(signal.acceptedAt ?? signal.requestedAt)) this.turns.update("local", signal.hostId, token(), signal.signalId, "completed");
      else if (!session) this.turns.update("local", signal.hostId, token(), signal.signalId, "uncertain", { reason: "The cmux session ended or moved; completion is unknown. No resend attempted." });
      return;
    }
    if (signal.state !== "pending") return;
    const pull = PULL_REASON.toLowerCase();
    if (!session) return this.note(signal, `No cmux surface runs this agent; ${pull}`);
    if (session.pid === undefined || session.startedAt === undefined || !await (this.options.alive ?? processAlive)(session.pid, session.startedAt)) return this.note(signal, `The agent's cmux process is not running; ${pull}`);
    const codex = recipient(signal).startsWith("codex:");
    const queue = codex && !!this.options.codexQueue && await (this.options.codexReady?.(session.pid) ?? Promise.resolve(false));
    const blocker = await this.inputBlocker(session);
    const input = blocker === "dialog" || (codex && !queue && blocker === "draft") ? blocker : undefined;
    const wait = { ...(!session.idle && blocker !== "dialog" ? { agentWorking: true } : {}), ...(input ? { input } : {}) };
    if (!session.idle || input) return this.note(signal, !session.idle ? "Held until the cmux agent is idle" : "Held until the agent input is clear", wait);
    if ((this.retryAt.get(signal.signalId) ?? 0) > Date.now()) return this.note(signal, signal.reason ?? "Waiting for the agent to be ready");
    if (!queue && !await this.options.sendReady()) return this.note(signal, `The cmux bridge is unavailable; ${pull}`);
    const verified = await cmuxSession(this.options.hookDir, recipient(signal), this.options.alive);
    if (!verified || !verified.idle || verified.pid !== session.pid || verified.startedAt !== session.startedAt || verified.surfaceId !== session.surfaceId || verified.workspaceId !== session.workspaceId || verified.updatedAt !== session.updatedAt ||
      !await (this.options.alive ?? processAlive)(verified.pid!, verified.startedAt!)) return this.note(signal, "The cmux agent changed before delivery; waiting for its current session");
    const current = this.turns.signal(signal.signalId);
    if (current?.state !== "pending") return;
    try { this.turns.update("local", signal.hostId, token(), signal.signalId, "claim", { position: { surfaceId: session.surfaceId } }); }
    catch { return; }
    const routeId = queue ? "codex-queue" : codex ? "cmux-type" : "cmux-claude";
    // Capability may change after selection. The fresh proof above selects the actual transport.
    const route = this.routes.find(route => route.id === routeId) as PushRoute;
    const attempt = route.attempt({ session, signal, options: this.options, issue: value => this.issue(value) });
    const id = attempt.ticket;
    try { await attempt.send(); }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // Nothing reached the agent if the bridge never redeemed the ticket or cmux refused the message.
      const typed = (id ? this.tickets.get(id)?.redeemed === true : true) && !(cause instanceof DeliveryError && !cause.typingStarted);
      if (id) this.tickets.delete(id);
      if (!typed) {
        this.retryAt.set(signal.signalId, Date.now() + RETRY_MS);
        this.turns.update("local", signal.hostId, token(), signal.signalId, "requeue", { reason: `Not sent through ${attempt.description} (${message.slice(0, 200)}); ${pull}` });
      } else this.turns.update("local", signal.hostId, token(), signal.signalId, "uncertain", { reason: `Delivery through ${attempt.description} may have started, then failed; no resend attempted. ${message.slice(0, 200)}` });
      return;
    }
    if (id) this.tickets.delete(id);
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
    const waitKey = JSON.stringify([input.documentId, input.recipientId]);
    this.waiting.set(waitKey, (this.waiting.get(waitKey) ?? 0) + 1);
    void this.drive();
    try {
      while (true) {
        const s = subscription();
        if (!s) throw Object.assign(new Error("This session no longer receives this role's turns."), { code: "agent_role_changed", status: 409 });
        const signal = s.signalId ? this.turns.signal(s.signalId) : undefined;
        if (signal?.state === "accepted") {
          // A waiting agent is idle: a sent press is done; a pulled one is done once rearmed with its cursor.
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
    } finally {
      const count = (this.waiting.get(waitKey) ?? 1) - 1;
      if (count) this.waiting.set(waitKey, count); else this.waiting.delete(waitKey);
      void this.drive();
    }
  }
  private result(signal: HostSignal): Wait {
    return { turn: { signalId: signal.signalId, cursor: cursorOf(signal), sequence: 0, requestedAt: signal.requestedAt, path: signal.path, agentId: signal.agentId } };
  }
}
