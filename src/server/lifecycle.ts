import { kickstart, launchdJob } from "./launchd-job";
import type { ServiceCommand } from "./macos-service";
import { tetherCommand } from "./command";
import { viewPathPattern } from "../shared/view-path";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { diagnostic, errorDetails, operationError } from "../shared/diagnostics";
import { errorFacts } from "../shared/errors";
import type { AccountCheck } from "./account-check";
import { readDiscovery, acquireStartupLock, prepareConfig, readControlToken, removeStaleRuntime, resolveConfig, type TetherConfig } from "./config";
import { PROTOCOL_VERSION, SERVICE_ID, type DiscoveryRecord } from "../shared/contracts";
import { verbRoute, verbs } from "../shared/operations";
import { runtimeEntry } from "../runtime-paths";
import { pickHostEnvironment } from "../cli/harness-config";
import { exists } from "../cli/host-discovery";
import type { HostTarget } from "../hosts/host-adapter";

import { clearDeliberateStop, deliberatelyStopped, setDeliberateStop } from "./start-policy";

const LOOPBACK = "127.0.0.1";
const WAIT_MS = 100;
const WAIT_ATTEMPTS = 100;

export type DaemonStatus = {
  running: boolean;
  /** Not running, and automatic starts leave it so: the user quit it, or its profile folder is missing. */
  quit?: boolean;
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
  /** How to reach launchd; tests give a stand-in. */
  launchd?: { command?: ServiceCommand; uid?: number; home?: string };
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
        // The refusal of an old store names the fix; it is the error, not a detail of one.
        const refusal = report as { code?: unknown; message?: unknown } | undefined;
        if ((refusal?.code === "store_needs_conversion" || refusal?.code === "store_format_unsupported") && typeof refusal.message === "string") {
          throw new ControlRequestError(refusal.code, refusal.message, 409, { outcome: "not_applied", stage: "startup" });
        }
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
  // A missing profile was removed or never made; only an explicit command creates one.
  if (options.automatic && !await exists(config.configDir)) {
    throw new ControlRequestError("profile_missing", `This Tether profile's folder is missing, so Tether wasn't started. To create it and start Tether, run ${tetherCommand("daemon start")}`, 503, { outcome: "not_applied" });
  }
  await prepareConfig(config);
  const validate = async () => {
    options.signal?.throwIfAborted();
    if (options.automatic && await deliberatelyStopped(config)) throw new ControlRequestError("daemon_stopped", `Tether is stopped. Start it with ${tetherCommand("daemon start")}. If its login item is on, it also starts again by itself when you next log in.`, 503);
  };
  await validate();
  const reuse = async (record: DiscoveryRecord) => { await validate(); return record; };
  // A start refused because the store's conversion failed leaves a quit in place, so automatic starts don't repeat the refusal.
  const quit = !options.automatic && await deliberatelyStopped(config);
  if (!options.automatic) await clearDeliberateStop(config);
  const existing = await discoverDaemon(config);
  if (existing) return reuse(existing);
  // A service that runs as a launchd job starts through launchd, which keeps one instance and owns it. A client
  // that finds it down while a restart is under way, such as Paseo's waiting plugin, joins launchd's start instead
  // of racing it with a detached one. A start with its own command (an update's new release, tests) is its own.
  const startDetached = () => startDetachedDaemon(options, config, validate, reuse, quit);
  if (!options.command && !options.spawn) {
    const job = await launchdJob(config, options.launchd).catch(() => undefined);
    if (job) {
      try { await kickstart(job, false, options.launchd?.command); }
      catch { return startDetached(); }
      return reuse(await waitForInstance(config));
    }
  }
  return startDetached();
}

async function startDetachedDaemon(options: EnsureDaemonOptions, config: TetherConfig, validate: () => Promise<void>, reuse: (record: DiscoveryRecord) => Promise<DiscoveryRecord>, quit: boolean): Promise<DiscoveryRecord> {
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
    // the detached daemon. The daemon receives only launch/runtime essentials,
    // and where the agent hosts live, as the caller sees it.
    const env: NodeJS.ProcessEnv = {
      ...pickHostEnvironment(inherited),
      TMPDIR: inherited.TMPDIR,
      LANG: inherited.LANG,
      LC_ALL: inherited.LC_ALL,
      TETHER_PROFILE: config.profile,
      TETHER_RUNTIME_DIR: config.runtimeDir,
      TETHER_CONFIG_DIR: config.configDir,
      TETHER_INSTALL_ROOT: inherited.TETHER_INSTALL_ROOT,
      // The setup that follows converting an older store honors it, as `tether setup` does.
      TETHER_SETUP_SKIP: inherited.TETHER_SETUP_SKIP,
      // Checks and tests keep the service from opening the user's browser, as they keep the CLI from it.
      TETHER_SUPPRESS_BROWSER: inherited.TETHER_SUPPRESS_BROWSER,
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
  } catch (cause) {
    primaryFailure = cause;
    if (quit && (cause as { code?: unknown }).code === "store_needs_conversion") await setDeliberateStop(config);
    throw cause;
  } finally {
    try { await lock.release(); }
    catch (cleanup) { if (primaryFailure) throw operationError(primaryFailure, { cleanup: diagnostic(cleanup) }); throw cleanup; }
  }
}

/** Only a service without the account check (Linux) takes the control token; it says so in its discovery record. */
async function controlHeaders(config: TetherConfig): Promise<Record<string, string>> {
  if (!(await readDiscovery(config))?.controlToken) return {};
  const token = await readControlToken(config);
  return token ? { authorization: `Bearer ${token}` } : {};
}

export async function statusDaemon(config = resolveConfig()): Promise<DaemonStatus> {
  const discovery = await discoverDaemon(config);
  // Stopped so that nothing starts it by itself: quit, or its profile folder is gone, which only an explicit start recreates.
  if (!discovery) return { running: false, quit: !await exists(config.configDir) || await deliberatelyStopped(config) };
  try {
    const response = await fetch(`${discovery.origin}/control/status`, { headers: await controlHeaders(config), signal: AbortSignal.timeout(500) });
    if (!response.ok) throw new ControlRequestError("control_failed", "Daemon status could not be read.", response.status);
    const payload = await response.json() as Record<string, unknown>;
    return { running: true, quit: false, protocol: discovery.protocol, service: SERVICE_ID, instanceId: discovery.instanceId, pid: discovery.pid, origin: discovery.origin, startedAt: discovery.startedAt, sessions: typeof payload.sessions === "number" ? payload.sessions : undefined, version: typeof payload.version === "string" ? payload.version : undefined, ...(payload.listenerCollision ? { listenerCollision: payload.listenerCollision } : {}), ...(payload.accountCheck ? { accountCheck: payload.accountCheck as AccountCheck } : {}) };
  } catch (cause) {
    return { running: true, quit: false, protocol: discovery.protocol, service: SERVICE_ID, instanceId: discovery.instanceId, pid: discovery.pid, origin: discovery.origin, startedAt: discovery.startedAt, controlIssue: errorDetails(cause) };
  }
}

export async function waitUntilStopped(config: TetherConfig, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (!(await statusDaemon(config)).running) return true;
    } catch (cause) {
      if (!(cause instanceof ControlRequestError) || cause.code !== "daemon_unreachable") throw cause;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await Bun.sleep(Math.min(100, remaining));
  }
  return false;
}

/** How to reach launchd; tests give a stand-in. */
export type LaunchdOptions = { launchd?: { command?: ServiceCommand; uid?: number; home?: string } };

/** The service's discovery once one other than `previous` answers, as launchd starts it. */
async function waitForInstance(config: TetherConfig, previous?: string): Promise<DiscoveryRecord> {
  for (let waited = 0; waited < 20_000; waited += 100) {
    const record = await discoverDaemon(config).catch(() => null);
    if (record && record.instanceId !== previous) return record;
    await Bun.sleep(100);
  }
  throw new ControlRequestError("daemon_start_timeout", "launchd started Tether's job, but the service didn't answer in time.", 503, { outcome: "outcome_unknown", retrySafe: true });
}

/**
 * An explicit start, which also ends a quit. A service that runs as a launchd job starts through launchd, which
 * then owns it; a detached process would leave the job reading as not running. Otherwise it starts detached.
 */
export async function startService(config = resolveConfig(), options: LaunchdOptions = {}): Promise<DiscoveryRecord> {
  return ensureDaemon({ config, launchd: options.launchd });
}

/**
 * Stop the service however it is, then start it: a polite stop first, and when the service doesn't answer,
 * its process is ended. The start is explicit, so it also ends a quit, and goes through launchd as `startService` does.
 */
export async function restartDaemon(config = resolveConfig(), options: LaunchdOptions = {}): Promise<DiscoveryRecord> {
  const record = await readDiscovery(config);
  const job = await launchdJob(config, options.launchd);
  if (record && alive(record.pid)) {
    if (job?.pid === record.pid) {
      // launchd's own process: launchd ends it and starts the job again, leaving no gap for another start.
      await clearDeliberateStop(config);
      await kickstart(job, true, options.launchd?.command);
      return waitForInstance(config, record.instanceId);
    }
    const gone = await stopDaemon(config).then(() => instanceGone(config, record.instanceId, 5_000), () => false);
    if (!gone && alive(record.pid)) {
      try { process.kill(record.pid, "SIGTERM"); } catch { /* Already gone. */ }
      for (let waited = 0; waited < 5_000 && alive(record.pid); waited += 100) await Bun.sleep(100);
      if (alive(record.pid)) try { process.kill(record.pid, "SIGKILL"); } catch { /* Already gone. */ }
    }
    await removeDiscoveryOf(config, record.instanceId);
    // A client that asked while it stopped, such as Paseo's plugin, may have started it again through launchd: that is the restart.
    const started = await discoverDaemon(config).catch(() => null);
    if (started && started.instanceId !== record.instanceId) return started;
  }
  if (!job) return ensureDaemon({ config });
  await clearDeliberateStop(config);
  await kickstart(job, true, options.launchd?.command);
  return waitForInstance(config, record?.instanceId);
}

/** Whether the instance has stopped publishing itself, whatever started since. */
async function instanceGone(config: TetherConfig, instanceId: string, timeoutMs: number): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += 100) {
    if ((await readDiscovery(config).catch(() => null))?.instanceId !== instanceId) return true;
    await Bun.sleep(100);
  }
  return false;
}

/** Remove a stopped instance's discovery record, and never a newer instance's. */
async function removeDiscoveryOf(config: TetherConfig, instanceId: string): Promise<void> {
  const lock = await acquireStartupLock(config);
  try { if ((await readDiscovery(config).catch(() => null))?.instanceId === instanceId) await unlink(config.discoveryPath).catch(() => {}); }
  finally { await lock.release(); }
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
  const response = await fetch(`${discovery.origin}/control/stop`, { method: "POST", headers: { ...await controlHeaders(config), "content-type": "application/json" }, body: JSON.stringify({ deliberate: options.deliberate === true }), signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw new Error((await response.text()) || "Unable to stop the daemon.");
  const issue = await helpers; if (issue) throw issue;
  return { running: true, stopping: true };
}

/** Validate successful control payloads before callers can mistake malformed data for work. */
export function validateControlResponse(pathname: string, payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const value = payload as Record<string, unknown>;
  if ("error" in value) return false;
  // A verb's result may be empty: a change with no news.
  if (verbRoute(pathname)) return true;
  if (pathname === "/control/updates/check") return typeof value.managed === "boolean" && typeof value.checkFailed === "boolean" && typeof value.installing === "boolean";
  if (pathname.endsWith("/launch")) return typeof value.url === "string" && (value.expiresAt === undefined || typeof value.expiresAt === "number") && (pathname !== "/control/launch" || typeof value.path === "string");
  if (pathname === "/control/folio/list") return Array.isArray(value.files);
  if (pathname === "/control/folio/export") return value.format === "tether-review" && value.version === 3 && Array.isArray(value.documents);
  if (pathname === "/control/folio/import") return value.cancelled === true || Array.isArray(value.completed) && Array.isArray(value.failed) && Array.isArray(value.paths) && ["applied", "partially_applied", "not_applied"].includes(value.outcome as string);
  if (pathname === "/control/folio/sync") return ["succeeded", "failed", "unsupported", "skipped"].includes(value.hostSyncStatus as string);
  return Object.keys(value).length > 0;
}

const readRoutes = new Set(["/control/updates/check", "/control/folio/list", "/control/folio/export",
  ...verbs.filter(verb => verb.readOnly).map(verb => `/control/${verb.name}`)]);

/** Bounded local control client; transport failure never implies rollback. */
export async function controlRequest<T>(config: TetherConfig, pathname: string, body: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number; start?: boolean; automatic?: boolean } = {}): Promise<T> {
  const discovery = options.start === false ? await discoverDaemon(config) : await ensureDaemon({ config, automatic: options.automatic, background: options.automatic });
  if (!discovery) throw new ControlRequestError("daemon_unavailable", "Tether is not running.", 503, { outcome: "not_applied", retrySafe: true });
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized) > 40 * 1024 * 1024) throw new ControlRequestError("input_too_large", "Control request exceeds 40 MiB.", 413, { outcome: "not_applied", retrySafe: true });
  const request = { read: readRoutes.has(pathname), replayable: typeof body.operationId === "string" };
  const recoveryFor = (status: number, details?: unknown) => {
    const facts = errorFacts(status, details, request);
    const recovery = facts.outcome !== "outcome_unknown" ? {}
      : request.replayable ? { recovery: "Look up the operation receipt or retry with the same operation ID and input." }
      : { recovery: "Inspect current state before retrying." };
    return { ...facts, ...(request.replayable ? { operationId: body.operationId } : {}), ...recovery };
  };
  const recovery = recoveryFor(0);
  const headers = { ...await controlHeaders(config), "content-type": "application/json" };
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
    response = await fetch(`${discovery.origin}${pathname}`, {
      method: "POST",
      headers,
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
    const details = issue?.details && typeof issue.details === "object" ? issue.details as Record<string, unknown> : issue?.details === undefined ? {} : { detail: issue.details };
    throw new ControlRequestError(
      typeof issue?.code === "string" ? issue.code : "control_failed",
      typeof issue?.message === "string" ? issue.message : "The daemon control request failed.",
      response.status,
      // An agent verb's answer already says whether anything applied: a refusal applied nothing.
      verbRoute(pathname) ? details : { ...recoveryFor(response.status, details), ...details },
    );
  }
  if (!validateControlResponse(pathname, payload)) throw new ControlRequestError("invalid_response", "The daemon returned a malformed success response.", response.status, recovery);
  return payload as T;
}

/** `expiresAt` comes only with a ticket, where views need a cookie (Linux). */
export async function controlLaunch(config: TetherConfig, path: string, target?: HostTarget, resumeId?: string): Promise<{ url: string; ticket?: string; expiresAt?: number; path: string }> {
  return controlRequest(config, "/control/launch", { path, ...(target ? { target } : {}), ...(resumeId ? { resumeId } : {}) });
}

export async function controlRecentsLaunch(config: TetherConfig, target?: HostTarget): Promise<{ url: string; expiresAt?: number }> {
  return controlRequest(config, "/control/recents/launch", { ...(target ? { target } : {}) });
}

export async function controlRecentsAdd(
  config: TetherConfig,
  path: string,
  target?: HostTarget,
): Promise<{ path: string; recentCount: number; hostSynchronized: boolean }> {
  return controlRequest(config, "/control/recents/add", { path, ...(target ? { target } : {}) });
}

export async function cancelLaunch(config: TetherConfig, url: string, resumeId?: string): Promise<void> {
  const discovery = await discoverDaemon(config);
  if (!discovery) return;
  const address = new URL(url);
  if (address.origin !== discovery.origin) return;
  const ticket = address.searchParams.get("ticket");
  if (!ticket) {
    const id = viewPathPattern.exec(address.pathname)?.[2];
    if (id && !resumeId) await controlRequest(config, "/control/session/revoke", { id }, { start: false });
    return;
  }
  const response = await fetch(`${discovery.origin}/control/cancel`, { method: "POST", headers: { ...await controlHeaders(config), "content-type": "application/json" }, body: JSON.stringify({ ticket }), signal: AbortSignal.timeout(1000) });
  if (!response.ok) throw Object.assign(new Error("Launch cancellation could not be confirmed."), { code: "launch_cleanup_failed", status: response.status });
}
