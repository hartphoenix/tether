import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { diagnostic, errorDetails, operationError } from "../shared/diagnostics";
import type { AccountCheck } from "./account-check";
import { readDiscovery, acquireStartupLock, prepareConfig, removeStaleRuntime, resolveConfig, type TetherConfig } from "./config";
import { PROTOCOL_VERSION, SERVICE_ID, type DiscoveryRecord } from "../shared/contracts";
import { runtimeEntry } from "../runtime-paths";
import type { HostTarget } from "../hosts/host-adapter";

import { clearDeliberateStop, deliberatelyStopped, setDeliberateStop } from "./start-policy";

const LOOPBACK = "127.0.0.1";
const WAIT_MS = 100;
const WAIT_ATTEMPTS = 100;

export type DaemonStatus = {
  running: boolean;
  protocol?: number;
  service?: string;
  instanceId?: string;
  pid?: number;
  origin?: string;
  startedAt?: string;
  sessions?: number;
  version?: string;
  controlIssue?: Record<string, unknown>;
  listenerCollision?: unknown;
  accountCheck?: AccountCheck;
};

export class ControlRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;
  /** The response body was cut off before it parsed; a read-only request may retry it. */
  incomplete = false;

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message);
    this.name = "ControlRequestError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export type EnsureDaemonOptions = {
  /** Background starts (login, cmux attachment) defer retention cleanup until an explicit launch. */
  background?: boolean;
  /** Reconnect and shell-hook starts respect a persistent user stop. */
  automatic?: boolean;
  signal?: AbortSignal;
  config?: TetherConfig;
  /** Used by tests and alternate launchers; defaults to this source checkout's daemon entrypoint. */
  command?: string[];
  env?: NodeJS.ProcessEnv;
  spawn?: (command: string[], env: NodeJS.ProcessEnv) => Promise<void> | void;
  now?: () => number;
  waitAttempts?: number;
};

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function health(discovery: DiscoveryRecord): Promise<void> {
  try {
    const response = await fetch(`${discovery.origin}/health`, { signal: AbortSignal.timeout(300) });
    if (!response.ok) throw Object.assign(new Error("Daemon health check failed."), { status: response.status });
    const value = await response.json() as Record<string, unknown>;
    if (value.service !== SERVICE_ID || value.protocol !== PROTOCOL_VERSION || value.instanceId !== discovery.instanceId) {
      throw Object.assign(new Error("The listener does not match the recorded Tether daemon."), { code: "daemon_identity_mismatch" });
    }
  } catch (cause) {
    throw new ControlRequestError("daemon_unreachable", "The recorded Tether service could not be reached or verified. Check local connection permissions and daemon status.", 503,
      errorDetails(cause, { stage: "health", outcome: "not_applied", pid: discovery.pid }));
  }
}

export async function discoverDaemon(config = resolveConfig()): Promise<DiscoveryRecord | null> {
  const value = await readDiscovery(config);
  if (!value || !alive(value.pid)) return null;
  await health(value);
  return value;
}

async function waitForDiscovery(config: TetherConfig, attempts: number, startup?: { report: string; child: Bun.Subprocess }, validate?: () => Promise<void>): Promise<DiscoveryRecord | null> {
  let lastIssue: unknown;
  for (let index = 0; index < attempts; index += 1) {
    await validate?.();
    try {
      const value = await discoverDaemon(config);
      if (value) return value;
    } catch (cause) { lastIssue = cause; }
    if (startup) {
      if (startup.child.exitCode !== null) {
        let report: unknown;
        try { const raw = await readFile(startup.report, "utf8"); if (raw.length <= 16384) report = JSON.parse(raw); } catch { /* Child may fail before its reporting hook. */ }
        throw new ControlRequestError("daemon_start_failed", "Tether exited before becoming ready.", 503, {
          outcome: "not_applied", stage: "startup", exitCode: startup.child.exitCode,
          ...(report ? { diagnostic: report } : lastIssue ? { diagnostic: diagnostic(lastIssue) } : {}),
        });
      }
    }
    await Bun.sleep(WAIT_MS);
  }
  if (lastIssue) throw lastIssue;
  return null;
}

function defaultCommand(): string[] {
  return [process.execPath, "--no-env-file", runtimeEntry("daemon"), "serve"];
}

/** Start or reuse the one daemon for this profile. The lock covers all state decisions. */
export async function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<DiscoveryRecord> {
  const config = options.config ?? resolveConfig();
  await prepareConfig(config);
  const validate = async () => {
    options.signal?.throwIfAborted();
    if (options.automatic && await deliberatelyStopped(config)) throw new ControlRequestError("daemon_stopped", "Tether was quit. Run tether to resume.", 503);
  };
  await validate();
  const reuse = async (record: DiscoveryRecord) => { await validate(); return record; };
  if (!options.automatic) await clearDeliberateStop(config);
  const existing = await discoverDaemon(config);
  if (existing) return reuse(existing);

  let lock: Awaited<ReturnType<typeof acquireStartupLock>> | null = null;
  for (let index = 0; !lock; index++) {
    await validate();
    try { lock = await acquireStartupLock(config); }
    catch (error) {
      // A startup owner may exit without publishing. Reacquire only after its
      // kernel lock is released; never infer ownership from age or absent discovery.
      if ((error as NodeJS.ErrnoException)?.code !== "writer_busy") throw error;
      const converged = await discoverDaemon(config);
      if (converged) return reuse(converged);
      if (index >= (options.waitAttempts ?? WAIT_ATTEMPTS)) throw new Error("Another Tether daemon appears to be starting but did not become healthy.");
      await Bun.sleep(WAIT_MS);
    }
  }

  let primaryFailure: unknown;
  try {
    await validate();
    if (!options.automatic) await clearDeliberateStop(config);
    const winner = await discoverDaemon(config);
    if (winner) return reuse(winner);
    const command = options.command ?? defaultCommand();
    const inherited = options.env ?? process.env;
    // Never pass host/browser credentials or the caller's arbitrary secrets to
    // the detached daemon. The daemon receives only launch/runtime essentials.
    const env: NodeJS.ProcessEnv = {
      PATH: inherited.PATH,
      TMPDIR: inherited.TMPDIR,
      LANG: inherited.LANG,
      LC_ALL: inherited.LC_ALL,
      TETHER_PROFILE: config.profile,
      TETHER_RUNTIME_DIR: config.runtimeDir,
      TETHER_CONFIG_DIR: config.configDir,
      TETHER_INSTALL_ROOT: inherited.TETHER_INSTALL_ROOT,
      ...(options.background ? { TETHER_BACKGROUND: "1" } : {}),
    };
    const reportDirectory = await mkdtemp(join(config.runtimeDir, "startup-report-"));
    const report = join(reportDirectory, "failure.json");
    let child: Bun.Subprocess | undefined;
    try {
      const spawn = async () => {
        options.signal?.throwIfAborted();
        if (options.spawn) await options.spawn(command, env);
        else {
          child = Bun.spawn(command, { env: { ...env, TETHER_STARTUP_REPORT: report }, detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
          child.unref();
        }
      };
      await spawn();
      const started = await waitForDiscovery(config, options.waitAttempts ?? WAIT_ATTEMPTS * 2, child ? { report, child } : undefined, validate);
      options.signal?.throwIfAborted();
      if (!started) throw new ControlRequestError("daemon_start_timeout", "Tether did not become ready before the startup deadline.", 503, { outcome: "outcome_unknown", stage: "startup" });
      return started;
    } catch (cause) {
      // The launcher owns this child until discovery succeeds. Do not release
      // startup exclusion while a timed-out child could still publish later.
      if (child && child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      try { await rm(reportDirectory, { recursive: true, force: true }); }
      catch (cleanup) { throw operationError(cause, { cleanup: diagnostic(cleanup) }); }
      throw cause;
    } finally { await rm(reportDirectory, { recursive: true, force: true }).catch(() => {}); }
  } catch (cause) { primaryFailure = cause; throw cause; } finally {
    try { await lock.release(); }
    catch (cleanup) { if (primaryFailure) throw operationError(primaryFailure, { cleanup: diagnostic(cleanup) }); throw cleanup; }
  }
}

export async function statusDaemon(config = resolveConfig()): Promise<DaemonStatus> {
  const discovery = await discoverDaemon(config);
  if (!discovery) return { running: false };
  try {
    const token = await (await import("./config")).readControlToken(config);
    if (!token) throw new ControlRequestError("control_unavailable", "Daemon control credential is unavailable.", 503);
    const response = await fetch(`${discovery.origin}/control/status`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(500) });
    if (!response.ok) throw new ControlRequestError("control_failed", "Daemon status could not be read.", response.status);
    const payload = await response.json() as Record<string, unknown>;
    return { running: true, protocol: discovery.protocol, service: SERVICE_ID, instanceId: discovery.instanceId, pid: discovery.pid, origin: discovery.origin, startedAt: discovery.startedAt, sessions: typeof payload.sessions === "number" ? payload.sessions : undefined, version: typeof payload.version === "string" ? payload.version : undefined, ...(payload.listenerCollision ? { listenerCollision: payload.listenerCollision } : {}), ...(payload.accountCheck ? { accountCheck: payload.accountCheck as AccountCheck } : {}) };
  } catch (cause) {
    return { running: true, protocol: discovery.protocol, service: SERVICE_ID, instanceId: discovery.instanceId, pid: discovery.pid, origin: discovery.origin, startedAt: discovery.startedAt, controlIssue: errorDetails(cause) };
  }
}

/** `deliberate` marks a user-requested stop, so waiting agents exit instead of reconnecting; restarts omit it. */
export async function stopDaemon(config = resolveConfig(), options: { deliberate?: boolean } = {}): Promise<{ running: boolean; stopping: boolean }> {
  const { stopHostBridges } = await import("./stop-hosts");
  if (options.deliberate) { await prepareConfig(config); await setDeliberateStop(config); }
  const cleanup = options.deliberate ? stopHostBridges(config) : Promise.resolve();
  // Consume failure now while still stopping the service; report it afterward.
  const helpers = cleanup.then(() => null, cause => cause);
  const discovery = await discoverDaemon(config);
  if (!discovery) {
    await removeStaleRuntime(config);
    const issue = await helpers; if (issue) throw issue;
    return { running: false, stopping: false };
  }
  const { readControlToken } = await import("./config");
  const token = await readControlToken(config);
  if (!token) throw new Error("Daemon control credential is unavailable.");
  const response = await fetch(`${discovery.origin}/control/stop`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ deliberate: options.deliberate === true }), signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw new Error((await response.text()) || "Unable to stop the daemon.");
  const issue = await helpers; if (issue) throw issue;
  return { running: true, stopping: true };
}

/** Validate successful control payloads before callers can mistake malformed data for work. */
export function validateControlResponse(pathname: string, payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const value = payload as Record<string, unknown>;
  if ("error" in value) return false;
  if (pathname === "/control/updates/check") return typeof value.managed === "boolean" && typeof value.checkFailed === "boolean" && typeof value.installing === "boolean";
  if (pathname.endsWith("/launch")) return typeof value.url === "string" && typeof value.expiresAt === "number" && (pathname !== "/control/launch" || typeof value.path === "string");
  if (pathname === "/control/document/read") return typeof value.path === "string" && typeof value.body === "string" && typeof value.bodyRevision === "string";
  if (pathname === "/control/review/pending") return Array.isArray(value.events) && typeof value.cursor === "string" && typeof value.throughSequence === "number" && typeof value.bodyRevision === "string" && (value.acknowledgedBodyRevision === null || typeof value.acknowledgedBodyRevision === "string") && ["never_reviewed", "current", "changed"].includes(value.reviewState as string);
  if (pathname === "/control/review/thread") return typeof value.bodyRevision === "string" && value.thread !== null && typeof value.thread === "object" && typeof (value.thread as Record<string, unknown>).id === "string" && typeof (value.thread as Record<string, unknown>).sequence === "number" && Array.isArray(value.messages);
  if (pathname === "/control/review/threads") return Array.isArray(value.threads);
  if (pathname === "/control/folio/list") return Array.isArray(value.files);
  if (pathname === "/control/folio/export") return value.format === "tether-review" && value.version === 1 && Array.isArray(value.documents);
  if (/^\/control\/review\/(comment|reply|edit|delete|resolve|reopen|acknowledge)$/.test(pathname)) {
    const mutation = value.mutation as Record<string, unknown> | undefined;
    return Boolean(mutation && typeof mutation.operationId === "string" && typeof mutation.appliedSequence === "number" && (mutation.appliedEventId === null || typeof mutation.appliedEventId === "string") && typeof mutation.replayed === "boolean");
  }
  if (pathname === "/control/document/outline") return typeof value.bodyRevision === "string" && Array.isArray(value.headings);
  if (pathname === "/control/document/context") return typeof value.bodyRevision === "string" && typeof value.anchorStatus === "string" && typeof value.text === "string";
  if (pathname === "/control/document/diff") return typeof value.bodyRevision === "string" && typeof value.status === "string";
  if (pathname === "/control/document/create") return typeof value.path === "string" && value.created === true && ["applied", "partially_applied"].includes(value.outcome as string);
  if (pathname === "/control/document/save") return typeof value.bodyRevision === "string";
  if (pathname === "/control/document/move") return typeof value.path === "string" && typeof value.previousPath === "string" && typeof value.documentId === "string" && value.outcome === "applied";
  if (pathname === "/control/review/quote-candidates") return typeof value.bodyRevision === "string" && typeof value.omitted === "boolean" && Array.isArray(value.candidates) && value.candidates.every(item => item && typeof item === "object" && typeof item.candidateId === "string" && typeof item.before === "string" && typeof item.after === "string");
  if (pathname === "/control/review/operation") return typeof value.operationId === "string" && (value.outcome === "applied" || value.outcome === "outcome_unknown") && (value.outcome !== "applied" || value.receipt !== null && typeof value.receipt === "object");
  if (pathname === "/control/review/event") return value.event !== null && typeof value.event === "object" || typeof value.seq === "number" && value.fragment !== null && typeof value.fragment === "object";
  if (pathname === "/control/folio/import") return value.cancelled === true || Array.isArray(value.completed) && Array.isArray(value.failed) && Array.isArray(value.paths) && ["applied", "partially_applied", "not_applied"].includes(value.outcome as string);
  if (pathname === "/control/turn/wait") {
    const turn = value.turn as Record<string, unknown> | null | undefined;
    return turn === null ? typeof value.cursor === "string" || value.stopped === true : Boolean(turn && typeof turn.cursor === "string" && typeof turn.sequence === "number" && typeof turn.requestedAt === "string" && typeof turn.agentId === "string");
  }
  if (pathname === "/control/folio/sync") return ["succeeded", "failed", "unsupported", "skipped"].includes(value.hostSyncStatus as string);
  return Object.keys(value).length > 0;
}

const readRoutes = new Set(["/control/updates/check", "/control/document/read", "/control/document/outline", "/control/document/context", "/control/document/diff", "/control/review/thread", "/control/review/threads", "/control/review/event", "/control/review/pending", "/control/review/quote-candidates", "/control/review/operation", "/control/folio/list", "/control/folio/export", "/control/turn/wait"]);

/** Authenticated, bounded control client; transport failure never implies rollback. */
export async function controlRequest<T>(config: TetherConfig, pathname: string, body: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number; start?: boolean; automatic?: boolean } = {}): Promise<T> {
  const discovery = options.start === false ? await discoverDaemon(config) : await ensureDaemon({ config, automatic: options.automatic, background: options.automatic });
  if (!discovery) throw new ControlRequestError("daemon_unavailable", "Tether is not running.", 503);
  const { readControlToken } = await import("./config");
  const token = await readControlToken(config);
  if (!token) throw new ControlRequestError("control_unavailable", "Daemon control credential is unavailable.", 503, { outcome: "not_applied" });
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > 40 * 1024 * 1024) throw new ControlRequestError("input_too_large", "Control request exceeds 40 MiB.", 413, { outcome: "not_applied" });
  const outcome = readRoutes.has(pathname) ? "not_applied" : "outcome_unknown";
  const recoveryFor = (outcome: unknown) => ({ outcome, ...(typeof body.operationId === "string" ? { operationId: body.operationId, recovery: "Look up the operation receipt or retry with the same operation ID and input." } : outcome === "outcome_unknown" ? { recovery: "Inspect current state before retrying." } : {}) });
  const recovery = recoveryFor(outcome);
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
    response = await fetch(`${discovery.origin}${pathname}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: serialized,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch (cause) {
    throw new ControlRequestError("transport_unavailable", "Daemon request interrupted or timed out.", 503, errorDetails(cause, recovery));
  }
  let payload: unknown;
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing response body");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 40 * 1024 * 1024) throw new Error("Response too large");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    payload = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
  } catch (cause) {
    const failure = new ControlRequestError("invalid_response", "The daemon returned an invalid or incomplete response.", response.status, errorDetails(cause, recovery));
    failure.incomplete = true;
    throw failure;
  }
  if (!response.ok) {
    const issue = payload && typeof payload === "object" ? (payload as { error?: { code?: unknown; message?: unknown; details?: unknown } }).error : undefined;
    const details = { ...(response.status === 400 && issue?.code === "invalid_request" ? { outcome: "not_applied" } : {}), ...(issue?.details && typeof issue.details === "object" ? issue.details : issue?.details === undefined ? {} : { detail: issue.details }) };
    throw new ControlRequestError(
      typeof issue?.code === "string" ? issue.code : "control_failed",
      typeof issue?.message === "string" ? issue.message : "The daemon control request failed.",
      response.status,
      { ...recoveryFor("outcome" in details ? details.outcome : outcome), ...details },
    );
  }
  if (!validateControlResponse(pathname, payload)) throw new ControlRequestError("invalid_response", "The daemon returned a malformed success response.", response.status, recovery);
  return payload as T;
}

export async function controlLaunch(config: TetherConfig, path: string, target?: HostTarget, resumeId?: string): Promise<{ url: string; expiresAt: number; path: string }> {
  return controlRequest(config, "/control/launch", { path, ...(target ? { target } : {}), ...(resumeId ? { resumeId } : {}) });
}

export async function controlRecentsLaunch(config: TetherConfig, target?: HostTarget): Promise<{ url: string; expiresAt: number }> {
  return controlRequest(config, "/control/recents/launch", { ...(target ? { target } : {}) });
}

export async function controlRecentsAdd(
  config: TetherConfig,
  path: string,
  target?: HostTarget,
): Promise<{ path: string; recentCount: number; hostSynchronized: boolean }> {
  return controlRequest(config, "/control/recents/add", { path, ...(target ? { target } : {}) });
}

export async function cancelLaunch(config: TetherConfig, url: string): Promise<void> {
  const discovery = await discoverDaemon(config);
  if (!discovery) return;
  const ticket = new URL(url).searchParams.get("ticket");
  const { readControlToken } = await import("./config");
  const token = await readControlToken(config);
  if (!ticket || !token) return;
  const response = await fetch(`${discovery.origin}/control/cancel`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw Object.assign(new Error("Launch cancellation could not be confirmed."), { code: "launch_cleanup_failed", status: response.status });
}
