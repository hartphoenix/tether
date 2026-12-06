import type { PushRoute } from "./push";
import { CmuxClaudeRoute } from "./cmux-claude";
import { CodexQueueRoute } from "./codex-queue";
import { CmuxTypeRoute } from "./cmux-type";
import { PullRoute } from "./pull";
import { receiptOf, type Receipt, type TurnRoute } from "../turn-route";
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { carriedReview, type HostSignal, type HostTurns } from "../../server/host-turns";

import { LOCAL_HOSTS, LOCAL_HOST_IDS, isLocalHost, type LocalHostId } from "./local-target";
export { LOCAL_HOSTS, isLocalHost, deliveryOf, cmuxTurnLine, refusedText, type LocalHostId, type Delivery } from "./local-target";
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

/** The one line a terminal may be given: a newline would submit and control characters would act. */
export const SAFE_TYPED_LINE = /^[A-Za-z0-9][A-Za-z0-9 :.-]{0,399}$/;

/** What a bridge may do with a redeemed ticket; the bridge never chooses text or target. */
export type DeliveryTicket =
  | { kind: "cmux-send"; workspaceId: string; surfaceId: string; agent: "claude" | "codex"; text: string; via: "message" | "type"; afterDraft?: true };
/**
 * A bridge reports whether delivery could have started; only then may it have arrived. `refused`:
 * the host can't take this text at all (too large, or a NUL), so sending it again can't succeed.
 */
export class DeliveryError extends Error {
  constructor(message: string, readonly typingStarted: boolean, readonly refused = false) { super(message); }
}

export type LocalTurnOptions = {
  hookDir: string;
  /** The cmux bridge's record, rewritten whenever the bridge starts, follows a new service or regains cmux: a held Go's news that it can send. */
  bridgeRecord?: string;
  /** Asks the cmux bridge to redeem a send ticket. Throws DeliveryError on refusal or failure. */
  send(ticket: string): Promise<void>;
  /** Whether the cmux bridge can send now; a press waits for pull otherwise. */
  sendReady(): Promise<boolean>;
  /** cmux bridge reports only a known input blocker, never draft contents. */
  inputBlocker?(target: { workspaceId: string; surfaceId: string }): Promise<"draft" | "dialog" | undefined>;
  /** Brings an agent's cmux surface to the front, through the bridge's cmux adapter (`focusSurface`). */
  focus?(target: { workspaceId: string; surfaceId: string }): Promise<void>;
  /** Queues a Go line on a Codex thread (`codex queue`). Throws DeliveryError on refusal or failure. */
  codexQueue?(threadId: string, text: string): Promise<void>;
  /** Whether the Codex process is a client of Codex's shared daemon, so a queued line reaches its loaded thread. */
  codexReady?(pid: number): Promise<boolean>;
  /** Whether the hook-recorded agent process still runs. */
  alive?(pid: number, startedAt: number): Promise<boolean>;
  /** Cheap runtime capability generation; changes invalidate readiness observations. */
  capabilityKey?(): Promise<string>;
  /** Cheap liveness only; actual delivery always validates the recorded start time. */
  probe?(pid: number): boolean | Promise<boolean>;
};
const TICKET_MS = 15_000, RETRY_MS = 10_000;
type Wait = { turn: { signalId: string; cursor: string; sequence: number; requestedAt: string; path: string; agentId: string }; review?: unknown } | { turn: null; cursor: string };

const PULL_REASON = "Waiting for the agent's tether wait";
const SESSION_ENDED = "The agent's cmux session ended.";
const cursorOf = (signal: HostSignal) => `pull:${signal.signalId}`;
const recipient = (s: { agentId: string; recipientId?: string }) => s.recipientId ?? s.agentId;
/** A press sent to a cmux surface records it; a press claimed by tether wait does not. */
const pushed = (signal: HostSignal) => typeof (signal.position as { surfaceId?: unknown } | undefined)?.surfaceId === "string";

/**
 * Delivers Go presses for agents outside Paseo, only while cmux reports the agent idle; otherwise
 * held. Claude Code in cmux: a cmux agent message, which wakes it through its hooks. Codex in cmux:
 * `codex queue` when it is a client of Codex's shared daemon; otherwise the line is typed, only at
 * an empty idle prompt as cmux reads it. Everything else, and any cmux press that can't be pushed,
 * waits for the agent's `tether wait`. Never falls back to Paseo.
 */
export class LocalTurnDelivery {
  private readonly instance = `local:${crypto.randomUUID()}`;
  private timer?: ReturnType<typeof setTimeout>;
  private off?: () => void;
  private driving?: Promise<void>;
  private again = false;
  /** Each host's snapshot as of the last pass, reread only after the turns changed. */
  private snapshots?: Map<LocalHostId, ReturnType<HostTurns["snapshot"]>>;
  /** When the last pass began: a send retry due by then was looked at, and needs no timer. */
  private passStartedAt = 0;
  /** Whether each cmux agent was last reported running, so an unchanged report isn't made again. */
  private readonly reported = new Map<string, boolean>();
  private readonly tickets = new Map<string, { value: DeliveryTicket; expiresAt: number; redeemed: boolean }>();
  private readonly retryAt = new Map<string, number>();
  private readonly observedInput = new Map<string, { at: number; blocker?: "draft" | "dialog" }>();
  private stopped = false;
  private hookWatcher?: FSWatcher;
  private capability?: string;
  private hookGeneration = 0;
  /** The hook files as last seen, so an event for a write already read changes nothing. */
  private hookStamp?: string;
  private readonly observations = new Map<string, { session?: CmuxSession; valid: boolean; queue: boolean }>();
  /** Each hook file's inode, size and modification time: what a write or an atomic replace changes. */
  private async stampHooks(): Promise<string> {
    return (await Promise.all(["claude", "codex"].map(agent => stat(join(this.options.hookDir, `${agent}-hook-sessions.json`))
      .then(file => `${file.ino}:${file.size}:${file.mtimeMs}`, () => "-")))).join(" ");
  }
  /** Settles once the armed watcher's stamp is taken; every observation waits for it before reading. */
  private hooksArmed: Promise<void> = Promise.resolve();
  private observeHooks(): Promise<void> {
    if (this.hookWatcher || this.stopped) return this.hooksArmed;
    try {
      this.hookWatcher = watch(this.options.hookDir, (_event, name) => {
        if (name && !/^(claude|codex)-hook-sessions\.json$/.test(String(name))) return;
        void this.hooksChanged();
      });
      // A failed watcher is re-armed by the next pass, which runs now.
      this.hookWatcher.on("error", () => { this.hookWatcher?.close(); this.hookWatcher = undefined; this.observations.clear(); void this.drive(); });
    } catch { return this.hooksArmed; /* Hooks may be installed after this service starts. */ }
    // A newly armed watcher also reports writes made just before it: stamp what is about to be read.
    return this.hooksArmed = this.stampHooks().then(stamp => { this.hookStamp = stamp; });
  }
  private bridgeWatcher?: FSWatcher;
  /** While a cmux Go is held, the bridge record's rewrite is the news that the bridge can send again. */
  private observeBridge(): void {
    const record = this.options.bridgeRecord;
    if (!record || this.bridgeWatcher || this.stopped) return;
    try {
      this.bridgeWatcher = watch(dirname(record), (_event, name) => { if (!name || String(name) === basename(record)) void this.drive(); });
      this.bridgeWatcher.on("error", () => { this.bridgeWatcher?.close(); this.bridgeWatcher = undefined; });
    } catch { /* The folder appears with the first bridge; a reader subscribe or hook event still drives a pass. */ }
  }
  private async hooksChanged(): Promise<void> {
    const stamp = await this.stampHooks();
    if (stamp === this.hookStamp) return;
    this.hookStamp = stamp;
    this.hookGeneration++;
    this.observations.clear();
    // A hook write is the only news of the agent's input too: look at it afresh.
    this.observedInput.clear();
    void this.drive();
  }
  private async observation(id: string): Promise<{ session?: CmuxSession; valid: boolean; queue: boolean }> {
    await this.observeHooks();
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
  /** The agent's own tether wait claims a pulled Go; until then the registration says nobody is listening. */
  async deliverPull(signal: HostSignal): Promise<Receipt> {
    return receiptOf(this.turns.signal(signal.signalId) ?? signal);
  }
  async deliverPush(signal: HostSignal): Promise<Receipt> {
    // Always reread durable state: a stale caller cannot resend an already claimed press.
    const current = this.turns.signal(signal.signalId) ?? signal;
    await this.cmux(current);
    return receiptOf(this.turns.signal(signal.signalId) ?? current);
  }
  route(recipientId: string, hostId: string, queue = false): TurnRoute {
    return this.routes.find(route => route.supports(recipientId, hostId, queue)) ?? this.routes[this.routes.length - 1]!;
  }

  /**
   * Passes run when the turns change, when cmux's hooks record something, and when a reader subscribes. No timer
   * looks for change: the one timer fires once, when a failed send may be retried. The connection to the local
   * hosts lasts until the service stops.
   */
  start(): void {
    for (const hostId of LOCAL_HOST_IDS) this.turns.lease("local", hostId, this.instance);
    this.off = this.turns.subscribe(() => { this.snapshots = undefined; void this.drive(); });
    void this.drive();
  }
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer); this.off?.();
    this.hookWatcher?.close(); this.bridgeWatcher?.close(); this.observations.clear();
    for (const hostId of LOCAL_HOST_IDS) this.turns.release("local", hostId, this.token(hostId));
  }
  /**
   * A reader subscribed: look at each cmux agent afresh, since one may have exited, or its input cleared,
   * while nobody looked.
   */
  recheck(): Promise<void> {
    this.observations.clear(); this.observedInput.clear();
    return this.drive();
  }
  private issue(value: DeliveryTicket): string {
    for (const [id, ticket] of this.tickets) if (ticket.expiresAt <= Date.now()) this.tickets.delete(id);
    const id = crypto.randomUUID();
    this.tickets.set(id, { value, expiresAt: Date.now() + TICKET_MS, redeemed: false });
    return id;
  }
  /** Whether «Go to agent chat» can show this agent: it runs in a cmux surface Tether knows. */
  async canFocus(recipientId: string): Promise<boolean> {
    return !!this.options.focus && !!await cmuxSession(this.options.hookDir, recipientId, this.options.alive);
  }
  async focus(recipientId: string): Promise<void> {
    const session = this.options.focus && await cmuxSession(this.options.hookDir, recipientId, this.options.alive);
    if (!session) throw Object.assign(new Error("No cmux surface runs this agent."), { code: "agent_chat_unavailable", status: 409 });
    await this.options.focus!({ workspaceId: session.workspaceId, surfaceId: session.surfaceId });
  }
  redeemRequest(ticket: unknown, kind: unknown): DeliveryTicket {
    if (kind !== "cmux-send") throw Object.assign(new Error("Unknown delivery kind."), { code: "invalid_request", status: 400 });
    return this.redeem(ticket, kind);
  }
  /** Single use and short-lived. A bridge acts only on what the daemon put in the ticket. */
  redeem(id: unknown, kind: DeliveryTicket["kind"]): DeliveryTicket {
    const ticket = typeof id === "string" ? this.tickets.get(id) : undefined;
    if (ticket && ticket.expiresAt <= Date.now()) this.tickets.delete(id as string);
    if (!ticket || ticket.redeemed || ticket.expiresAt <= Date.now() || ticket.value.kind !== kind) throw Object.assign(new Error("The delivery ticket is invalid or used."), { code: "ticket_invalid", status: 403 });
    ticket.redeemed = true;
    return ticket.value;
  }
  private token(hostId: LocalHostId): string { return this.turns.lease("local", hostId, this.instance).token; }

  /** One pass at a time; a change during a pass schedules another. */
  drive(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.driving) { this.again = true; return this.driving; }
    clearTimeout(this.timer);
    this.driving = (async () => {
      do { this.again = false; this.passStartedAt = Date.now(); await this.pass().catch(() => {}); } while (this.again && !this.stopped);
    })().finally(() => {
      this.driving = undefined;
      this.scheduleRetry();
    });
    return this.driving;
  }

  /** A failed send may be retried at its retry time, which no event announces: one pass then, at the earliest. */
  private scheduleRetry(): void {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.stopped) return;
    let next = Infinity;
    for (const [id, at] of this.retryAt) {
      if (at <= this.passStartedAt || this.turns.signal(id)?.state !== "pending") this.retryAt.delete(id);
      else next = Math.min(next, at);
    }
    if (next < Infinity) this.timer = setTimeout(() => void this.drive(), Math.max(0, next - Date.now()));
  }

  private snapshot(hostId: LocalHostId): ReturnType<HostTurns["snapshot"]> {
    this.snapshots ??= new Map();
    let value = this.snapshots.get(hostId);
    if (!value) this.snapshots.set(hostId, value = this.turns.snapshot("local", hostId));
    return value;
  }

  /** A connected local host alone does not mean a recipient can hear Go. */
  private async unavailable(hostId: LocalHostId, recipientId: string, documentId: string): Promise<string | undefined> {
    if (this.waiting.has(JSON.stringify([documentId, recipientId]))) return undefined;
    if (hostId !== LOCAL_HOSTS.cmux) return "The agent is not listening; run tether wait";
    const observed = await this.observation(recipientId);
    const session = observed.session;
    if (!session) return "No cmux surface runs this agent; run cmux hooks setup or tether wait";
    const probe = this.options.probe ?? (this.options.alive ? (pid: number) => this.options.alive!(pid, session.startedAt!) : (pid: number) => { try { process.kill(pid, 0); return true; } catch (cause) { return (cause as NodeJS.ErrnoException).code === "EPERM"; } });
    if (!observed.valid || session.pid === undefined || !await probe(session.pid)) {
      observed.valid = false; observed.queue = false;
      return "The agent's cmux process is not running; run tether wait";
    }
    if (observed.queue) return undefined;
    if (!await this.options.sendReady()) return "The cmux bridge is unavailable; run tether wait";
    return undefined;
  }

  private async pass(): Promise<void> {
    const relevant = this.snapshot(LOCAL_HOSTS.cmux).subscriptions;
    const underway = this.snapshot(LOCAL_HOSTS.cmux).signals.some(signal => !signal.handoff);
    if (relevant.length && this.options.capabilityKey) {
      const key = await this.options.capabilityKey();
      if (key !== this.capability) { this.capability = key; this.observations.clear(); }
    }
    const ids = new Set(relevant.map(recipient));
    for (const id of this.observations.keys()) if (!ids.has(id)) this.observations.delete(id);
    for (const id of this.reported.keys()) if (!ids.has(id)) this.reported.delete(id);
    // A cmux Go underway waits for its agent's hooks to report it idle: keep the watcher while one exists.
    if (underway) { await this.observeHooks(); this.observeBridge(); }
    else {
      this.bridgeWatcher?.close(); this.bridgeWatcher = undefined;
      if (!relevant.length) { this.hookWatcher?.close(); this.hookWatcher = undefined; }
    }
    for (const hostId of LOCAL_HOST_IDS) {
      for (const s of this.snapshot(hostId).subscriptions) {
        const reason = await this.unavailable(hostId, recipient(s), s.documentId).catch(() => "Agent delivery could not be checked");
        if (this.stopped) return;
        if (reason !== (s.availability ?? undefined)) this.turns.availability("local", hostId, this.token(hostId), recipient(s), reason, s.documentId);
      }
      if (hostId === LOCAL_HOSTS.cmux) await this.reportActivity();
      for (const signal of this.snapshot(hostId).signals) {
        if (signal.handoff || this.stopped) continue;
        if (hostId === LOCAL_HOSTS.cmux) await this.deliverPush(signal);
        else await this.route(recipient(signal), hostId).deliver(signal);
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

  /**
   * Tell the lifecycle what cmux's hooks record of each agent: running, or idle since a time. A Go
   * whose agent's session is gone has failed.
   */
  private async reportActivity(): Promise<void> {
    const token = this.token(LOCAL_HOSTS.cmux), { subscriptions, signals } = this.snapshot(LOCAL_HOSTS.cmux);
    for (const id of new Set(subscriptions.map(recipient))) {
      const session = (await this.observation(id)).session;
      if (this.stopped) return;
      if (session) {
        // Unchanged, and no Go of its to settle: nothing to tell the lifecycle.
        if (this.reported.get(id) === !session.idle && !signals.some(signal => recipient(signal) === id)) continue;
        this.reported.set(id, !session.idle);
        this.turns.activity("local", LOCAL_HOSTS.cmux, token, id, !session.idle, { at: session.updatedAt * 1000 });
        continue;
      }
      this.reported.delete(id);
      for (const signal of signals) if (recipient(signal) === id && pushed(signal) && (signal.state === "sent" || signal.state === "accepted"))
        this.turns.update("local", LOCAL_HOSTS.cmux, token, signal.signalId, "failed", { reason: SESSION_ENDED });
    }
  }

  private async cmux(signal: HostSignal): Promise<void> {
    if (signal.state !== "pending") return;
    this.observations.delete(recipient(signal));
    const session = await cmuxSession(this.options.hookDir, recipient(signal), this.options.alive);
    const token = () => this.token(LOCAL_HOSTS.cmux);
    const pull = PULL_REASON.toLowerCase();
    if (!session) return this.note(signal, `No cmux surface runs this agent; ${pull}`);
    if (session.pid === undefined || session.startedAt === undefined || !await (this.options.alive ?? processAlive)(session.pid, session.startedAt)) return this.note(signal, `The agent's cmux process is not running; ${pull}`);
    const codex = recipient(signal).startsWith("codex:");
    const queue = codex && !!this.options.codexQueue && await (this.options.codexReady?.(session.pid) ?? Promise.resolve(false));
    const route = this.route(recipient(signal), signal.hostId, queue) as PushRoute;
    const blocker = await this.inputBlocker(session);
    // Unsent text holds a Go until the person presses again, which sends the Go after that text (requirement change 37).
    const afterDraft = codex && !queue && blocker === "draft" && signal.withDraft === true;
    const input = blocker === "dialog" || (codex && !queue && blocker === "draft" && !afterDraft) ? blocker : undefined;
    const wait = { ...(!session.idle && blocker !== "dialog" ? { agentWorking: true } : {}), ...(input ? { input } : {}) };
    if (!session.idle || input) return this.note(signal, !session.idle ? "Held until the cmux agent is idle" : "Held until the agent input is clear", wait);
    if ((this.retryAt.get(signal.signalId) ?? 0) > Date.now()) return this.note(signal, signal.reason ?? "Waiting for the agent to be ready");
    if (!queue && !await this.options.sendReady()) return this.note(signal, `The cmux bridge is unavailable; ${pull}`);
    const verified = await cmuxSession(this.options.hookDir, recipient(signal), this.options.alive);
    if (!verified || !verified.idle || verified.pid !== session.pid || verified.startedAt !== session.startedAt || verified.surfaceId !== session.surfaceId || verified.workspaceId !== session.workspaceId || verified.updatedAt !== session.updatedAt ||
      !await (this.options.alive ?? processAlive)(verified.pid!, verified.startedAt!)) return this.note(signal, "The cmux agent changed before delivery; waiting for its current session");
    const current = this.turns.signal(signal.signalId);
    if (current?.state !== "pending") return;
    try { this.turns.update("local", signal.hostId, token(), signal.signalId, "claim", { position: { surfaceId: session.surfaceId }, carries: route.abilities.carries }); }
    catch { return; }
    const attempt = route.attempt({ session, signal, options: this.options, issue: value => this.issue(afterDraft && value.kind === "cmux-send" && value.via === "type" ? { ...value, afterDraft: true } : value) });
    const id = attempt.ticket;
    try { await attempt.send(); }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // Nothing reached the agent if the bridge never redeemed the ticket or cmux refused the message.
      const typed = (id ? this.tickets.get(id)?.redeemed === true : true) && !(cause instanceof DeliveryError && !cause.typingStarted);
      if (id) this.tickets.delete(id);
      if (cause instanceof DeliveryError && cause.refused) {
        this.turns.update("local", signal.hostId, token(), signal.signalId, "failed", { reason: message });
      } else if (!typed) {
        this.retryAt.set(signal.signalId, Date.now() + RETRY_MS);
        this.turns.update("local", signal.hostId, token(), signal.signalId, "requeue", { reason: `Not sent through ${attempt.description} (${message.slice(0, 200)}); ${pull}` });
      } else this.turns.update("local", signal.hostId, token(), signal.signalId, "sent");
      return;
    }
    if (id) this.tickets.delete(id);
    // cmux keeps nothing to look the Go up by: the agent's first call on the document proves it arrived.
    this.turns.update("local", signal.hostId, token(), signal.signalId, route.abilities.lookup ? "accepted" : "sent");
  }

  /**
   * `tether wait` for a role this daemon delivers. Rearming with the returned cursor completes that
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
    return { turn: { signalId: signal.signalId, cursor: cursorOf(signal), sequence: 0, requestedAt: signal.requestedAt, path: signal.path, agentId: signal.agentId },
      ...(carriedReview(signal.text) === undefined ? {} : { review: carriedReview(signal.text) }) };
  }
}
