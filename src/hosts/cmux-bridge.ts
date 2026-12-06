import { acquireFileLock } from "../documents/path-lock";
import { errorDetails } from "../shared/diagnostics";
import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { readControlToken, readDiscovery, type TetherConfig } from "../server/config";
import { checkAccounts } from "../server/account-check";
import { runtimeEntry } from "../runtime-paths";
import type { OpenLocalFileRequest, OpenViewRequest, OpenViewResult } from "./host-adapter";
import { DeliveryError } from "./routes/local";
import {
  createCmuxHost,
  isSupportedCmuxVersion,
  MINIMUM_CMUX_VERSION,
} from "./cmux";

const LOOPBACK = "127.0.0.1";
// `current` survives updates; the release directory itself does not.
const relaunchPath = process.env.TETHER_INSTALL_ROOT ? resolve(process.env.TETHER_INSTALL_ROOT, "../../current/tether") : runtimeEntry("cli");
/** Pages parse this exact shape (src/web/relaunch-notice.ts) to offer a copy button. */
export const cmuxReconnectMessage = (command: string) => `Tether lost its connection to cmux. To reconnect, run this in any cmux terminal: \`${command}\``;
const RELAUNCH = cmuxReconnectMessage(`'${relaunchPath.replace(/'/g, "'\\''")}' cmux attach`);

export type CmuxBridgeRecord = {
  pid: number;
  origin: string;
  instanceId: string;
  daemonInstanceId: string;
  cmuxVersion: string;
  cmuxBuild: number | null;
  cmuxCommit: string | null;
  cmuxSocketFingerprint: string;
  startedAt: string;
};

export type CmuxBridgeStatus = {
  recovery?: { passes: number; report?: import("./recovery").RecoveryReport; error?: { code: string } };
  running: boolean;
  callbackPlacementReady: boolean;
  instanceId?: string;
  daemonInstanceId?: string;
  cmuxVersion?: string;
  cmuxBuild?: number | null;
  cmuxCommit?: string | null;
  cmuxSocketFingerprint?: string;
  startedAt?: string;
  issue?: { code: string; message: string };
};

export class CmuxBridgeError extends Error {
  constructor(readonly code: string, message: string, readonly status = 503, readonly details?: unknown) {
    super(message);
    this.name = "CmuxBridgeError";
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

async function requireSupportedCmux(env: NodeJS.ProcessEnv): Promise<Pick<CmuxBridgeRecord, "cmuxVersion" | "cmuxBuild" | "cmuxCommit">> {
  const bundled = env.CMUX_BUNDLED_CLI_PATH;
  const fromPath = env.PATH?.split(delimiter).map((directory) => join(directory, "cmux")).find(existsSync);
  const host = createCmuxHost({ env, cmuxPath: bundled || fromPath || "/Applications/cmux.app/Contents/Resources/bin/cmux" });
  const detected = await host.detect();
  const actual = `${host.detectedVersion() ?? "unknown"} build ${host.detectedBuild() ?? "unknown"} commit ${host.detectedCommit() ?? "unknown"}`;
  if (!detected || !isSupportedCmuxVersion(host.detectedVersion())) {
    throw new CmuxBridgeError(
      "unsupported_version",
      `Tether callbacks require cmux ${MINIMUM_CMUX_VERSION} or later; detected ${actual}.`,
      400,
    );
  }
  await host.probeContract();
  return { cmuxVersion: host.detectedVersion()!, cmuxBuild: host.detectedBuild(), cmuxCommit: host.detectedCommit() };
}

/** Identifies one cmux socket incarnation: a relaunched cmux recreates the
 * socket, so a bridge attached to the previous process no longer matches. */
export function fingerprintCmuxSocket(path: string): string {
  const hash = createHash("sha256").update(resolve(path));
  try { const info = statSync(path); hash.update(`\0${info.dev}:${info.ino}:${info.birthtimeMs}`); } catch { /* socket not present */ }
  return hash.digest("hex");
}

async function acquireBridgeLock(config: TetherConfig): Promise<{ release: () => Promise<void> } | null> {
  try { return await acquireFileLock(`${config.cmuxBridgePath}.lock`); }
  catch (cause) { if ((cause as { code?: string }).code === "writer_busy") return null; throw cause; }
}

function validRecord(value: Partial<CmuxBridgeRecord>): value is CmuxBridgeRecord {
  if (!Number.isSafeInteger(value.pid) || !value.pid || value.pid < 1 || !alive(value.pid) ||
    typeof value.origin !== "string" || typeof value.instanceId !== "string" || !value.instanceId ||
    typeof value.daemonInstanceId !== "string" || !value.daemonInstanceId ||
    !isSupportedCmuxVersion(value.cmuxVersion) ||
    (value.cmuxBuild !== null && (!Number.isSafeInteger(value.cmuxBuild) || value.cmuxBuild! < 0)) ||
    (value.cmuxCommit !== null && (typeof value.cmuxCommit !== "string" || !/^[0-9a-f]+$/.test(value.cmuxCommit))) ||
    typeof value.cmuxSocketFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(value.cmuxSocketFingerprint) ||
    typeof value.startedAt !== "string") return false;
  try {
    const origin = new URL(value.origin);
    return origin.protocol === "http:" && origin.hostname === LOOPBACK && Boolean(origin.port) &&
      !origin.username && !origin.password && origin.pathname === "/" && !origin.search && !origin.hash;
  } catch { return false; }
}

export async function readCmuxBridge(config: TetherConfig): Promise<CmuxBridgeRecord | null> {
  try {
    const value = JSON.parse(await readFile(config.cmuxBridgePath, "utf8")) as Partial<CmuxBridgeRecord>;
    return validRecord(value) ? value : null;
  } catch { return null; }
}

export async function writeCmuxBridge(config: TetherConfig, value: CmuxBridgeRecord): Promise<void> {
  const temporary = `${config.cmuxBridgePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await chmod(temporary, 0o600).catch(() => {});
  await rename(temporary, config.cmuxBridgePath);
  await chmod(config.cmuxBridgePath, 0o600).catch(() => {});
}

export async function removeCmuxBridge(config: TetherConfig, instanceId?: string): Promise<void> {
  if (instanceId) {
    const current = await readCmuxBridge(config);
    if (current && current.instanceId !== instanceId) return;
  }
  await unlink(config.cmuxBridgePath).catch(() => {});
}

async function bridgeRequest(config: TetherConfig, pathname: string, body?: unknown): Promise<Response> {
  // On macOS the bridge identifies this account by the account check; only Linux sends the control token.
  const checked = checkAccounts().status === "checked";
  const [record, token] = await Promise.all([readCmuxBridge(config), checked ? null : readControlToken(config)]);
  if (!record || (!checked && !token)) throw new CmuxBridgeError("bridge_relaunch_required", RELAUNCH);
  try {
    return await fetch(`${record.origin}${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(2_000),
    });
  } catch (cause) {
    throw new CmuxBridgeError("bridge_relaunch_required", RELAUNCH, 503, errorDetails(cause));
  }
}

async function bridgeIssue(response: Response, fallback: string): Promise<CmuxBridgeError> {
  try {
    const payload = await response.json() as { error?: { code?: unknown; message?: unknown; details?: unknown } };
    return new CmuxBridgeError(
      typeof payload.error?.code === "string" ? payload.error.code : "cmux_open_failed",
      payload.error?.code === "bridge_relaunch_required" ? RELAUNCH : typeof payload.error?.message === "string" ? payload.error.message : fallback,
      response.status,
      payload.error?.details,
    );
  } catch { return new CmuxBridgeError("cmux_open_failed", fallback, response.status); }
}

export async function cmuxBridgeHealthy(config: TetherConfig, expectedDaemonInstanceId?: string, expectedSocketFingerprint?: string): Promise<boolean> {
  try {
    const response = await bridgeRequest(config, "/health");
    if (!response.ok) return false;
    const [record, discovery] = await Promise.all([readCmuxBridge(config), readDiscovery(config)]);
    if (!discovery || !record || record.daemonInstanceId !== discovery.instanceId) return false;
    if (expectedDaemonInstanceId && record.daemonInstanceId !== expectedDaemonInstanceId) return false;
    if (expectedSocketFingerprint && record.cmuxSocketFingerprint !== expectedSocketFingerprint) return false;
    const value = await response.json() as Record<string, unknown>;
    return value.service === "tether-cmux-bridge" && value.instanceId === record.instanceId &&
      value.daemonInstanceId === record.daemonInstanceId && value.cmuxVersion === record.cmuxVersion &&
      value.cmuxBuild === record.cmuxBuild && value.cmuxCommit === record.cmuxCommit &&
      value.cmuxSocketFingerprint === record.cmuxSocketFingerprint && value.cmuxReady === true;
  } catch { return false; }
}

export async function cmuxBridgeStatus(config: TetherConfig): Promise<CmuxBridgeStatus> {
  // Health may complete a prepared restart handoff and publish a new binding.
  await cmuxBridgeHealthy(config);
  const record = await readCmuxBridge(config);
  if (!record) return {
    running: false,
    callbackPlacementReady: false,
    issue: { code: "bridge_relaunch_required", message: RELAUNCH },
  };
  const base = {
    running: true,
    instanceId: record.instanceId,
    daemonInstanceId: record.daemonInstanceId,
    cmuxVersion: record.cmuxVersion,
    cmuxBuild: record.cmuxBuild,
    cmuxCommit: record.cmuxCommit,
    cmuxSocketFingerprint: record.cmuxSocketFingerprint,
    startedAt: record.startedAt,
  };
  try {
    const discovery = await readDiscovery(config);
    if (!discovery || discovery.instanceId !== record.daemonInstanceId) {
      return { ...base, callbackPlacementReady: false, issue: { code: "bridge_relaunch_required", message: RELAUNCH } };
    }
    const response = await bridgeRequest(config, "/health");
    const payload = await response.json() as {
      service?: unknown;
      instanceId?: unknown;
      daemonInstanceId?: unknown;
      cmuxVersion?: unknown;
      cmuxBuild?: unknown;
      cmuxCommit?: unknown;
      cmuxSocketFingerprint?: unknown;
      cmuxReady?: unknown;
      recovery?: CmuxBridgeStatus["recovery"];
      error?: { code?: unknown; message?: unknown };
    };
    if (response.ok && payload.cmuxReady === true && payload.service === "tether-cmux-bridge" &&
      payload.instanceId === record.instanceId && payload.daemonInstanceId === record.daemonInstanceId &&
      payload.cmuxVersion === record.cmuxVersion && payload.cmuxBuild === record.cmuxBuild && payload.cmuxCommit === record.cmuxCommit &&
      payload.cmuxSocketFingerprint === record.cmuxSocketFingerprint) return { ...base, callbackPlacementReady: true, ...(payload.recovery ? { recovery: payload.recovery } : {}) };
    return {
      ...base,
      callbackPlacementReady: false,
      issue: {
        code: typeof payload.error?.code === "string" ? payload.error.code : "bridge_relaunch_required",
        message: typeof payload.error?.message === "string" ? payload.error.message : RELAUNCH,
      },
    };
  } catch (cause) {
    return {
      ...base,
      callbackPlacementReady: false,
      issue: { code: cause instanceof CmuxBridgeError ? cause.code : "bridge_relaunch_required", message: cause instanceof Error ? cause.message : RELAUNCH },
    };
  }
}

export async function openThroughCmuxBridge(config: TetherConfig, request: OpenViewRequest): Promise<OpenViewResult> {
  // Document metadata belongs to adapters such as Paseo, not the cmux wire contract.
  const { url, kind, focus, allowFocusedFallback, targetPolicy, sourceUrl, target } = request;
  const response = await bridgeRequest(config, "/open", { url, kind, focus, allowFocusedFallback, targetPolicy, sourceUrl, target });
  if (!response.ok) throw await bridgeIssue(response, RELAUNCH);
  try {
    const payload = await response.json() as { opened?: unknown; launchConsumed?: unknown };
    if (payload.opened === true && typeof payload.launchConsumed === "boolean") {
      return { launchConsumed: payload.launchConsumed };
    }
  } catch { /* reported below */ }
  throw new CmuxBridgeError("invalid_response", "The cmux bridge returned an invalid open result.", 502);
}

export async function openLocalFileThroughCmuxBridge(config: TetherConfig, request: OpenLocalFileRequest): Promise<void> {
  const response = await bridgeRequest(config, "/open-local-file", request);
  if (!response.ok) throw await bridgeIssue(response, RELAUNCH);
  const payload = await response.json() as { opened?: unknown };
  if (payload.opened !== true) throw new CmuxBridgeError("invalid_response", "The cmux bridge returned an invalid file-open result.", 502);
}

/** Hand the bridge a daemon-issued ticket for one Go press; it redeems the text and surface itself. */
export async function sendThroughCmuxBridge(config: TetherConfig, ticket: string): Promise<void> {
  const response = await bridgeRequest(config, "/send", { ticket });
  if (!response.ok) {
    let payload: { error?: { code?: unknown; message?: unknown; typingStarted?: unknown } } = {};
    try { payload = await response.json() as typeof payload; } catch { /* reported below */ }
    throw new DeliveryError(typeof payload.error?.message === "string" ? payload.error.message : "The cmux bridge did not deliver the press.", payload.error?.typingStarted === true, payload.error?.code === "message_refused");
  }
  const payload = await response.json() as { sent?: unknown };
  if (payload.sent !== true) throw new DeliveryError("The cmux bridge returned an invalid send result.", true);
}

/** A bounded observation, returning only a blocker category. Draft content stays in cmux. */
export async function cmuxInputBlocker(config: TetherConfig, target: { workspaceId: string; surfaceId: string }): Promise<"draft" | "dialog" | undefined> {
  const response = await bridgeRequest(config, "/input-state", target);
  if (!response.ok) throw await bridgeIssue(response, "Could not inspect the agent input.");
  const payload = await response.json() as { blocker?: unknown };
  if (payload.blocker === "draft" || payload.blocker === "dialog") return payload.blocker;
  if (payload.blocker === null) return undefined;
  throw new CmuxBridgeError("invalid_response", "The cmux bridge returned an invalid input state.", 502);
}

/** Bring an agent's cmux surface to the front. */
export async function focusCmuxSurface(config: TetherConfig, target: { workspaceId: string; surfaceId: string }): Promise<void> {
  const response = await bridgeRequest(config, "/focus", target);
  if (!response.ok) throw await bridgeIssue(response, "Could not show the agent's terminal.");
}

export async function stopCmuxBridge(config: TetherConfig): Promise<void> {
  const current = await readCmuxBridge(config);
  if (!current) return;
  try { await bridgeRequest(config, "/stop", {}); } catch { /* already stopped */ }
  for (let index = 0; index < 40; index += 1) {
    const remaining = await readCmuxBridge(config);
    if (!remaining || remaining.instanceId !== current.instanceId) return;
    await Bun.sleep(25);
  }
  throw new CmuxBridgeError("bridge_stop_failed", "The previous cmux bridge did not stop.");
}

/** Keep a working bridge across a service restart; stop one that fails its
 * health check so the next cmux terminal attaches a fresh one. Never blocks restart. */
export async function prepareCmuxBridgeRestart(config: TetherConfig, daemonInstanceId: string): Promise<void> {
  const record = await readCmuxBridge(config);
  if (!record || record.daemonInstanceId !== daemonInstanceId) return;
  const prepared = await bridgeRequest(config, "/prepare-restart", { daemonInstanceId }).then(response => response.ok, () => false);
  if (!prepared) await stopCmuxBridge(config).catch(() => {});
}

export async function waitForCmuxBridge(config: TetherConfig, daemonInstanceId: string, socketFingerprint: string, attempts = 100): Promise<CmuxBridgeRecord> {
  for (let index = 0; index < attempts; index += 1) {
    const record = await readCmuxBridge(config);
    if (record?.daemonInstanceId === daemonInstanceId && record.cmuxSocketFingerprint === socketFingerprint &&
      await cmuxBridgeHealthy(config, daemonInstanceId, socketFingerprint)) return record;
    await Bun.sleep(50);
  }
  throw new CmuxBridgeError("bridge_start_failed", "cmux bridge did not become ready. Relaunch Tether from a cmux terminal.");
}

export async function startCmuxBridge(
  config: TetherConfig,
  env = process.env,
  options: { wait?: boolean; cmuxVersion?: string; cmuxBuild?: number | null; cmuxCommit?: string | null } = {},
): Promise<CmuxBridgeRecord | null> {
  if (!env.CMUX_SOCKET_PATH || !env.CMUX_SOCKET_CAPABILITY) {
    throw new CmuxBridgeError("bridge_bootstrap_unsupported", "cmux bridge requires the signed socket capability from a cmux terminal.");
  }
  const identity = await requireSupportedCmux(env);
  const socketFingerprint = fingerprintCmuxSocket(env.CMUX_SOCKET_PATH);
  const discovery = await readDiscovery(config);
  if (!discovery) throw new CmuxBridgeError("daemon_unavailable", "The Tether daemon must be running before the cmux bridge starts.");
  const lock = await acquireBridgeLock(config);
  if (!lock) return options.wait === false ? null : waitForCmuxBridge(config, discovery.instanceId, socketFingerprint);
  try {
    const existing = await readCmuxBridge(config);
    // Reuse only a bridge for this cmux process that passes the contract probe.
    if (existing?.cmuxSocketFingerprint === socketFingerprint &&
      await cmuxBridgeHealthy(config, discovery.instanceId, socketFingerprint)) return await readCmuxBridge(config);
    await stopCmuxBridge(config);
    const childEnv: NodeJS.ProcessEnv = {
      PATH: env.PATH,
      TMPDIR: env.TMPDIR,
      LANG: env.LANG,
      LC_ALL: env.LC_ALL,
      CMUX_SOCKET_PATH: env.CMUX_SOCKET_PATH,
      CMUX_SOCKET_CAPABILITY: env.CMUX_SOCKET_CAPABILITY,
      CMUX_BUNDLED_CLI_PATH: env.CMUX_BUNDLED_CLI_PATH,
      CMUX_WORKSPACE_ID: env.CMUX_WORKSPACE_ID,
      CMUX_SURFACE_ID: env.CMUX_SURFACE_ID,
      TETHER_CMUX_VERSION: identity.cmuxVersion,
      TETHER_CMUX_BUILD: identity.cmuxBuild === null ? "" : String(identity.cmuxBuild),
      TETHER_CMUX_COMMIT: identity.cmuxCommit ?? "",
      TETHER_CMUX_SOCKET_FINGERPRINT: socketFingerprint,
      TETHER_DAEMON_INSTANCE_ID: discovery.instanceId,
      TETHER_DAEMON_ORIGIN: discovery.origin,
      TETHER_PROFILE: config.profile,
      TETHER_RUNTIME_DIR: config.runtimeDir,
      TETHER_CONFIG_DIR: config.configDir,
      TETHER_INSTALL_ROOT: env.TETHER_INSTALL_ROOT,
    };
    // cmux 0.64.22 signs a capability into each terminal specifically so an
    // inherited child remains authorized after detachment and reparenting.
    // Keep that broad cmux authority only in this narrow bridge's environment.
    const child = Bun.spawn([process.execPath, "--no-env-file", runtimeEntry("cmux-bridge")], {
      env: childEnv,
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      // Ownership lasts until readiness; even fire-and-forget callers cannot
      // abandon a child that might publish after startup exclusion is released.
      const record = await waitForCmuxBridge(config, discovery.instanceId, socketFingerprint);
      child.unref();
      return record;
    } catch (cause) {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      throw cause;
    }
  } finally { await lock.release(); }
}
