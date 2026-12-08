import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { TetherError, tetherError, timedOut } from "./errors";
import type { TetherRunner } from "./tether-cli";
import { RECONNECT_GIVE_UP_MS, reconnectDelay } from "../shared/retry";
import { PASEO_PLUGIN_VERSION } from "../shared/plugin-version";

type Endpoint = { origin: string; token?: string };
export type ConnectionStatus = { connected: boolean; error: TetherError | null; stopped: boolean };
export type ChatChange = { host: string; agent: string; revision: string };
type Listeners = { turns: unknown; host: unknown; status: ConnectionStatus };

/** How long a person's action waits for a connection under way before saying Tether can't be reached. */
const ACTION_WAIT_MS = 10_000;
/** The service sends a comment every 15 s; a stream silent for longer than this is gone. */
const SILENT_MS = 45_000;
/** A composer's wait for its chat to change, as the CLI's was: the renderer then asks again. */
const CHAT_WAIT_MS = 20_000;
/** Causes the plugin can't retry its way out of: it stops until a person acts. */
const FINAL = new Set(["daemon_stopped", "profile_missing", "tether_not_found", "tether_unavailable", "usage"]);

const unreachable = () => tetherError("daemon_unreachable");

/** The service refused the stream itself (a 4xx answer): retrying the same request can't help. */
const refusals = new WeakSet<TetherError>();

/** Read the private credential in the plugin process; CLI output contains paths only. Only Linux offers one. */
async function readCredential(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 8192) throw new Error("Unsafe Tether connection credential.");
    const token = (await file.readFile("utf8")).trim();
    if (!/^[A-Za-z0-9_-]{40,}$/.test(token)) throw new Error("Invalid Tether connection credential.");
    return token;
  } finally { await file.close(); }
}

/** A coded failure from a service answer, as the CLI's envelope carried it. */
async function answerError(response: Response): Promise<TetherError> {
  const body = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
  // An older service has no such route: say so as the CLI said an unknown command.
  const code = body?.error?.code === "not_found" ? "usage" : body?.error?.code;
  return tetherError(code, body?.error?.message);
}

/**
 * The plugin server's one connection to Tether (ONECONN). `tether paseo turn-connection` finds the profile's service, starting it
 * if needed, and names its origin; then one event stream carries what changes and plain requests carry commands. When the
 * stream ends it reconnects on phase B's terms: 0.5 s growing to 30 s, stopping after five minutes of failure, at once on a
 * person's action. A cause no retry can fix (Tether quit, not installed, or a different version) stops it at once.
 */
export class TetherConnection {
  private endpoint: Endpoint | undefined;
  private running = false;
  private status: ConnectionStatus = { connected: false, error: null, stopped: false };
  private wakeBackoff = () => {};
  private streamClosed: (() => void) | undefined;
  private readonly listeners = { turns: new Set<(value: unknown) => void>(), host: new Set<(value: unknown) => void>(), status: new Set<(value: ConnectionStatus) => void>() };
  private readonly last: Partial<Record<"turns" | "host", unknown>> = {};
  /** Each chat's revision as the stream last told it, cleared on each new stream; composers wait on it. */
  private readonly chats = new Map<string, string>();
  private readonly chatWaiters = new Set<() => void>();
  private readonly closedWaiters = new Set<() => void>();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  done: Promise<void> = Promise.resolve();
  /** Names this plugin's streams to the service, which holds what it announces (the agent-chat host) for as long as one is open. */
  readonly instance = crypto.randomUUID();
  /** A person acted while Tether was quit: the next attempt starts it, as a person's CLI command did. */
  private startNext = false;
  /** A `--start` under way: a person's request waits for it, however long the start takes, rather than reading as stopped. */
  private starting = false;

  constructor(private readonly run: TetherRunner, private readonly lifetime: AbortSignal, private readonly options: {
    hostId: () => Promise<string>;
    now?: () => number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    /** A composer's wait, and how long a person's action waits for a connection under way; tests shorten them. */
    chatWaitMs?: number;
    actionWaitMs?: number;
  }) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => new Promise(resolve => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
      signal.addEventListener("abort", done, { once: true });
    }));
    lifetime.addEventListener("abort", () => this.wake(), { once: true });
  }

  /** Starts the connection; once it stopped retrying, only `reconnect` starts it again. */
  start(): boolean {
    if (this.running || this.lifetime.aborted) return false;
    this.running = true;
    this.done = this.loop();
    return true;
  }

  /** A person acted: start a stopped connection, or cut a backoff wait short. Returns whether it restarted. */
  reconnect(): boolean {
    if (this.start()) return true;
    this.wakeBackoff();
    return false;
  }

  current(): ConnectionStatus { return this.status; }

  /** `turns` and `host` listeners get the last value at once when there is one. */
  on<Name extends keyof Listeners>(name: Name, listener: (value: Listeners[Name]) => void): () => void {
    const set = this.listeners[name] as Set<(value: Listeners[Name]) => void>;
    set.add(listener);
    if (name !== "status" && this.last[name as "turns" | "host"] !== undefined) listener(this.last[name as "turns" | "host"] as Listeners[Name]);
    return () => { set.delete(listener); };
  }

  /** Resolves when the open stream closes, or at once when none is open. */
  closed(): Promise<void> {
    if (!this.status.connected) return Promise.resolve();
    return new Promise(resolve => this.closedWaiters.add(resolve));
  }

  private setStatus(next: ConnectionStatus): void {
    if (next.connected === this.status.connected && next.error === this.status.error && next.stopped === this.status.stopped) return;
    this.status = next;
    for (const listener of [...this.listeners.status]) listener(next);
  }

  private wakeChats(): void { for (const wake of [...this.chatWaiters]) wake(); }

  /** A stream closed: composers re-read, and whoever waited on the stream learns it ended. */
  private wake(): void {
    this.wakeChats();
    for (const resolve of [...this.closedWaiters]) resolve();
    this.closedWaiters.clear();
  }

  private async loop(): Promise<void> {
    let attempt = 0, failingSince = 0;
    // Trying again: connecting, until this attempt says otherwise.
    this.setStatus({ connected: false, error: null, stopped: false });
    while (!this.lifetime.aborted) {
      let opened = false;
      try {
        await this.listen(() => { opened = true; attempt = 0; failingSince = 0; });
        throw unreachable();
      } catch (cause) {
        if (this.lifetime.aborted) break;
        const error = cause instanceof TetherError ? cause : unreachable();
        if (opened) failingSince = 0;
        failingSince ||= this.now();
        const stop = FINAL.has(error.code) || refusals.has(error) || this.now() - failingSince >= RECONNECT_GIVE_UP_MS;
        // Not running before it says so, so a request waiting on the connection learns of the stop at once.
        if (stop) this.running = false;
        this.setStatus({ connected: false, error, stopped: stop });
        if (stop) return;
      }
      const nap = new AbortController();
      this.wakeBackoff = () => nap.abort();
      await this.sleep(reconnectDelay(attempt++), AbortSignal.any([this.lifetime, nap.signal]));
      this.wakeBackoff = () => {};
    }
    this.running = false;
  }

  /** Finds the service, then holds its event stream open until it ends. */
  private async listen(opened: () => void): Promise<void> {
    this.endpoint = undefined;
    const start = this.startNext;
    this.startNext = false;
    // Starting: the stale «Tether is stopped» gives way to connecting while the start runs.
    if (start) { this.starting = true; this.setStatus({ connected: false, error: null, stopped: false }); }
    let found: { origin?: unknown; credentialPath?: unknown };
    try { found = await this.run(["paseo", "turn-connection", ...(start ? ["--start"] : [])]) as typeof found; }
    finally { if (start) { this.starting = false; for (const listener of [...this.listeners.status]) listener(this.status); } }
    const origin = typeof found?.origin === "string" ? new URL(found.origin) : undefined;
    if (!origin || origin.origin !== found.origin || origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") throw unreachable();
    const endpoint: Endpoint = { origin: origin.origin, ...(typeof found.credentialPath === "string" ? { token: await readCredential(found.credentialPath).catch(() => { throw unreachable(); }) } : {}) };
    const hostId = await this.options.hostId().catch(() => { throw unreachable(); });
    const watchdog = new AbortController();
    let timer = setTimeout(() => watchdog.abort(), SILENT_MS);
    const signal = AbortSignal.any([this.lifetime, watchdog.signal]);
    try {
      const response = await fetch(`${endpoint.origin}/control/hosts/paseo/events?hostId=${encodeURIComponent(hostId)}&plugin=${PASEO_PLUGIN_VERSION}&instance=${this.instance}`,
        { headers: this.headers(endpoint), redirect: "manual", signal }).catch(() => { throw unreachable(); });
      if (!response.ok) {
        const refused = await answerError(response);
        if (response.status < 500) refusals.add(refused);
        throw refused;
      }
      if (!response.headers.get("content-type")?.startsWith("text/event-stream")) { await response.body?.cancel(); throw unreachable(); }
      this.endpoint = endpoint;
      // What the last stream said is not this one's: a Go snapshot may be from a service that has since restarted.
      delete this.last.turns; delete this.last.host;
      this.chats.clear();
      this.wakeChats();
      opened();
      this.setStatus({ connected: true, error: null, stopped: false });
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read().catch(() => ({ done: true as const, value: undefined }));
          if (done) return;
          clearTimeout(timer); timer = setTimeout(() => watchdog.abort(), SILENT_MS);
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 8 * 1024 * 1024) return;
          let boundary: number;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const lines = block.split("\n");
            const event = lines.find(line => line.startsWith("event: "))?.slice(7);
            const data = lines.filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
            if (event && data) this.receive(event, JSON.parse(data));
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
    } finally {
      clearTimeout(timer);
      watchdog.abort();
      this.endpoint = undefined;
      if (this.status.connected) this.setStatus({ connected: false, error: this.status.error, stopped: false });
      this.wake();
    }
  }

  private receive(event: string, data: unknown): void {
    if (event === "chat") {
      const change = data as ChatChange;
      this.chats.set(JSON.stringify([change.host, change.agent]), change.revision);
      this.wakeChats();
      return;
    }
    if (event !== "turns" && event !== "host") return;
    this.last[event] = data;
    for (const listener of [...this.listeners[event]]) listener(data);
  }

  private headers(endpoint: Endpoint): Record<string, string> {
    return { ...(endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {}), "content-type": "application/json" };
  }

  /**
   * The connected endpoint, waiting briefly for a connection under way. A person's action (`person`) also starts a stopped
   * connection, and a quit Tether or a missing profile, as their CLI command did; `reconnect` (a chat write) only restarts a
   * stopped connection; automatic callers wait without either.
   */
  async ready(options: { person?: boolean; reconnect?: boolean; signal?: AbortSignal } = {}): Promise<Endpoint> {
    if (!this.endpoint) {
      if (options.person && ["daemon_stopped", "profile_missing"].includes(this.status.error?.code ?? "")) this.startNext = true;
      if (options.person || options.reconnect) this.reconnect();
      await new Promise<void>(resolve => {
        const check = () => { if (this.endpoint || !this.running) finish(); };
        let timer: ReturnType<typeof setTimeout>;
        const wait = this.options.actionWaitMs ?? ACTION_WAIT_MS;
        const lapse = () => { if (this.starting) timer = setTimeout(lapse, wait); else finish(); };
        timer = setTimeout(lapse, wait);
        const finish = () => {
          clearTimeout(timer); this.listeners.status.delete(check);
          this.lifetime.removeEventListener("abort", finish); options.signal?.removeEventListener("abort", finish); resolve();
        };
        this.listeners.status.add(check);
        this.lifetime.addEventListener("abort", finish, { once: true });
        options.signal?.addEventListener("abort", finish, { once: true });
        check();
      });
    }
    if (options.signal?.aborted) throw new TetherError("tether_cancelled", "Tether connection changed. The command may already have completed.");
    if (!this.endpoint) throw this.status.error ?? unreachable();
    return this.endpoint;
  }

  /** One command to the service; its failures carry the codes the CLI's did. */
  async request<T = unknown>(path: string, body: unknown, options: { timeoutMs?: number; signal?: AbortSignal; person?: boolean; reconnect?: boolean } = {}): Promise<T> {
    const endpoint = await this.ready(options);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 45_000);
    let response: Response;
    try {
      response = await fetch(endpoint.origin + path, { method: "POST", body: JSON.stringify(body), headers: this.headers(endpoint), redirect: "manual",
        signal: AbortSignal.any([this.lifetime, timeout, ...(options.signal ? [options.signal] : [])]) });
    } catch {
      if (this.lifetime.aborted || options.signal?.aborted) throw new TetherError("tether_cancelled", "Tether connection changed. The command may already have completed.");
      if (timeout.aborted) throw new TetherError("transport_unavailable", timedOut);
      throw unreachable();
    }
    if (!response.ok) throw await answerError(response);
    try { return await response.json() as T; }
    catch { throw new TetherError("tether_output_invalid", "Tether returned an invalid response. Check the configured command and version."); }
  }

  /**
   * A composer's wait: true once its chat may differ from `after` (the stream says it changed, a new stream opened, or none is
   * open), and the caller reads it; false after 20 s with no change, when there is nothing to read. Without `after`, true at once.
   */
  async waitForChat(host: string, agent: string, after: string | undefined, signal?: AbortSignal): Promise<boolean> {
    const scope = JSON.stringify([host, agent]);
    const changed = () => after === undefined || (this.chats.has(scope) && this.chats.get(scope) !== after);
    if (changed() || !this.endpoint) return true;
    const endpoint = this.endpoint;
    await new Promise<void>(resolve => {
      const check = () => { if (changed() || !this.endpoint || this.lifetime.aborted || signal?.aborted) finish(); };
      const timer = setTimeout(() => finish(), this.options.chatWaitMs ?? CHAT_WAIT_MS);
      const finish = () => { clearTimeout(timer); this.chatWaiters.delete(check); signal?.removeEventListener("abort", finish); resolve(); };
      this.chatWaiters.add(check);
      signal?.addEventListener("abort", finish, { once: true });
    });
    return changed() || this.endpoint !== endpoint;
  }
}
