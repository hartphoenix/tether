import { isViewPath } from "../shared/view-path";
import { versionAtLeast } from "./version";
import { RECOVERY_INVENTORY_LIMIT, RECOVERY_BATCH_SIZE, type RecoveryLookup, recoveryRoute, recoveryScript, type RecoveryView, type RecoverySurface, type RecoveryReport } from "./recovery";
import { diagnosticText } from "../shared/diagnostics";
import { refusedText } from "./routes/local-target";
import { createBrowserHost, type BrowserHostAdapter } from "./browser";
import type { HostAdapter, HostTarget, OpenLocalFileRequest, OpenViewRequest } from "./host-adapter";
import { PROTOCOL_VERSION, SERVICE_ID, type HostCapabilities } from "../shared/contracts";

// First verified release; build and commit are reference metadata, not gates.
export const MINIMUM_CMUX_VERSION = "0.64.22";
export const SUPPORTED_CMUX_BUILD = 102;
export const SUPPORTED_CMUX_COMMIT = "ddd4a01bc";
// Retained only to rediscover review panes created before document-derived titles.
export const TETHER_REVIEW_TAB_TITLE = "Tether Review";
export const TETHER_RECENTS_TAB_TITLE = "Recents";
// cmux has no chrome-state getter/setter. Retain creation provenance in the
// Folio URL fragment (never sent to the server) so later launches can reuse it.
const CHROMELESS_FOLIO_FRAGMENT = "#tether-chromeless";

export type CmuxCommandResult = { exitCode: number; stdout: string; stderr: string };
export type CmuxCommandRunner = (command: string[], env: NodeJS.ProcessEnv) => Promise<CmuxCommandResult>;
export type CmuxErrorCode =
  | "cmux_not_detected"
  | "unsupported_version"
  | "socket_unavailable"
  | "socket_unauthorized"
  | "invalid_response"
  | "invalid_target"
  | "message_refused"
  | "target_missing"
  | "placement_anchor_missing"
  | "ambiguous_review_pane"
  | "dock_unavailable"
  | "ambiguous_recents_surface"
  | "command_failed";

export class CmuxHostError extends Error {
  readonly name = "CmuxHostError";
  constructor(readonly code: CmuxErrorCode, message: string, readonly causeText?: string) {
    super(message);
  }
}

export type CmuxHostOptions = {
  env?: NodeJS.ProcessEnv;
  run?: CmuxCommandRunner;
  cmuxPath?: string;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  externalHost?: Pick<BrowserHostAdapter, "openExternal" | "revealFile">;
};

type CmuxSurface = { id?: unknown; type?: unknown; title?: unknown; url?: unknown; active?: unknown; selected?: unknown };
type CmuxPane = { id?: unknown; dock_scope?: unknown; active?: unknown; selected_surface_id?: unknown; surfaces?: unknown };
type CmuxWorkspace = { id?: unknown; panes?: unknown };
type CmuxWindow = { id?: unknown; workspaces?: unknown };
type CmuxTree = { windows?: unknown };
type CmuxIdentity = {
  caller?: unknown;
  focused?: unknown;
};
type CmuxBuild = { version: string; build: number | null; commit: string | null };
export type CmuxOpenResult = { launchConsumed: boolean };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const unavailableCapabilities: HostCapabilities = {
  embeddedBrowser: false,
  fileNavigatorHook: false,
  revealFile: true,
};

const availableCapabilities: HostCapabilities = {
  embeddedBrowser: true,
  fileNavigatorHook: false,
  revealFile: true,
};

function cmuxEnvironment(source: NodeJS.ProcessEnv, target?: HostTarget): NodeJS.ProcessEnv {
  const allowed = [
    "PATH", "TMPDIR", "LANG", "LC_ALL",
    "CMUX_SOCKET_PATH", "CMUX_SOCKET_CAPABILITY", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID",
  ];
  const env = Object.fromEntries(allowed.flatMap((name) => source[name] === undefined ? [] : [[name, source[name]!]]));
  if (target?.workspaceId) env.CMUX_WORKSPACE_ID = target.workspaceId;
  if (target?.surfaceId) env.CMUX_SURFACE_ID = target.surfaceId;
  return env;
}

async function runCmuxCommand(command: string[], env: NodeJS.ProcessEnv): Promise<CmuxCommandResult> {
  const child = Bun.spawn(command, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout ? new Response(child.stdout).text() : "",
    child.stderr ? new Response(child.stderr).text() : "",
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally { clearTimeout(timeout); }
}

function parseBuild(output: string): CmuxBuild | null {
  const match = /(?:^|\s)cmux\s+v?(\d+\.\d+\.\d+)(?:\s+\((\d+)\))?(?:\s+\[([0-9a-f]+)\])?(?:\s|$)/i.exec(output);
  if (!match) return null;
  return { version: match[1]!, build: match[2] ? Number(match[2]) : null, commit: match[3]?.toLowerCase() ?? null };
}

export function isSupportedCmuxVersion(version: unknown): version is string {
  return versionAtLeast(version, MINIMUM_CMUX_VERSION);
}

function supportedBuild(build: CmuxBuild | null): boolean {
  return isSupportedCmuxVersion(build?.version);
}

function stringField(value: unknown, name: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = (value as Record<string, unknown>)[name];
  return typeof candidate === "string" && candidate ? candidate : undefined;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? value as T[] : [];
}

function workspaceFromTree(tree: CmuxTree, workspaceId: string): CmuxWorkspace | undefined {
  return asArray<CmuxWindow>(tree.windows)
    .flatMap((window) => asArray<CmuxWorkspace>(window.workspaces))
    .find((workspace) => workspace.id === workspaceId);
}

function panes(workspace: CmuxWorkspace): CmuxPane[] {
  return asArray<CmuxPane>(workspace.panes);
}

function surfaces(pane: CmuxPane): CmuxSurface[] {
  return asArray<CmuxSurface>(pane.surfaces);
}

function safeLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function liveRecentsUrl(raw: unknown, launchUrl: string, daemonInstanceId: string): boolean {
  if (typeof raw !== "string") return false;
  try {
    const current = new URL(raw);
    return current.origin === new URL(launchUrl).origin && isViewPath(current.pathname, "recents") &&
      current.searchParams.size === 1 && current.searchParams.get("instance") === daemonInstanceId &&
      (!current.hash || current.hash === CHROMELESS_FOLIO_FRAGMENT);
  } catch { return false; }
}

function tetherRecentsUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || !safeLoopbackUrl(raw)) return false;
  try {
    const url = new URL(raw);
    return isViewPath(url.pathname, "recents") && url.searchParams.has("instance") &&
      (!url.hash || url.hash === CHROMELESS_FOLIO_FRAGMENT);
  } catch { return false; }
}

function liveTetherDocumentUrl(raw: unknown, launchUrl: string): boolean {
  if (typeof raw !== "string") return false;
  try {
    const current = new URL(raw);
    const documentPath = current.protocol === "https:" ? /^\/reader\/d\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/$/i.test(current.pathname) : isViewPath(current.pathname, "document");
    return current.origin === new URL(launchUrl).origin && documentPath && !current.hash;
  } catch { return false; }
}

function failureCode(result: CmuxCommandResult): CmuxErrorCode {
  const output = `${result.stderr}\n${result.stdout}`.toLowerCase();
  if (output.includes("dock placement is disabled") || output.includes("mode 'dock' is not available")) return "dock_unavailable";
  if (output.includes("operation not permitted") || output.includes("unauthorized") || output.includes("forbidden")) return "socket_unauthorized";
  if (output.includes("failed to connect") || output.includes("socket") && output.includes("not found")) return "socket_unavailable";
  if ((output.includes("workspace") || output.includes("window")) && output.includes("not found")) return "target_missing";
  if (output.includes("surface not found") || output.includes("no source surface")) return "placement_anchor_missing";
  return "command_failed";
}

function failureMessage(code: CmuxErrorCode, result: CmuxCommandResult): string {
  if (code === "dock_unavailable") return "The cmux Dock is unavailable. Enable the right-sidebar Dock beta feature, then retry.";
  if (code === "socket_unauthorized") return "cmux rejected socket access from this process.";
  if (code === "socket_unavailable") return "The cmux control socket is unavailable.";
  if (code === "target_missing") return "The originating cmux workspace is no longer available.";
  if (code === "placement_anchor_missing") return "The originating cmux surface is no longer available.";
  return result.stderr || result.stdout || `cmux exited with status ${result.exitCode}`;
}

/** Subcommand words only: never flags, IDs, URLs or scripts. */
function commandName(args: string[]): string {
  const words: string[] = [];
  for (let index = 0; index < args.length && words.length < 2; index++) {
    const arg = args[index]!;
    if (arg === "--id-format") { index++; continue; }
    if (arg.startsWith("-")) { if (words.length) break; continue; }
    if (!/^[a-z][a-z._-]*$/.test(arg)) break;
    words.push(arg);
  }
  return words.join(" ") || "cmux";
}

function requireUuid(value: string | undefined, field: string): string {
  if (!value || !uuidPattern.test(value)) throw new CmuxHostError("invalid_target", `A valid cmux ${field} is required.`);
  return value;
}

function requireResponseUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !uuidPattern.test(value)) {
    throw new CmuxHostError("invalid_response", `cmux returned an invalid ${field}.`);
  }
  return value;
}

/** cmux adapter using only structured CLI/socket responses. */
export class CmuxHostAdapter implements HostAdapter {
  private recoveryTail: Promise<unknown> = Promise.resolve();

  /** One host-owned stream per call; the bridge re-watches only while the same
   * cmux process holds its socket. Never retain event payloads. */
  async watchRecovery(onChange: () => void, signal: AbortSignal): Promise<void> {
    const child = Bun.spawn([this.cmuxPath, "events", "--category", "window", "--category", "workspace", "--category", "surface", "--category", "browser"], {
      env: cmuxEnvironment(this.env), stdin: "ignore", stdout: "pipe", stderr: "ignore",
    });
    const stop = () => { if (child.exitCode === null) child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    let pending = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of child.stdout) {
        pending += decoder.decode(chunk, { stream: true });
        if (pending.length > 64 * 1024) throw new Error("Host event frame exceeded its limit.");
        let boundary: number;
        while ((boundary = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, boundary); pending = pending.slice(boundary + 1);
          if (!line.trim()) continue;
          let event: { type?: unknown; name?: unknown };
          // One unreadable frame must not end the stream and, with it, the bridge.
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === "ack" || event.type === "event" && /^(window|workspace|surface|browser)\./.test(String(event.name))) onChange();
        }
      }
      if (!signal.aborted) throw new Error("Host event stream ended.");
    } finally {
      stop(); await child.exited;
      signal.removeEventListener("abort", stop);
    }
  }

  recoverViews(views: RecoveryView[] | RecoveryLookup, inspect = false, signal?: AbortSignal): Promise<RecoveryReport> {
    const operation = this.recoveryTail.catch(() => {}).then(() => this.recoverExistingViews(views, inspect, signal));
    this.recoveryTail = operation;
    return operation;
  }

  private async recoverExistingViews(input: RecoveryView[] | RecoveryLookup, inspect: boolean, signal: AbortSignal | undefined): Promise<RecoveryReport> {
    signal?.throwIfAborted();
    const deadline = Date.now() + 15_000;
    if (Array.isArray(input) && (input.length > RECOVERY_INVENTORY_LIMIT || input.some(view => recoveryRoute(view.url)?.id !== view.id))) throw new CmuxHostError("invalid_target", "Invalid recovery inventory.");
    const tree = await this.runJson<CmuxTree>(["--json", "--id-format", "uuids", "tree", "--all"], undefined, true);
    const candidates: RecoverySurface[] = [];
    for (const window of asArray<CmuxWindow>(tree.windows)) {
      for (const workspace of asArray<CmuxWorkspace>(window.workspaces)) {
        for (const surface of panes(workspace).flatMap(surfaces)) {
          if (surface.type !== "browser" || typeof surface.url !== "string" || !recoveryRoute(surface.url)) continue;
          candidates.push({ windowId: requireUuid(stringField(window, "id"), "window ID"), workspaceId: requireUuid(stringField(workspace, "id"), "workspace ID"), surfaceId: requireUuid(stringField(surface, "id"), "surface ID"), url: surface.url });
          if (candidates.length > 500) throw new CmuxHostError("invalid_response", "Too many browser views to recover safely.");
        }
      }
    }
    const counts = new Map<string, number>();
    for (const surface of candidates) { const id = recoveryRoute(surface.url)!.id; counts.set(id, (counts.get(id) ?? 0) + 1); }
    const views: RecoveryView[] = Array.isArray(input) ? input : [];
    if (typeof input === "function") {
      const keys = candidates.map(surface => recoveryRoute(surface.url)!).filter(route => counts.get(route.id) === 1);
      for (let offset = 0; offset < keys.length; offset += RECOVERY_BATCH_SIZE) {
        signal?.throwIfAborted();
        const batch = keys.slice(offset, offset + RECOVERY_BATCH_SIZE);
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let found: RecoveryView[];
        try {
          found = await Promise.race([input(batch), new Promise<RecoveryView[]>((_, reject) => {
            timer = setTimeout(() => reject(new CmuxHostError("command_failed", "Recovery lookup deadline expired.")), remaining);
          })]);
        } finally { clearTimeout(timer); }
        if (found.length > batch.length || found.some(view => !batch.some(key => key.id === view.id && key.kind === view.kind) || recoveryRoute(view.url)?.id !== view.id)) throw new CmuxHostError("invalid_response", "Invalid recovery lookup response.");
        views.push(...found);
      }
    }
    const report: RecoveryReport = { inspected: candidates.length, results: [] };
    for (const surface of candidates) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) { report.results.push({ surfaceId: surface.surfaceId, status: "skipped", reason: "recovery_deadline" }); continue; }
      const route = recoveryRoute(surface.url)!;
      const view = views.find(view => view.id === route.id && view.kind === route.kind);
      let reason = counts.get(route.id)! > 1 ? "duplicate_view" : !view ? "unknown_view" : "unknown_page";
      if (view && counts.get(route.id) === 1) {
        const destination = view.url + (new URL(surface.url).hash || "");
        try {
          const result = await this.runJson<{ value?: unknown }>(["--json", "--id-format", "uuids", "browser", "--surface", surface.surfaceId, "eval", recoveryScript(surface.url, destination, inspect)], surface);
          // Fail closed on unsupported CLI response formats.
          if (typeof result.value === "string") reason = result.value;
        } catch { reason = "probe_unavailable"; }
        // An eval failure is not proof of a native error page. It may be a
        // mounted editor whose probe failed; leave it untouched.

      }
      const known = ["eligible", "navigated", "navigation_pending", "mounted", "loading", "unknown_page", "authorization_required", "location_changed", "unknown_view", "duplicate_view", "probe_unavailable", "service_unavailable"];
      if (!known.includes(reason)) reason = "unknown_page";
      report.results.push({ surfaceId: surface.surfaceId, viewId: view?.id, status: reason === "navigated" ? "navigated" : reason === "eligible" ? "eligible" : "skipped", reason });
    }
    return report;
  }
  readonly id = "cmux" as const;
  private readonly env: NodeJS.ProcessEnv;
  private readonly run: CmuxCommandRunner;
  private readonly cmuxPath: string;
  private readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  private readonly externalHost: Pick<BrowserHostAdapter, "openExternal" | "revealFile">;
  private build: CmuxBuild | null = null;
  private capturedTarget: HostTarget | undefined;
  private readonly placementQueues = new Map<string, Promise<void>>();

  constructor(options: CmuxHostOptions = {}) {
    this.env = options.env ?? process.env;
    this.run = options.run ?? runCmuxCommand;
    this.cmuxPath = options.cmuxPath ?? this.env.CMUX_BUNDLED_CLI_PATH ?? Bun.which("cmux") ?? "/Applications/cmux.app/Contents/Resources/bin/cmux";
    this.fetch = options.fetch ?? globalThis.fetch;
    this.externalHost = options.externalHost ?? createBrowserHost();
  }

  async detect(): Promise<boolean> {
    if (!this.env.CMUX_WORKSPACE_ID || !this.env.CMUX_SURFACE_ID || !this.env.CMUX_SOCKET_PATH) return false;
    let result: CmuxCommandResult;
    try { result = await this.run([this.cmuxPath, "--version"], cmuxEnvironment(this.env)); }
    catch {
      this.build = null;
      this.capturedTarget = undefined;
      return false;
    }
    this.build = result.exitCode === 0 ? parseBuild(`${result.stdout} ${result.stderr}`) : null;
    if (!this.build) return false;
    try { this.capturedTarget = await this.captureTarget(); }
    catch { this.capturedTarget = undefined; }
    return true;
  }

  capabilities(): HostCapabilities {
    return supportedBuild(this.build) ? { ...availableCapabilities } : { ...unavailableCapabilities };
  }

  detectedVersion(): string | null { return this.build?.version ?? null; }
  detectedBuild(): number | null { return this.build?.build ?? null; }
  detectedCommit(): string | null { return this.build?.commit ?? null; }

  launchTarget(): HostTarget | undefined {
    return this.capturedTarget ? { ...this.capturedTarget } : undefined;
  }

  async captureTarget(): Promise<HostTarget> {
    if (!supportedBuild(this.build)) {
      throw new CmuxHostError("unsupported_version", this.unsupportedBuildMessage());
    }
    const identity = await this.runJson<CmuxIdentity>([
      "--json", "--id-format", "uuids", "identify",
      "--workspace", this.env.CMUX_WORKSPACE_ID!, "--surface", this.env.CMUX_SURFACE_ID!,
    ]);
    const caller = identity.caller;
    const windowId = requireUuid(stringField(caller, "window_id"), "window ID");
    const workspaceId = requireUuid(stringField(caller, "workspace_id"), "workspace ID");
    const surfaceId = requireUuid(stringField(caller, "surface_id"), "surface ID");
    return {
      ...this.targetIdentity(),
      windowId, workspaceId, surfaceId,
    };
  }

  /** Exercises the JSON contract placement depends on, not just reachability. */
  async probeContract(): Promise<void> {
    await this.probeSocket();
    await this.runJson(["--json", "--id-format", "uuids", "identify", "--no-caller"], undefined, true);
  }

  async probeSocket(): Promise<void> {
    let result: CmuxCommandResult;
    try { result = await this.run([this.cmuxPath, "ping"], cmuxEnvironment(this.env, this.capturedTarget)); }
    catch (error) {
      throw new CmuxHostError("cmux_not_detected", "The cmux executable could not be started.", error instanceof Error ? error.message : String(error));
    }
    if (result.exitCode !== 0) this.throwCommandFailure(result);
  }

  async openView(request: OpenViewRequest): Promise<CmuxOpenResult> {
    if (!supportedBuild(this.build)) {
      throw new CmuxHostError("unsupported_version", this.unsupportedBuildMessage());
    }
    if (!safeLoopbackUrl(request.url)) throw new CmuxHostError("invalid_target", "cmux placement accepts only loopback Tether URLs.");
    const target = this.validatedTarget(request.target ?? this.capturedTarget);
    if (request.kind === "recents") return this.serialized(target.workspaceId, () => this.openRecents(request, target));
    if (request.targetPolicy === "source-pane") {
      if (!request.sourceUrl) throw new CmuxHostError("invalid_target", "A source reader URL is required.");
      const source = await this.resolveReaderTarget(request.sourceUrl);
      return this.serialized(source.target.workspaceId, async () => {
        await this.openChromelessReviewSurface(request, source.target, source.paneId);
        return { launchConsumed: true };
      });
    }
    if (request.targetPolicy === "focused-workspace") {
      const effectiveTarget = await this.resolveFocusedDocumentTarget();
      return this.serialized(effectiveTarget.workspaceId, async () => {
        await this.openDocument(request, effectiveTarget, true);
        return { launchConsumed: true };
      });
    }
    return this.serialized(target.workspaceId, async () => {
      const effectiveTarget = await this.resolveCapturedDocumentTarget(request, target);
      const place = async (): Promise<CmuxOpenResult> => {
        await this.openDocument(request, effectiveTarget);
        return { launchConsumed: true };
      };
      return effectiveTarget.workspaceId === target.workspaceId ? place() : this.serialized(effectiveTarget.workspaceId, place);
    });
  }

  /**
   * Hand one Tether-built line to the agent in a surface as a cmux agent message (cmux ≥ 0.65.2).
   * cmux delivers it through the agent's own hooks and never types into the terminal, so it cannot
   * land in a draft. A refused send stores nothing; a send to a surface with no agent is withdrawn.
   */
  async sendAgentMessage(target: { workspaceId: string; surfaceId: string }, text: string): Promise<{ id: string }> {
    if (!supportedBuild(this.build)) throw new CmuxHostError("unsupported_version", this.unsupportedBuildMessage());
    if (![target.workspaceId, target.surfaceId].every(id => UUID_PATTERN.test(id))) throw new CmuxHostError("invalid_target", "A cmux workspace and surface are required.");
    const message = await this.runJson(["rpc", "agent.message.send", JSON.stringify({ target: target.surfaceId, body: text, from: "Tether" })], target);
    const id = typeof message.id === "string" ? message.id : "";
    const surface = typeof message.recipient_surface_id === "string" ? message.recipient_surface_id.toLowerCase() : "";
    if (!UUID_PATTERN.test(id) || surface !== target.surfaceId.toLowerCase() || message.recipient_has_agent !== true) {
      if (UUID_PATTERN.test(id)) await this.runVoid(["rpc", "agent.message.mark_read", JSON.stringify({ id })], target).catch(() => {});
      throw new CmuxHostError("invalid_response", "cmux did not queue the message for this surface's agent.");
    }
    return { id };
  }

  /** Bring an agent's terminal surface to the front, as «Go to agent chat» asks. */
  async focusAgentSurface(target: { workspaceId: string; surfaceId: string }): Promise<void> {
    if (!supportedBuild(this.build)) throw new CmuxHostError("unsupported_version", this.unsupportedBuildMessage());
    if (![target.workspaceId, target.surfaceId].every(id => UUID_PATTERN.test(id))) throw new CmuxHostError("invalid_target", "A cmux workspace and surface are required.");
    const tree = await this.runJson<CmuxTree>(["--json", "--id-format", "uuids", "tree", "--all"], undefined, true);
    const window = asArray<CmuxWindow>(tree.windows).find(item => asArray<CmuxWorkspace>(item.workspaces).some(workspace => stringField(workspace, "id")?.toLowerCase() === target.workspaceId.toLowerCase()));
    if (!window) throw new CmuxHostError("invalid_target", "cmux no longer shows the agent's workspace.");
    await this.focusSurface(target.surfaceId, { ...this.targetIdentity(), windowId: requireUuid(stringField(window, "id"), "window ID"), workspaceId: target.workspaceId });
  }

  /** cmux's screen-read state of an agent's prompt area (cmux ≥ 0.65.2): whether typing could disturb input. */
  async inputState(target: { workspaceId: string; surfaceId: string }): Promise<Record<string, unknown>> {
    if (!supportedBuild(this.build)) throw new CmuxHostError("unsupported_version", this.unsupportedBuildMessage());
    if (![target.workspaceId, target.surfaceId].every(id => UUID_PATTERN.test(id))) throw new CmuxHostError("invalid_target", "A cmux workspace and surface are required.");
    return this.runJson(["rpc", "surface.input_state", JSON.stringify({ workspace_id: target.workspaceId, surface_id: target.surfaceId })], target);
  }

  /**
   * Paste and submit one Tether-built line. A stranded draft is uncertain, never resent. `afterDraft` pastes it
   * after the unsent text already in the prompt, a space between, and submits both as one message.
   */
  async typeLine(target: { workspaceId: string; surfaceId: string }, text: string, options: { afterDraft?: boolean } = {}): Promise<void> {
    if (!supportedBuild(this.build)) throw new CmuxHostError("unsupported_version", this.unsupportedBuildMessage());
    if (![target.workspaceId, target.surfaceId].every(id => UUID_PATTERN.test(id))) throw new CmuxHostError("invalid_target", "A cmux workspace and surface are required.");
    if (!SAFE_LINE.test(text)) throw new CmuxHostError("invalid_target", "Only a Tether turn line can be typed.");
    const scope = ["--workspace", target.workspaceId, "--surface", target.surfaceId];
    // One agent-aware paste avoids Codex treating a rapid stream of keystrokes and Enter as
    // a paste burst. The bridge already checked for an empty idle prompt; cmux checks again.
    try { await this.runVoid(["paste", ...scope, "--submit", "--", options.afterDraft ? ` ${text}` : text], target); }
    catch (cause) { throw Object.assign(cause as Error, { typed: true }); }
    await Bun.sleep(300);
    try {
      const state = await this.inputState(target);
      if (state.state === "draft" && state.lifecycle === "idle") throw new CmuxHostError("command_failed", "cmux left the Tether turn line in the agent's prompt.");
    } catch (cause) { throw Object.assign(cause as Error, { typed: true }); }
  }

  async openLocalFile(request: OpenLocalFileRequest): Promise<void> {
    const source = await this.resolveReaderTarget(request.sourceUrl);
    // Let cmux choose its file viewer, focus policy, and file-type behavior.
    await this.runVoid(["open", request.path, "--workspace", source.target.workspaceId,
      "--window", source.target.windowId, "--surface", source.target.surfaceId], source.target);
  }

  private async resolveReaderTarget(sourceUrl: string): Promise<{
    target: HostTarget & { windowId: string; workspaceId: string; surfaceId: string }; paneId: string;
  }> {
    if (!safeLoopbackUrl(sourceUrl)) throw new CmuxHostError("invalid_target", "A local Tether reader URL is required.");
    const source = new URL(sourceUrl);
    const tree = await this.runJson<CmuxTree>(["--json", "--id-format", "uuids", "tree", "--all"], undefined, true);
    const matches: Array<{ target: HostTarget & { windowId: string; workspaceId: string; surfaceId: string }; paneId: string }> = [];
    for (const window of asArray<CmuxWindow>(tree.windows)) {
      for (const workspace of asArray<CmuxWorkspace>(window.workspaces)) {
        for (const pane of panes(workspace)) {
          for (const surface of surfaces(pane)) {
            if (surface.type !== "browser" || typeof surface.url !== "string") continue;
            let url: URL;
            try { url = new URL(surface.url); } catch { continue; }
            if (url.origin !== source.origin || url.pathname.replace(/\/$/, "") !== source.pathname.replace(/\/$/, "")) continue;
            matches.push({ target: {
              ...this.targetIdentity(),
              windowId: requireUuid(stringField(window, "id"), "window ID"),
              workspaceId: requireUuid(stringField(workspace, "id"), "workspace ID"),
              surfaceId: requireUuid(stringField(surface, "id"), "surface ID"),
            }, paneId: requireUuid(stringField(pane, "id"), "pane ID") });
          }
        }
      }
    }
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const identity = await this.runJson<CmuxIdentity>(["--json", "--id-format", "uuids", "identify", "--no-caller"], undefined, true);
      const focused = matches.find(({ target }) => target.surfaceId === stringField(identity.focused, "surface_id"));
      if (focused) return focused;
      throw new CmuxHostError("ambiguous_review_pane", "This reader is duplicated in cmux. Focus the source reader and retry.");
    }
    throw new CmuxHostError("placement_anchor_missing", "The source Tether reader is no longer available in cmux.");
  }

  async openExternal(pathOrUrl: string): Promise<void> {
    await this.externalHost.openExternal(pathOrUrl);
  }

  async revealFile(path: string): Promise<void> {
    await this.externalHost.revealFile(path);
  }

  private validatedTarget(target: HostTarget | undefined): HostTarget & { windowId: string; workspaceId: string; surfaceId: string } {
    if (!target || target.host !== "cmux") throw new CmuxHostError("invalid_target", "A captured cmux launch target is required.");
    if (!isSupportedCmuxVersion(target.version)) {
      throw new CmuxHostError("unsupported_version", `Tether requires cmux ${MINIMUM_CMUX_VERSION} or later; the target reports an unsupported version.`);
    }
    return {
      ...target,
      windowId: requireUuid(target.windowId, "window ID"),
      workspaceId: requireUuid(target.workspaceId, "workspace ID"),
      surfaceId: requireUuid(target.surfaceId, "surface ID"),
    };
  }

  private targetIdentity(): HostTarget {
    return {
      host: "cmux", version: this.build!.version,
      ...(this.build!.build === null ? {} : { build: String(this.build!.build) }),
      ...(this.build!.commit === null ? {} : { commit: this.build!.commit }),
    };
  }

  private unsupportedBuildMessage(): string {
    const detected = this.build
      ? `${this.build.version} build ${this.build.build ?? "unknown"} commit ${this.build.commit ?? "unknown"}`
      : "no compatible version";
    return `Tether requires cmux ${MINIMUM_CMUX_VERSION} or later; detected ${detected}.`;
  }

  private async serialized<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.placementQueues.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.placementQueues.set(workspaceId, queued);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.placementQueues.get(workspaceId) === queued) this.placementQueues.delete(workspaceId);
    }
  }

  private async openDocument(
    request: OpenViewRequest,
    target: HostTarget & { windowId: string; workspaceId: string; surfaceId: string },
    splitFromAnchor = false,
  ): Promise<void> {
    const tree = await this.tree(target);
    const workspace = workspaceFromTree(tree, target.workspaceId);
    if (!workspace || !this.workspaceHasSurface(workspace, target.surfaceId)) {
      throw new CmuxHostError("placement_anchor_missing", "The cmux placement anchor is no longer available.");
    }
    const reviewPanes = panes(workspace).filter((pane) => pane.dock_scope === undefined && surfaces(pane).some((surface) =>
      surface.type === "browser" && (surface.title === TETHER_REVIEW_TAB_TITLE || liveTetherDocumentUrl(surface.url, request.url))));
    if (reviewPanes.length > 1 && !splitFromAnchor) throw new CmuxHostError("ambiguous_review_pane", "Multiple Tether review panes were found in the target workspace.");

    if (reviewPanes.length) {
      const preferred = reviewPanes.find((pane) => surfaces(pane).some((surface) => surface.id === target.surfaceId))
        ?? reviewPanes.find((pane) => pane.active === true) ?? reviewPanes[0];
      const paneId = requireUuid(stringField(preferred, "id"), "pane ID");
      await this.openChromelessReviewSurface(request, target, paneId);
      return;
    }

    const anchorPane = panes(workspace).find((pane) => surfaces(pane).some((surface) => surface.id === target.surfaceId));
    const anchorPaneId = requireUuid(stringField(anchorPane, "id"), "anchor pane ID");
    await this.openChromelessReviewSurface(request, target, undefined, splitFromAnchor ? anchorPaneId : undefined);
  }

  private async openChromelessReviewSurface(
    request: OpenViewRequest,
    target: HostTarget & { windowId: string; workspaceId: string; surfaceId: string },
    reviewPaneId?: string,
    splitAnchorPaneId?: string,
  ): Promise<void> {
    const params = JSON.stringify({
      window_id: target.windowId,
      workspace_id: target.workspaceId,
      surface_id: target.surfaceId,
      focus: false,
      show_omnibar: false,
    });
    const created = await this.runJson<Record<string, unknown>>([
      "--json", "--id-format", "both", "rpc", "browser.open_split", params,
    ], target);
    const surfaceId = requireResponseUuid(created.surface_id, "surface ID");
    try {
      if (created.show_omnibar !== false || typeof created.created_split !== "boolean") {
        throw new CmuxHostError("invalid_response", "cmux did not confirm chromeless browser placement.");
      }
      const targetPaneId = requireResponseUuid(created.target_pane_id, "target pane ID");
      if (reviewPaneId && targetPaneId !== reviewPaneId) {
        const moved = await this.moveSurface(surfaceId, reviewPaneId, target);
        this.validatePlacementResult(moved, surfaceId, target, reviewPaneId);
      } else if (!reviewPaneId && !created.created_split) {
        if (splitAnchorPaneId && targetPaneId !== splitAnchorPaneId) {
          const moved = await this.moveSurface(surfaceId, splitAnchorPaneId, target);
          this.validatePlacementResult(moved, surfaceId, target, splitAnchorPaneId);
        }
        const split = await this.splitOffSurface(surfaceId, target);
        this.validatePlacementResult(split, surfaceId, target);
      }
      // cmux treats a focused about:blank surface as a new tab and forcibly
      // reveals its omnibar. Consume the launch URL before focusing so the
      // hidden-chrome creation state survives foreground activation.
      await this.navigateSurface(surfaceId, request.url, target);
      if (request.focus) {
        await this.focusSurface(surfaceId, target);
      }
    }
    catch (cause) {
      try { await this.closeSurface(surfaceId, target); }
      catch { /* preserve the placement or initialization failure after best-effort compensation */ }
      throw cause;
    }
  }

  private workspaceHasSurface(workspace: CmuxWorkspace, surfaceId: string): boolean {
    return panes(workspace).some((pane) => surfaces(pane).some((surface) => surface.id === surfaceId));
  }

  private async resolveCapturedDocumentTarget(
    request: OpenViewRequest,
    target: HostTarget & { windowId: string; workspaceId: string; surfaceId: string },
  ): Promise<HostTarget & { windowId: string; workspaceId: string; surfaceId: string }> {
    try {
      const workspace = workspaceFromTree(await this.tree(target), target.workspaceId);
      if (workspace && this.workspaceHasSurface(workspace, target.surfaceId)) return target;
    } catch (cause) {
      if (!(cause instanceof CmuxHostError) || cause.code !== "target_missing") throw cause;
    }
    if (!request.allowFocusedFallback) {
      throw new CmuxHostError("placement_anchor_missing", "The originating cmux surface is no longer available.");
    }
    const identity = await this.runJson<CmuxIdentity>(["--json", "--id-format", "uuids", "identify", "--no-caller"], undefined, true);
    const focused = identity.focused;
    return {
      ...this.targetIdentity(),
      windowId: requireUuid(stringField(focused, "window_id"), "focused window ID"),
      workspaceId: requireUuid(stringField(focused, "workspace_id"), "focused workspace ID"),
      surfaceId: requireUuid(stringField(focused, "surface_id"), "focused surface ID"),
    };
  }

  private async resolveFocusedDocumentTarget(): Promise<HostTarget & { windowId: string; workspaceId: string; surfaceId: string }> {
    const identity = await this.runJson<CmuxIdentity>(["--json", "--id-format", "uuids", "identify", "--no-caller"], undefined, true);
    const focused = identity.focused;
    const windowId = requireUuid(stringField(focused, "window_id"), "focused window ID");
    const workspaceId = requireUuid(stringField(focused, "workspace_id"), "focused workspace ID");
    const focusedSurfaceId = requireUuid(stringField(focused, "surface_id"), "focused surface ID");
    const target = {
      ...this.targetIdentity(),
      windowId,
      workspaceId,
      surfaceId: focusedSurfaceId,
    };
    const workspace = workspaceFromTree(await this.tree(target), workspaceId);
    if (!workspace) throw new CmuxHostError("target_missing", "The focused cmux workspace is no longer available.");
    const mainPanes = panes(workspace).filter((pane) => pane.dock_scope === undefined);
    const focusedMainPane = mainPanes.find((pane) => surfaces(pane).some((surface) => surface.id === focusedSurfaceId));
    const activeMainPanes = mainPanes.filter((pane) => pane.active === true);
    const anchorPane = focusedMainPane ?? (activeMainPanes.length === 1 ? activeMainPanes[0] : undefined) ?? (mainPanes.length === 1 ? mainPanes[0] : undefined);
    if (!anchorPane) throw new CmuxHostError("placement_anchor_missing", "The focused cmux workspace has no unambiguous active main pane.");
    const paneSurfaces = surfaces(anchorPane);
    const selectedSurfaceId = stringField(anchorPane, "selected_surface_id");
    const anchorSurface = paneSurfaces.find((surface) => surface.id === selectedSurfaceId)
      ?? paneSurfaces.find((surface) => surface.active === true || surface.selected === true)
      ?? (paneSurfaces.length === 1 ? paneSurfaces[0] : undefined);
    return { ...target, surfaceId: requireUuid(stringField(anchorSurface, "id"), "active main surface ID") };
  }

  private async openRecents(request: OpenViewRequest, target: HostTarget & { windowId: string; workspaceId: string; surfaceId: string }): Promise<CmuxOpenResult> {
    const daemonInstanceId = await this.daemonInstance(request.url);
    const workspace = workspaceFromTree(await this.tree(target), target.workspaceId);
    if (!workspace) throw new CmuxHostError("target_missing", "The originating cmux workspace is no longer available.");
    const candidates = panes(workspace)
      .filter((pane) => pane.dock_scope === "workspace" || pane.dock_scope === "global")
      .flatMap((pane) => surfaces(pane))
      .filter((surface) => surface.type === "browser" && (surface.title === TETHER_RECENTS_TAB_TITLE || tetherRecentsUrl(surface.url)));
    const liveMatches = candidates.filter((surface) => liveRecentsUrl(surface.url, request.url, daemonInstanceId));
    const matches = liveMatches.length === 1 ? liveMatches : candidates;
    if (matches.length > 1) throw new CmuxHostError("ambiguous_recents_surface", "Multiple Tether Recents surfaces were found in the cmux Dock.");

    let surfaceId: string;
    let launchConsumed = true;
    const chromelessDock = versionAtLeast(this.detectedVersion(), "0.64.24");
    const folioUrl = chromelessDock ? `${request.url}${CHROMELESS_FOLIO_FRAGMENT}` : request.url;
    if (matches.length === 1) {
      surfaceId = requireUuid(stringField(matches[0], "id"), "Dock surface ID");
      if (chromelessDock && !String(matches[0]?.url ?? "").endsWith(CHROMELESS_FOLIO_FRAGMENT)) {
        surfaceId = await this.replaceWithChromelessDockSurface(surfaceId, folioUrl, target);
      } else if (liveRecentsUrl(matches[0]?.url, request.url, daemonInstanceId)) launchConsumed = false;
      else await this.navigateSurface(surfaceId, folioUrl, target);
    } else {
      const created = await this.runJson<Record<string, unknown>>([
        "--json", "--id-format", "both", "new-surface", "--type", "browser", "--placement", "dock",
        "--workspace", target.workspaceId, "--window", target.windowId, "--focus", "false",
      ], target);
      surfaceId = requireUuid(stringField(created, "dock_surface_id"), "Dock surface ID");
      if (chromelessDock) {
        const placeholderId = surfaceId;
        try { surfaceId = await this.replaceWithChromelessDockSurface(placeholderId, folioUrl, target); }
        catch (cause) {
          try { await this.closeSurface(placeholderId, target); }
          catch { /* preserve creation failure */ }
          throw cause;
        }
      } else await this.initializeCreatedDockSurface(surfaceId, request.url, target);
    }

    if (request.focus) {
      await this.runVoid(["--json", "--id-format", "both", "right-sidebar", "set", "dock", "--workspace", target.workspaceId, "--window", target.windowId, "--no-focus"], target);
      await this.runJson(["--json", "--id-format", "both", "focus-panel", "--panel", surfaceId, "--workspace", target.workspaceId, "--window", target.windowId], target);
    }
    return { launchConsumed };
  }

  private async replaceWithChromelessDockSurface(
    previousId: string,
    url: string,
    target: HostTarget & { windowId: string; workspaceId: string },
  ): Promise<string> {
    const created = await this.runJson<Record<string, unknown>>([
      "--json", "--id-format", "both", "rpc", "browser.open_split", JSON.stringify({
        window_id: target.windowId,
        surface_id: previousId,
        focus: false,
        show_omnibar: false,
      }),
    ], target);
    const surfaceId = requireResponseUuid(created.surface_id, "Dock surface ID");
    try {
      if (created.show_omnibar !== false || created.window_id !== target.windowId || typeof created.created_split !== "boolean") {
        throw new CmuxHostError("invalid_response", "cmux did not confirm chromeless Dock placement.");
      }
      // Initialize before retiring the old view or focusing about:blank, which
      // cmux treats as a new tab and reveals the omnibar for.
      await this.navigateSurface(surfaceId, url, target);
      await this.closeSurface(previousId, target);
      return surfaceId;
    } catch (cause) {
      try { await this.closeSurface(surfaceId, target); }
      catch { /* preserve the failure; the previous Folio remains available */ }
      throw cause;
    }
  }

  private async initializeCreatedDockSurface(surfaceId: string, url: string, target: HostTarget & { windowId: string; workspaceId: string }): Promise<void> {
    try { await this.navigateSurface(surfaceId, url, target); }
    catch (cause) {
      try { await this.closeSurface(surfaceId, target); }
      catch { /* preserve the navigation failure after best-effort compensation */ }
      throw cause;
    }
  }

  private navigateSurface(surfaceId: string, url: string, target: HostTarget): Promise<Record<string, unknown>> {
    return this.runJson(["--json", "--id-format", "both", "browser", "--surface", surfaceId, "navigate", url], target);
  }

  private moveSurface(surfaceId: string, paneId: string, target: HostTarget & { windowId: string; workspaceId: string }): Promise<Record<string, unknown>> {
    return this.runJson([
      "--json", "--id-format", "both", "move-surface", "--surface", surfaceId,
      "--pane", paneId, "--workspace", target.workspaceId, "--window", target.windowId,
      "--focus", "false",
    ], target);
  }

  private splitOffSurface(surfaceId: string, target: HostTarget & { windowId: string; workspaceId: string }): Promise<Record<string, unknown>> {
    return this.runJson([
      "--json", "--id-format", "both", "split-off", "--surface", surfaceId, "right",
      "--workspace", target.workspaceId, "--window", target.windowId, "--focus", "false",
    ], target);
  }

  private validatePlacementResult(
    result: Record<string, unknown>,
    surfaceId: string,
    target: HostTarget & { windowId: string; workspaceId: string },
    expectedPaneId?: string,
  ): void {
    const windowId = requireResponseUuid(result.window_id, "placed window ID");
    const workspaceId = requireResponseUuid(result.workspace_id, "placed workspace ID");
    const movedSurfaceId = requireResponseUuid(result.surface_id, "placed surface ID");
    const paneId = requireResponseUuid(result.pane_id, "placed pane ID");
    if (windowId !== target.windowId || workspaceId !== target.workspaceId || movedSurfaceId !== surfaceId || (expectedPaneId && paneId !== expectedPaneId)) {
      throw new CmuxHostError("invalid_response", "cmux returned mismatched browser placement handles.");
    }
  }

  private focusSurface(surfaceId: string, target: HostTarget & { windowId: string; workspaceId: string }): Promise<Record<string, unknown>> {
    return this.runJson([
      "--json", "--id-format", "both", "focus-panel", "--panel", surfaceId,
      "--workspace", target.workspaceId, "--window", target.windowId,
    ], target);
  }

  private closeSurface(surfaceId: string, target: HostTarget & { windowId: string; workspaceId: string }): Promise<Record<string, unknown>> {
    return this.runJson(["--json", "--id-format", "both", "close-surface", "--surface", surfaceId, "--workspace", target.workspaceId, "--window", target.windowId], target);
  }

  private async daemonInstance(launchUrl: string): Promise<string> {
    const health = new URL("/health", launchUrl);
    try {
      const response = await this.fetch(health.toString(), { signal: AbortSignal.timeout(2_000) });
      if (!response.ok) throw new Error(`health returned ${response.status}`);
      const value = await response.json() as { service?: unknown; protocol?: unknown; instanceId?: unknown };
      if (value.service !== SERVICE_ID || value.protocol !== PROTOCOL_VERSION || typeof value.instanceId !== "string" || !value.instanceId || value.instanceId.includes("]")) {
        throw new Error("invalid health response");
      }
      return value.instanceId;
    } catch (cause) {
      throw new CmuxHostError("invalid_response", "The Tether daemon could not validate the retained Recents session.", cause instanceof Error ? cause.message : String(cause));
    }
  }

  private async tree(target: HostTarget & { windowId: string; workspaceId: string }): Promise<CmuxTree> {
    return this.runJson<CmuxTree>([
      "--json", "--id-format", "uuids", "tree", "--workspace", target.workspaceId, "--window", target.windowId,
    ], target);
  }

  private async runJson<T = Record<string, unknown>>(args: string[], target?: HostTarget, omitContext = false): Promise<T> {
    const result = await this.runCommand(args, target, omitContext);
    let shape = "empty";
    if (result.stdout) {
      try {
        const parsed = JSON.parse(result.stdout) as T;
        if (parsed && typeof parsed === "object") return parsed;
        shape = "json_non_object";
      } catch { shape = "text"; }
    }
    const operation = commandName(args);
    throw Object.assign(new CmuxHostError("invalid_response", `cmux returned an unexpected response to \`${operation}\`.`), {
      details: { operation, exitCode: result.exitCode, stdoutShape: shape, stdoutBytes: result.stdout.length,
        ...(result.stdout ? { stdoutExcerpt: this.excerpt(result.stdout) } : {}), ...(result.stderr ? { stderrExcerpt: this.excerpt(result.stderr) } : {}) },
    });
  }

  /** Bounded, redacted diagnostic text. The capability is removed explicitly. */
  private excerpt(text: string): string {
    const capability = this.env.CMUX_SOCKET_CAPABILITY;
    const scrubbed = capability ? text.split(capability).join("[redacted]") : text;
    return diagnosticText(scrubbed.slice(0, 200));
  }

  private async runVoid(args: string[], target?: HostTarget, omitContext = false): Promise<void> {
    await this.runCommand(args, target, omitContext);
  }

  private async runCommand(args: string[], target?: HostTarget, omitContext = false): Promise<CmuxCommandResult> {
    let result: CmuxCommandResult;
    const environment = cmuxEnvironment(this.env, target);
    if (omitContext) {
      delete environment.CMUX_WORKSPACE_ID;
      delete environment.CMUX_SURFACE_ID;
    }
    try { result = await this.run([this.cmuxPath, ...args], environment); }
    catch (error) {
      const refused = refusedText(error, "cmux");
      if (refused) throw new CmuxHostError("message_refused", refused);
      throw new CmuxHostError("cmux_not_detected", "The cmux executable could not be started.", error instanceof Error ? error.message : String(error));
    }
    if (result.exitCode !== 0) this.throwCommandFailure(result);
    return result;
  }

  private throwCommandFailure(result: CmuxCommandResult): never {
    const code = failureCode(result);
    throw Object.assign(new CmuxHostError(code, diagnosticText(failureMessage(code, result)), diagnosticText(result.stderr || result.stdout)), { exitCode: result.exitCode });
  }
}

export const createCmuxHost = (options: CmuxHostOptions = {}): CmuxHostAdapter => new CmuxHostAdapter(options);

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Typed into a terminal, so inert there: no newline, quoting, expansion, redirection, globbing, escapes or control characters. */
const SAFE_LINE = /^[A-Za-z0-9][A-Za-z0-9 :.-]{0,399}$/;

/**
 * Whether cmux's input state shows an idle agent at an empty prompt with nothing open. Anything
 * else, including an unrecognized prompt, refuses, so the press waits for pull instead of typing.
 */
export function promptAcceptsTyping(state: Record<string, unknown>, options: { afterDraft?: boolean } = {}): { ok: true } | { ok: false; reason: string } {
  if (state.agent !== true || state.terminal !== true) return { ok: false, reason: "cmux does not show an agent in this terminal" };
  if (state.waiting_on_human !== false || state.blocks_typing !== false || state.state === "dialog") return { ok: false, reason: "the agent is waiting on a dialog" };
  // A Go the person asked to send with the unsent text types after it.
  if (state.state !== "empty" && !(options.afterDraft && state.state === "draft")) return { ok: false, reason: state.state === "draft" ? "the agent's prompt holds a draft" : "cmux does not recognize the agent's prompt" };
  if (state.lifecycle !== "idle") return { ok: false, reason: "the agent is not idle" };
  return { ok: true };
}

/** Only a known draft or dialog is reported to readers; raw prompt text never leaves cmux. */
export function observedInputBlocker(state: Record<string, unknown>): "draft" | "dialog" | undefined {
  if (state.agent !== true || state.terminal !== true) return undefined;
  if (state.state === "dialog" || state.waiting_on_human === true) return "dialog";
  if (state.state === "draft" && typeof state.draft_length === "number" && state.draft_length > 0) return "draft";
  return undefined;
}

export default CmuxHostAdapter;
