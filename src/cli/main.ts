#!/usr/bin/env -S bun --no-env-file
import { isSessionIdentity, sessionHost } from "../server/local-turns";
import { readRemoteBinding } from "../remote/binding";
import { remoteSetup, remoteAddress, remoteControl } from "./remote";
import { readSharedCredential, sharedRequest } from "../remote/shared-client";
import type { ReaderAnnouncement } from "../remote/reader-delivery";
import { pendingAgentSkillReviews, listAgentSkillReviews, readAgentSkillReview, mergeAgentSkill, installSelectedAgentSkills } from "./agent-skills";
import { diagnosticText, errorDetails, operationError } from "../shared/diagnostics";
import { commandResult } from "./results";
import { realpath, readFile, readlink, unlink, rename } from "node:fs/promises";
import { readBoundedInput, writeExport } from "./io";
import { usageText, commandSpecs, CliUsageError, parseCommand, requiredFlag, optionalFlag, readOptions, focusPreference, positiveInteger, usage } from "./commands";
import { dirname, resolve, join } from "node:path";
import { homedir } from "node:os";
import { resolveConfig, type TetherConfig } from "../server/config";
import { cancelLaunch, controlRecentsLaunch, controlRequest, ControlRequestError, ensureDaemon, statusDaemon, stopDaemon } from "../server/lifecycle";
import { createBrowserHost } from "../hosts/browser";
import { createWaveHost } from "../hosts/wave";
import { startWaveBridge } from "../hosts/wave-bridge";
import { createCmuxHost, CmuxHostAdapter, CmuxHostError, isSupportedCmuxVersion, MINIMUM_CMUX_VERSION } from "../hosts/cmux";
import { cmuxBridgeStatus, startCmuxBridge, stopCmuxBridge, type CmuxBridgeStatus } from "../hosts/cmux-bridge";
import type { HostAdapter } from "../hosts/host-adapter";
import { PASEO_HOST, PaseoHostAdapter, paseoLaunchTarget } from "../hosts/paseo";
import type { ProtocolResponse } from "../shared/contracts";
import { RecentsRegistry } from "../recents/registry";
import { installWaveLaunchers, uninstallWaveLaunchers, waveLauncherStatus, waveInstallationDetected, type WaveLauncherOptions } from "../hosts/wave-launchers";
import { agentSetupGuidance, hostPreference, readHostPreference, releaseNotesDocument, saveHostPreference, seedReleaseNotes, seedWelcome, type HostPreference } from "./setup";
import { backupState, restoreState } from "./backup";
import { installVerifiedRelease } from "../releases/verified-update";
import { UpdateService, writeUpdateState } from "../server/updates";
import { discoverHosts } from "./host-discovery";
import { setupPaseo, removeManagedPaseo } from "./paseo-setup";
import { runtimeRoot } from "../runtime-paths";
import type { RecoveryView } from "../hosts/recovery";
import { enableStartup, disableStartup, refreshCmuxHook, startupStatus } from "./startup";

export type CliDependencies = {
  waveLaunchers?: WaveLauncherOptions;
  config?: TetherConfig;
  open?: (url: string) => Promise<void>;
  readBody?: (path: string) => Promise<string>;
  host?: HostAdapter;
  cmuxHost?: CmuxHostAdapter;
  readCmuxBridgeStatus?: (config: TetherConfig) => Promise<CmuxBridgeStatus>;
  /** Environment for host agent IDs; defaults to process.env. */
  env?: Record<string, string | undefined>;
};

type AgentSignature = { agentId: string } | { issueAgentId: true };

/**
 * The ID an agent signs with: `--agent-id`, then the host's agent ID, then one
 * the daemon issues and returns for the agent to pass back.
 */
export function agentSignature(agentId: string | undefined, env: Record<string, string | undefined> = process.env): AgentSignature {
  if (agentId) return { agentId };
  const paseo = env.PASEO_AGENT_ID?.trim(), claude = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (paseo) return { agentId: `paseo:${paseo}` };
  if (claude) return { agentId: `claude:${claude}` };
  return { issueAgentId: true };
}

/** The session a handoff binds: Paseo or Claude Code by signature, or the running Codex thread. */
function handoffSession(signature: AgentSignature, env: Record<string, string | undefined>): { agentId: string } | undefined {
  if ("agentId" in signature) return isSessionIdentity(signature.agentId) ? { agentId: signature.agentId } : undefined;
  const codex = env.CODEX_THREAD_ID?.trim();
  return codex && isSessionIdentity(`codex:${codex}`) ? { agentId: `codex:${codex}` } : undefined;
}

/** The local Paseo daemon's ID, which scopes Go registrations to this host. */
async function paseoHostId(env: Record<string, string | undefined> = process.env): Promise<string> {
  const raw = env.PASEO_HOME ?? join(homedir(), ".paseo");
  return (await readFile(join(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw, "server-id"), "utf8")).trim();
}

function createPaseoHost(config: TetherConfig, connectionPath?: string): PaseoHostAdapter {
  return new PaseoHostAdapter({ enqueue: intent => intent.sharedReader
    ? controlRequest(config, `/control/hosts/${PASEO_HOST}/reader`, { connectionPath, reader: intent.sharedReader, target: intent.target })
    : controlRequest(config, `/control/hosts/${PASEO_HOST}/enqueue`, intent) });
}

async function paseoConnected(config: TetherConfig): Promise<boolean> {
  try { return (await controlRequest<{ present?: unknown }>(config, `/control/hosts/${PASEO_HOST}/status`, {}, { start: false })).present === true; }
  catch { return false; }
}

async function launchHost(dependencies: CliDependencies, preference: HostPreference = "auto", config?: TetherConfig, connectionPath?: string): Promise<HostAdapter> {
  if (dependencies.host) return dependencies.host;
  if (preference === "browser") return createBrowserHost({ open: dependencies.open });
  if (preference === "paseo") {
    if (!config) throw new Error("Paseo launches require daemon configuration.");
    return createPaseoHost(config, connectionPath);
  }
  if (preference === "wave" || preference === "cmux") {
    const host = preference === "wave" ? createWaveHost() : dependencies.cmuxHost ?? createCmuxHost();
    if (!await host.detect()) throw new Error(`Launch from ${preference}, or explicitly select --host browser.`);
    return host;
  }
  if (!dependencies.open) {
    // Paseo is checked first: a Paseo daemon started from another host's
    // terminal inherits that host's environment, and the innermost host wins.
    if (config && paseoLaunchTarget() && await paseoConnected(config)) return createPaseoHost(config, connectionPath);
    const wave = createWaveHost();
    if (await wave.detect()) return wave;
    const cmux = dependencies.cmuxHost ?? createCmuxHost();
    if (await cmux.detect()) return cmux;
  }
  return createBrowserHost({ open: dependencies.open });
}

function cmuxBridgeOptions(host: HostAdapter): { cmuxVersion?: string; cmuxBuild?: number; cmuxCommit?: string } {
  if (!(host instanceof CmuxHostAdapter)) return {};
  const cmuxVersion = host.detectedVersion();
  const cmuxBuild = host.detectedBuild();
  const cmuxCommit = host.detectedCommit();
  return {
    ...(cmuxVersion ? { cmuxVersion } : {}),
    ...(cmuxBuild === null ? {} : { cmuxBuild }),
    ...(cmuxCommit ? { cmuxCommit } : {}),
  };
}

function success<T>(command: string, data: T): ProtocolResponse<T> {
  return { protocol: 1, ok: true, command, data: commandResult(command, data) as T };
}

function failure(command: string, cause: unknown, code = "command_failed"): ProtocolResponse<never> {
  const details = errorDetails(cause);
  const message = diagnosticText(cause instanceof Error ? cause.message : String(cause));
  const evidence = details.diagnostic as Record<string, unknown> | undefined;
  if (evidence && evidence.message === message && Object.keys(evidence).every(key => key === "message" || key === "code") && (evidence.code === undefined || evidence.code === code)) delete details.diagnostic;
  return {
    protocol: 1,
    ok: false,
    command,
    error: { code, message, ...(Object.keys(details).length ? { details } : {}) },
  };
}

async function launchFailure(config: TetherConfig, url: string, cause: unknown): Promise<unknown> {
  try { await cancelLaunch(config, url); }
  catch (cleanup) { return operationError(cause, { cleanup: errorDetails(cleanup) }); }
  return cause;
}

async function bodyFile(path: string, dependencies: CliDependencies, limit = 256 * 1024): Promise<string> {
  if (dependencies.readBody) {
    const text = await dependencies.readBody(path);
    if (Buffer.byteLength(text) > limit) throw new ControlRequestError("input_too_large", `Input exceeds ${limit} bytes.`, 413);
    return text;
  }
  return readBoundedInput(path, limit);
}

type IssuedAgent = { agent?: { id: string; issued?: boolean } };
type TurnWaitResult = IssuedAgent & { annotations?: string; annotationWarning?: string } & ({ turn: { signalId?: string; cursor: string; sequence: number; requestedAt: string; path: string; agentId: string } } | { turn: null; cursor: string } | { turn: null; stopped: true });

/** Chain bounded daemon long-polls until the human presses this agent's Go or the overall timeout elapses. */
async function waitForTurn(config: TetherConfig, path: string, actor: string, signature: AgentSignature, label: string | undefined, after: string | undefined, timeoutMs: number, session?: string): Promise<TurnWaitResult> {
  const deadline = Date.now() + timeoutMs;
  let cursor = after, failures = 0, note: TurnWaitResult["agent"];
  const finish = (result: TurnWaitResult): TurnWaitResult => note && !result.agent ? { ...result, agent: note } : result;
  while (true) {
    const pollMs = Math.max(0, Math.min(25_000, deadline - Date.now()));
    let result: TurnWaitResult;
    try {
      result = await controlRequest<TurnWaitResult>(config, "/control/turn/wait", { path, actor, ...signature, ...(session && !("agentId" in signature) ? { session } : {}), ...(label ? { label } : {}), ...(cursor === undefined ? {} : { after: cursor }), timeoutMs: pollMs }, { timeoutMs: pollMs + 10_000 });
      failures = 0;
      // Later polls sign with the ID the daemon issued on the first.
      if (result.agent) { note = result.agent; if (result.agent.issued) signature = { agentId: result.agent.id }; }
    } catch (cause) {
      // `tether daemon stop` is deliberate: exit rather than start the daemon again.
      if (cause instanceof ControlRequestError && cause.code === "service_stopped") return finish({ turn: null, stopped: true });
      // A restarting daemon is a reconnect, not a failure; its new instance treats the old cursor as 0.
      // A cut-off body is retried too: the poll changes nothing on the daemon. A body that
      // parsed but fails validation won't change on retry, so it fails at once.
      const code = cause instanceof ControlRequestError ? cause.code : undefined;
      const transient = cause instanceof ControlRequestError && (cause.status === 503 || code === "transport_unavailable" || code === "daemon_unavailable" || cause.incomplete);
      // A sleeping laptop can cut many polls in a row, so transient failures never exhaust the
      // watcher; the backoff caps at 30 seconds instead.
      if (!transient || Date.now() >= deadline) throw cause;
      failures += 1;
      await Bun.sleep(Math.min(1_000 * Math.min(failures, 30), deadline - Date.now()));
      continue;
    }
    if (result.turn?.signalId) {
      try {
        const received = await controlRequest<{ received: boolean }>(config, "/control/turn/received", { path, agentId: result.turn.agentId, signalId: result.turn.signalId }, { start: false });
        if (!received.received) throw new Error("The daemon did not recognize the signal.");
      } catch {
        // Deliver the parsed feedback even if its receipt is lost. Retain the
        // saved batch for review instead of hiding the turn behind an error.
        result.annotationWarning = "Watcher receipt unconfirmed; saved annotations may still need acceptance review. No resend attempted.";
      }
    }
    if (result.turn || "stopped" in result) return finish(result);
    cursor = result.cursor;
    if (Date.now() >= deadline) return finish(result);
  }
}

function commandName(argv: string[]): string {
  if (argv[0] === "skills") return `skills.${argv[1] ?? ""}`;
  if (argv[0] === "daemon") return `daemon.${argv[1] ?? ""}`;
  if (argv[0] === "document") return `document.${argv[1] ?? ""}`;
  if (argv[0] === "wave") return `wave.${argv[1] ?? ""}`;
  if (argv[0] === "cmux") return `cmux.${argv[1] ?? ""}`;
  if (argv[0] === "paseo") return `paseo.${argv[1] ?? ""}`;
  if (argv[0] === "turn") return `turn.${argv[1] ?? ""}`;
  if (argv[0] === "recents" && argv[1] === "add") return "recents.add";
  if (["pending", "thread", "reply", "resolve", "reopen", "acknowledge"].includes(argv[0] ?? "")) return `review.${argv[0]}`;
  return argv[0] ?? "unknown";
}

function localDocumentId(value: string): string | undefined {
  if (!value.startsWith("id:")) return undefined;
  const id = value.slice(3);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) usage("Use id:<uuid> for a registered document.");
  return id;
}

function documentReference(value: string): { documentId: string } | { path: string } {
  const documentId = localDocumentId(value);
  return documentId ? { documentId } : { path: resolve(value) };
}

function localFolioSelection(values: string[]): { documentIds: string[] } | { paths: string[] } {
  const ids = values.map(localDocumentId);
  if (ids.some(Boolean)) {
    if (ids.some(id => !id)) usage("Select either document IDs or local paths in one Folio command.");
    return { documentIds: ids as string[] };
  }
  return { paths: values.map(path => resolve(path)) };
}

export async function runCli(argv = process.argv.slice(2), dependencies: CliDependencies = {}): Promise<{ response: ProtocolResponse; exitCode: number }> {
  let command = commandName(argv);
  const completed: Array<{ step: string; path?: string }> = [];
  try {
    if (argv.length === 1 && argv[0] === "--help") {
      return { response: success("help", { usage: usageText, commands: [...new Set(Object.keys(commandSpecs).map(name => name.split(".")[0]))] }), exitCode: 0 };
    }
    if (argv.length === 2 && argv[1] === "--help") {
      const commands = Object.values(commandSpecs).filter(spec => spec.name.startsWith(`${argv[0]}.`)).map(({ name, usage }) => ({ name, usage }));
      if (commands.length) return { response: success("help", { command: argv[0], usage: commandSpecs[argv[0]!]?.usage ?? `mdreview ${argv[0]} <command> [arguments] [flags]`, commands }), exitCode: 0 };
    }
    const parsed = parseCommand(argv);
    command = parsed.spec.name;
    if (parsed.help) return { response: success("help", { command, usage: parsed.spec.usage, ...(command === "setup" ? { agentSetup: agentSetupGuidance } : {}) }), exitCode: 0 };
    const config = dependencies.config ?? resolveConfig();
    const signature = agentSignature(optionalFlag(parsed, "--agent-id"), dependencies.env);
    const binding = await readRemoteBinding(config);
    if (binding && (command.startsWith("shared.") || command.startsWith("relocate.") || ["startup.enable", "cmux.attach", "paseo.wait"].includes(command))) throw new Error("This profile is bound to a shared hub. Manage the authority in the hub’s local profile.");
    const setup = await remoteSetup(parsed, config);
    if (setup !== undefined) return { response: success(command, setup), exitCode: 0 };
    const connectionPath = optionalFlag(parsed, "--connection") ?? process.env.TETHER_CONNECTION ?? binding?.connection;
    const connection = connectionPath ? await readSharedCredential(resolve(connectionPath)) : undefined;
    // The adding agent's own session, so the daemon can give it a Go button; humans send nothing.
    // A shared hub delivers that Go button through the agent's enrolled Paseo receiver.
    // Codex is recognized here only, so an outside-Paseo Codex session hears why it got no button.
    const caller = async (): Promise<{ agentId?: string; hostId?: string; receiver?: string }> => {
      const env = dependencies.env ?? process.env;
      if (!("agentId" in signature)) return env.CODEX_THREAD_ID?.trim() ? { agentId: `codex:${env.CODEX_THREAD_ID.trim()}`, hostId: sessionHost(env) } : {};
      const hostId = signature.agentId.startsWith("paseo:") ? env.TETHER_PASEO_HOST_ID ?? await paseoHostId(env).catch(() => undefined) : sessionHost(env);
      const receiver = connection ? optionalFlag(parsed, "--receiver") ?? process.env.TETHER_RECEIVER ?? binding?.receiver : undefined;
      return { agentId: signature.agentId, ...(hostId ? { hostId } : {}), ...(receiver ? { receiver } : {}) };
    };
    const requestControl: typeof controlRequest = async (localConfig, route, input = {}, options) => connection
      ? remoteControl(connection, parsed, route, input as Record<string, unknown>)
      : controlRequest(localConfig, route, input, options);
    if (connection && ["open", "recents.add", "folio", "recents", "remote.machines"].includes(command)) {
      if (command === "remote.machines") return { response: success(command, await sharedRequest(connection, "machines.list", {})), exitCode: 0 };
      if (command === "folio" || command === "recents") return { response: success(command, { url: `${connection.origin}/folio/`, opened: false }), exitCode: 0 };
      const address = remoteAddress(parsed.positionals[0]!, optionalFlag(parsed, "--machine") ?? connection.machineId ?? undefined);
      const result = address.documentId ? { documentId: address.documentId, url: `/reader/d/${address.documentId}/` }
        : await sharedRequest<{documentId:string;url:string;go?:unknown}>(connection, "document.register", { ...address, restoreArchived: parsed.flags.has("--restore"), ...await caller() });
      const receiver = optionalFlag(parsed, "--receiver") ?? process.env.TETHER_RECEIVER ?? binding?.receiver;
      const workspaceId = optionalFlag(parsed, "--workspace") ?? process.env.TETHER_PASEO_WORKSPACE_ID;
      const host = optionalFlag(parsed, "--host") ?? (workspaceId || binding?.receiver ? "paseo" : undefined);
      const announcement = receiver ? await sharedRequest(connection, "reader.announce", { documentId: result.documentId, clientId: receiver, host, workspaceId }) : undefined;
      return { response: success(command, { ...result, url: new URL(result.url, connection.origin).href, opened: false, delivery: announcement ?? { delivered: false, reason: "receiver_required" } }), exitCode: 0 };
    }
    if (["document.history", "document.relink", "document.verify-save"].includes(command)) {
      if (!connection) usage("This command requires --connection.");
      const address = remoteAddress(parsed.positionals[0]!, optionalFlag(parsed, "--machine") ?? connection.machineId ?? undefined);
      if (!address.documentId) usage("This command requires id:<uuid>.");
      const body = command === "document.relink" ? { ...address, machineId: requiredFlag(parsed, "--machine"), path: parsed.positionals[1] }
        : command === "document.verify-save" ? { ...address, body: await bodyFile(requiredFlag(parsed, "--body-file"), dependencies, 16 * 1024 * 1024), expectedBodyRevision: requiredFlag(parsed, "--expected-body-revision"), expectedLocationVersion: positiveInteger(requiredFlag(parsed, "--expected-location-version"), "--expected-location-version") } : { ...address, ...readOptions(parsed), ...(optionalFlag(parsed, "--thread") ? { threadId: optionalFlag(parsed, "--thread") } : {}) };
      return { response: success(command, await sharedRequest(connection, command, body)), exitCode: 0 };
    }
    if (command === "remote.receive") {
      if (!connection) usage("This command requires --connection.");
      const hostName = optionalFlag(parsed, "--host");
      if (hostName && !["browser", "cmux", "wave", "paseo"].includes(hostName)) usage("Unknown receiving host.");
      const { createReaderReceiver } = await import("../remote/reader-receiver");
      const receivers = new Map<string, ReturnType<typeof createReaderReceiver>>();
      const stop = new AbortController(), cancel = () => stop.abort();
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, cancel);
      let delivered = 0;
      try {
        do {
          const batch = await sharedRequest<{announcements: ReaderAnnouncement[]}>(connection, "reader.receive", {}, { signal: stop.signal });
          for (const item of batch.announcements) {
            const requestedHost = hostName ?? item.host ?? "auto";
            if (!["auto", "browser", "cmux", "wave", "paseo"].includes(requestedHost)) throw new Error("Invalid receiving host.");
            let receiver = receivers.get(requestedHost);
            if (!receiver) {
              const host = await launchHost(dependencies, requestedHost as HostPreference, config, resolve(connectionPath!)).catch(() => undefined);
              receiver = createReaderReceiver({ origin: connection.origin, host }); receivers.set(requestedHost, receiver);
            }
            const placement = await receiver.deliver(item);
            const output = JSON.stringify({ protocol: 1, ok: true, command: "reader.announcement", data: { ...item, ...placement, requestedHost } }) + "\n";
            await new Promise<void>((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
            await sharedRequest(connection, "reader.acknowledge", { ids: [item.id] }); delivered++;
          }
          if (parsed.flags.has("--once")) break;
          await new Promise<void>(resolve => { const timer = setTimeout(finish, 2000); function finish() { clearTimeout(timer); stop.signal.removeEventListener("abort", finish); resolve(); } stop.signal.addEventListener("abort", finish, { once: true }); });
        } while (!stop.signal.aborted);
      } finally { for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, cancel); }
      return { response: success(command, { delivered }), exitCode: 0 };
    }
    if (command === "startup.status") return { response: success(command, await startupStatus(config)), exitCode: 0 };
    if (command === "startup.enable") return { response: success(command, await enableStartup(config)), exitCode: 0 };
    if (command === "startup.disable") return { response: success(command, await disableStartup(config)), exitCode: 0 };
    if (command === "cmux.attach") {
      // Called by the cmux shell hook with that terminal's fresh authority.
      if (!process.env.CMUX_SOCKET_CAPABILITY || !process.env.CMUX_SOCKET_PATH) throw new Error("Run this from a cmux terminal.");
      await ensureDaemon({ config, background: true });
      await startCmuxBridge(config, process.env);
      await refreshCmuxHook(config).catch(() => false);
      return { response: success(command, { attached: true }), exitCode: 0 };
    }
    if (command === "resume") {
      const inspect = parsed.flags.has("--inspect");
      const host = await launchHost(dependencies, "cmux");
      if (!host.recoverViews) throw new Error("This host does not support in-place recovery.");
      const inventory = await requestControl<{ views: RecoveryView[] }>(config, "/control/recovery/views", {}, { start: !inspect });
      if (!inspect && !dependencies.host) await startCmuxBridge(config, process.env, cmuxBridgeOptions(host));
      return { response: success(command, await host.recoverViews(inventory.views, inspect)), exitCode: 0 };
    }
    const selectedHost = parsed.flags.has("--host") ? hostPreference(optionalFlag(parsed, "--host")!) : ["open", "recent", "recents", "folio", "setup"].includes(command) ? await readHostPreference(config) : "auto";
    if (command === "skills.list") return { response: success(command, { reviews: await listAgentSkillReviews(config) }), exitCode: 0 };
    if (command === "skills.read") return { response: success(command, await readAgentSkillReview(config, parsed.positionals[0]!)), exitCode: 0 };
    if (command === "skills.merge") {
      await mergeAgentSkill(config, parsed.positionals[0]!, requiredFlag(parsed, "--expected-revision"), resolve(requiredFlag(parsed, "--body-file")));
      return { response: success(command, { merged: true, id: parsed.positionals[0]!, reviewNeeded: false }), exitCode: 0 };
    }
    if (command === "backup") return { response: success(command, await backupState(config, requiredFlag(parsed, "--output"))), exitCode: 0 };
    if (command === "restore") return { response: success(command, await restoreState(requiredFlag(parsed, "--source"), requiredFlag(parsed, "--directory"))), exitCode: 0 };
    if (command === "uninstall") {
      if (!process.env.TETHER_INSTALL_ROOT) throw new Error("This command removes a managed installation, not a source checkout.");
      if ((await statusDaemon(config)).running) throw new Error("Save your work and quit Tether before uninstalling: tether daemon stop");
      const startup = await disableStartup(config);
      if (!startup.unloaded) throw new Error("The login startup job could not be unloaded; installation was preserved. Retry: tether startup disable");
      const root = dirname(dirname(runtimeRoot()));
      const installation = JSON.parse(await readFile(resolve(root, "install.json"), "utf8"));
      if (typeof installation.binDirectory !== "string") throw new Error("Missing installation metadata.");
      const commands = ["tether", "mdreview"].map(name => ({ path: resolve(installation.binDirectory, name), target: resolve(root, "current", name) }));
      for (const command of commands) {
        const target = await readlink(command.path).catch(() => null);
        if (target === null || await realpath(resolve(dirname(command.path), target)) !== await realpath(command.target)) throw new Error(`Command has changed; preserved: ${command.path}`);
      }
      const wave = await waveLauncherStatus();
      const hosts = await discoverHosts();
      if (await removeManagedPaseo(hosts.find(host => host.id === "paseo")!)) completed.push({ step: "paseo_plugin_removed" });
      if (wave.installed.length) { await uninstallWaveLaunchers(); completed.push({ step: "wave_launchers_removed" }); }
      for (const command of commands) { await unlink(command.path); completed.push({ step: "command_removed", path: command.path }); }
      const retained = resolve(root, `uninstalled-${Date.now()}`);
      await rename(resolve(root, "current"), retained);
      return { response: success(command, { removedCommands: commands.map(command => command.path), retainedInstallation: retained, privateData: config.configDir,
        message: "Documents, private reviews, agent skills, and release files are retained. Reinstall to restore command launchers." }), exitCode: 0 };
    }
    if (command === "update") {
      if (!process.env.TETHER_INSTALL_ROOT) throw new Error("Source checkouts update through Git. Use the release installer for a managed installation.");
      if (parsed.flags.has("--check")) {
        const checked = (await statusDaemon(config)).running
          ? await requestControl(config, "/control/updates/check", {}, { timeoutMs: 60_000 })
          : await new UpdateService({ config, root: runtimeRoot() }).status(true);
        return { response: success(command, checked), exitCode: 0 };
      }
      if ((await statusDaemon(config)).running) throw new Error("Save your work and quit Tether before updating: tether daemon stop");
      const output = resolve(config.configDir, "..", `backup-before-update-${Date.now()}`);
      const backup = await backupState(config, output);
      completed.push({ step: "backup_created", path: backup.directory });
      const version = optionalFlag(parsed, "--version");
      const log = await installVerifiedRelease(runtimeRoot(), config, version);
      return { response: success(command, { backup, message: log, next: "Run tether to start the updated release." }), exitCode: 0 };
    }
    if (command === "doctor") {
      return { response: success(command, { platform: process.platform, architecture: process.arch, runtime: Bun.version,
        agentSkillReviews: await pendingAgentSkillReviews(config),
        configDirectory: config.configDir, hostPreference: await readHostPreference(config).catch(cause => ({ error: errorDetails(cause) })), daemon: await statusDaemon(config),
        wave: await waveLauncherStatus(), cmux: (await runCli(["cmux", "status"], dependencies)).response,
      }), exitCode: 0 };
    }
    if (command === "setup") {
      if (parsed.flags.has("--host")) { await saveHostPreference(config, selectedHost); completed.push({ step: "host_preference_saved", path: resolve(config.configDir, "launch.json") }); }
      const skillDirectory = optionalFlag(parsed, "--agent-directory");
      const agents = skillDirectory ? await installSelectedAgentSkills(skillDirectory, config, optionalFlag(parsed, "--skills"), runtimeRoot(), path => completed.push({ step: "agent_skill_installed", path })) : [];
      const agent = agents.find(item => item.skill === "tether-review");
      const hosts = await discoverHosts({ wave: dependencies.waveLaunchers, paseoConnected: await paseoConnected(config) });
      const warnings: string[] = [];
      let paseo;
      if (parsed.flags.has("--paseo")) {
        try { paseo = await setupPaseo(hosts.find(host => host.id === "paseo")!); completed.push({ step: "paseo_plugin_installed", path: paseo.path }); }
        catch (cause) { warnings.push((cause as Error).message); }
      }
      const release = await readFile(resolve(runtimeRoot(), "release.json"), "utf8").then(JSON.parse).catch(() => null);
      const trusted = Boolean(process.env.TETHER_INSTALL_ROOT) && await Promise.all(["update-root.json", "update-trust.json"].map(name => readFile(resolve(runtimeRoot(), name), "utf8").then(JSON.parse))).then(() => true, () => false);
      const updates = { configured: trusted, version: release?.version ?? null, next: trusted ? "Signed update channel configured. Run tether update --check to verify current service availability." : "This source checkout or local package has no configured signed update channel." };

      const wave = (parsed.flags.has("--wave") || await waveInstallationDetected(dependencies.waveLaunchers)) ? await installWaveLaunchers(dependencies.waveLaunchers) : undefined;
      if (wave) completed.push({ step: "wave_launchers_installed" });
      const path = await seedWelcome(config);
      completed.push({ step: "welcome_document_ready", path });
      await requestControl(config, "/control/folio/add", { paths: [path] });
      completed.push({ step: "registered", path });
      // The installer shows the current release notes last, so they open in front.
      const releaseNotes = parsed.flags.has("--release-notes") ? await seedReleaseNotes(config) : null;
      if (releaseNotes) {
        // Setup shows these notes itself, so views don't open them again.
        await writeUpdateState(config, { releaseNotesShown: (await releaseNotesDocument(config))?.version ?? null });
        await controlRequest(config, "/control/folio/add", { paths: [releaseNotes] });
        completed.push({ step: "registered", path: releaseNotes });
      }
      if (!parsed.flags.has("--no-open")) {
        for (const document of [path, releaseNotes]) {
          if (!document) continue;
          const opened = await runCli(["open", document, "--host", selectedHost], dependencies);
          if (!opened.response.ok) throw Object.assign(new Error(opened.response.error.message), { code: opened.response.error.code, details: opened.response.error.details });
        }
      }
      return { response: success(command, { path, ...(releaseNotes ? { releaseNotes } : {}), hostPreference: selectedHost, agent, agents, hosts, wave, paseo, warnings, updates, opened: !parsed.flags.has("--no-open") && process.env.TETHER_SUPPRESS_BROWSER !== "1",
        next: "Use tether to open Folio. Setup adds the Wave widget when detected. Offer tether setup --paseo --no-open for the optional bundled Paseo plugin and themes; it leaves global plugin enablement unchanged.",
        ...(!agent ? { agentSetup: agentSetupGuidance } : {}),
      }), exitCode: 0 };
    }
    if (argv[0] === "open" || argv[0] === "recent") {
      const focus = focusPreference(parsed);
      let path: string | undefined = parsed.positionals[0];
      if (argv[0] === "recent") {
        const index = Number(path);
        if (!Number.isSafeInteger(index) || index < 1 || index > 3) usage("recent requires an index from 1 through 3.");
        const folio = await requestControl<{ files?: Array<{ id?: unknown; path?: unknown; missing?: unknown }> }>(config, "/control/folio/list", { view: "active", sort: "opened" });
        const entry = folio.files?.filter((item) => item.missing !== true)[index - 1];
        path = typeof entry?.id === "string" ? `id:${entry.id}` : typeof entry?.path === "string" ? entry.path : undefined;
        if (!path) throw new Error(`Recent Markdown file ${index} is unavailable.`);
      }
      if (!path) usage();
      const documentId = localDocumentId(path);
      const canonicalPath = documentId ? undefined : await realpath(resolve(path));
      const host = await launchHost(dependencies, selectedHost, config);
      const target = host.launchTarget?.();
      const resumeId = optionalFlag(parsed, "--resume");
      const launch = await requestControl<{ url: string; expiresAt: number; path: string; documentId: string; go?: unknown }>(config, "/control/launch", {
        ...(documentId ? { documentId } : { path: canonicalPath }), ...(target ? { target } : {}), ...(resumeId ? { resumeId } : {}), ...(parsed.flags.has("--restore") ? { restoreArchived: true } : {}),
        ...(argv[0] === "open" ? await caller() : {}),
      });
      completed.push({ step: "registered", path: launch.path });
      if (host.id === "wave" && !dependencies.host) {
        try { await startWaveBridge(config, process.env, { wait: false }); }
        catch (cause) { throw await launchFailure(config, launch.url, cause); }
      }
      if (host.id === "cmux" && !dependencies.host) {
        try { await startCmuxBridge(config, process.env, cmuxBridgeOptions(host)); }
        catch (cause) { throw await launchFailure(config, launch.url, cause); }
      }
      let notified = false;
      if (process.env.TETHER_SUPPRESS_BROWSER !== "1") {
        try {
          const result = await host.openView({ url: launch.url + (parsed.flags.has("--open-threads") ? "#tether-threads" : ""), path: launch.path, ...(documentId || host.id === "paseo" ? { documentId: launch.documentId } : {}), kind: "document", focus, allowFocusedFallback: focus, target });
          if (result?.launchConsumed === false) await cancelLaunch(config, launch.url);
          notified = result?.notified === true;
        }
        catch (cause) { throw await launchFailure(config, launch.url, cause); }
      }
      return { response: success(argv[0], { path: launch.path, expiresAt: launch.expiresAt, opened: process.env.TETHER_SUPPRESS_BROWSER !== "1" && !notified, ...(notified ? { notified: true } : {}), ...(launch.go ? { go: launch.go } : {}) }), exitCode: 0 };
    }
    if (argv[0] === "recents" && argv[1] === "add") {
      const added = await requestControl<Record<string, unknown>>(config, "/control/folio/add", { paths: [resolve(parsed.positionals[0]!)], ...await caller() });
      completed.push({ step: "registered", path: resolve(parsed.positionals[0]!) });
      // Inside Paseo, an agent's addition names the document on its workspace's Tether button.
      const announced = !dependencies.host && paseoLaunchTarget() !== undefined && await paseoConnected(config)
        && await createPaseoHost(config).announce(await realpath(resolve(parsed.positionals[0]!)));
      // One document added, so report its Go result directly rather than as a list.
      const { go: [go] = [], ...result } = added as { go?: Array<Record<string, unknown>> };
      if (go) delete go.path;
      return { response: success(command, { ...result, ...(announced ? { announced: true } : {}), ...(go ? { go } : {}) }), exitCode: 0 };
    }
    if (command === "recents" || command === "folio") {
      const focus = focusPreference(parsed);
      const host = await launchHost(dependencies, selectedHost, config);
      const target = host.launchTarget?.();
      const launch = await controlRecentsLaunch(config, target);
      // Embedders consume the ticket themselves; no host placement or bridge startup.
      if (parsed.flags.has("--url")) return { response: success(command, { url: launch.url, expiresAt: launch.expiresAt }), exitCode: 0 };
      let notified = false;
      try {
        if (host.id === "wave" && !dependencies.host) await startWaveBridge(config, process.env, { wait: false });
        if (host.id === "cmux" && !dependencies.host) await startCmuxBridge(config, process.env, cmuxBridgeOptions(host));
        if (process.env.TETHER_SUPPRESS_BROWSER !== "1") {
          const result = await host.openView({ url: launch.url, kind: "recents", focus, allowFocusedFallback: focus, target });
          if (result?.launchConsumed === false) await cancelLaunch(config, launch.url);
          notified = result?.notified === true;
        }
      } catch (cause) {
        throw await launchFailure(config, launch.url, cause);
      }
      return { response: success(command, { expiresAt: launch.expiresAt, opened: process.env.TETHER_SUPPRESS_BROWSER !== "1" && !notified, ...(notified ? { notified: true } : {}) }), exitCode: 0 };
    }
    if (command === "paseo.chat") {
      const input = JSON.parse(await readBoundedInput(parsed.positionals[0]!, 32 * 1024 * 1024));
      return { response: success(command, await controlRequest(config, "/control/chat", input)), exitCode: 0 };
    }
    if (command === "paseo.theme") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/theme`, { clientId: parsed.positionals[0], theme: parsed.positionals[1] === "unknown" ? null : parsed.positionals[1] })), exitCode: 0 };
    }
    if (command === "paseo.status") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/status`, {}, { start: false }).catch(() => ({ present: false, pending: 0, running: false }))), exitCode: 0 };
    }
    if (command === "paseo.agent-chat") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/agent-chat`, { documentId: parsed.positionals[0], roleId: parsed.positionals[1], hostId: optionalFlag(parsed, "--host-id") })), exitCode: 0 };
    }
    if (command === "paseo.wait") {
      const seconds = Number(optionalFlag(parsed, "--timeout") ?? 20);
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 25) usage("--timeout must be from 0 through 25 seconds.");
      const after = Number(optionalFlag(parsed, "--after") ?? 0);
      const folio = Number(optionalFlag(parsed, "--folio") ?? -1);
      if (!Number.isSafeInteger(after) || !Number.isSafeInteger(folio)) usage("--after and --folio must be integers.");
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/wait`, { after, folio, timeoutMs: seconds * 1000, ...(optionalFlag(parsed, "--agent-chat-host") ? { agentChatHost: optionalFlag(parsed, "--agent-chat-host") } : {}) }, { timeoutMs: seconds * 1000 + 10_000 })), exitCode: 0 };
    }
    if (command === "paseo.turn-connection") {
      const discovery = connection ? undefined : await ensureDaemon({ config });
      return { response: success(command, connection ? { origin: connection.origin, credentialPath: resolve(connectionPath!), owner: connection.clientId, shared: true }
        : { origin: discovery!.origin, credentialPath: config.controlPath, owner: "local", shared: false }), exitCode: 0 };
    }
    if (command === "turn.send" && ((dependencies.env ?? process.env).PASEO_AGENT_ID || (dependencies.env ?? process.env).CLAUDE_CODE_SESSION_ID || (dependencies.env ?? process.env).CODEX_THREAD_ID)) usage("Agent sessions may register or inspect turns; sends require the human's CLI.");
    if (["turn.register", "turn.unregister", "turn.status", "turn.send", "turn.cancel", "turn.takeover", "turn.assign", "turn.resume"].includes(command)) {
      const reference = parsed.positionals[0]!;
      const handoff = reference.startsWith("handoff:");
      if (["turn.assign", "turn.resume"].includes(command) && !handoff) usage("Use the handoff reference from a copied Go prompt.");
      if (command === "turn.takeover" && !handoff && (!optionalFlag(parsed, "--role-id") || !optionalFlag(parsed, "--expected-recipient"))) usage("Explicit takeover requires --role-id and --expected-recipient.");
      if (handoff && (optionalFlag(parsed, "--role-id") || optionalFlag(parsed, "--expected-recipient"))) usage("A handoff already records the role and expected recipient.");
      const env = dependencies.env ?? process.env;
      // A handoff accepts any agent session; its own host, never Paseo by default, delivers Go.
      const session = handoff ? handoffSession(signature, env) : undefined;
      if (handoff && !session) usage("Run this command from your own agent session (Paseo, Claude Code or Codex).");
      let hostId = session && !session.agentId.startsWith("paseo:") ? sessionHost(env) : optionalFlag(parsed, "--host-id") ?? env.TETHER_PASEO_HOST_ID;
      if (["turn.register", "turn.takeover", "turn.assign", "turn.resume"].includes(command) && !hostId) hostId = await paseoHostId(dependencies.env);
      const input = {
        ...(hostId ? { hostId } : {}), ...((optionalFlag(parsed, "--receiver") ?? process.env.TETHER_RECEIVER ?? binding?.receiver) ? { receiver: optionalFlag(parsed, "--receiver") ?? process.env.TETHER_RECEIVER ?? binding?.receiver } : {}), ...(optionalFlag(parsed, "--operation-id") ? { operationId: optionalFlag(parsed, "--operation-id") } : {}),
        ...(optionalFlag(parsed, "--signal-id") ? { signalId: optionalFlag(parsed, "--signal-id") } : {}),
        ...(handoff ? { handoff: reference } : localDocumentId(reference) ? { documentId: localDocumentId(reference) } : { path: resolve(reference) }),
        ...(optionalFlag(parsed, "--actor") ? { actor: optionalFlag(parsed, "--actor") } : {}), ...(session ?? signature),
        ...(optionalFlag(parsed, "--name") ? { name: optionalFlag(parsed, "--name") } : {}),
        ...(optionalFlag(parsed, "--icon") ? { icon: optionalFlag(parsed, "--icon") } : {}),
        ...(parsed.flags.has("--if-empty") ? { ifEmpty: true } : {}),
        ...(optionalFlag(parsed, "--role-id") ? { roleId: optionalFlag(parsed, "--role-id"), expectedRecipient: optionalFlag(parsed, "--expected-recipient") } : {}),
        ...(optionalFlag(parsed, "--label") ? { label: optionalFlag(parsed, "--label")!.trim() } : {}),
      };
      const request = () => requestControl(config, `/control/turn/${command.split(".")[1]}`, input);
      let result;
      try { result = await request(); }
      catch (cause) {
        // Only handoffs have an atomic, durable receipt covering assignment and takeover.
        // A single retry verifies that receipt and the current receiver before returning context.
        const details = errorDetails(cause);
        if (!handoff || details.outcome !== "outcome_unknown") throw cause;
        try { result = await request(); }
        catch (retry) { throw operationError(retry, { outcome: "outcome_unknown", recovery: "The first response was lost. Retry the identical handoff after restoring access; its durable receipt verifies the current receiver." }); }
      }
      return { response: success(command, result), exitCode: 0 };
    }
    if (command === "turn.wait") {
      const timeout = optionalFlag(parsed, "--timeout");
      const seconds = timeout === undefined ? Infinity : Number(timeout);
      if (Number.isNaN(seconds) || seconds < 0) usage("--timeout must be a nonnegative number of seconds.");
      return { response: success(command, await waitForTurn(config, resolve(parsed.positionals[0]!), requiredFlag(parsed, "--actor"), signature, optionalFlag(parsed, "--label")?.trim(), optionalFlag(parsed, "--after"), seconds * 1000, handoffSession(signature, dependencies.env ?? process.env)?.agentId)), exitCode: 0 };
    }
    if (command === "paseo.ack") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/ack`, { ids: parsed.positionals })), exitCode: 0 };
    }
    if (argv[0] === "daemon" && argv[1] === "status") return { response: success(command, await statusDaemon(config)), exitCode: 0 };
    if (argv[0] === "daemon" && argv[1] === "stop") {
      return { response: success(command, await stopDaemon(config, { deliberate: true })), exitCode: 0 };
    }
    if (argv[0] === "cmux" && argv[1] === "status" && argv.length === 2) {
      const cmux = dependencies.cmuxHost ?? createCmuxHost();
      const detected = await cmux.detect();
      const version = cmux.detectedVersion();
      const build = cmux.detectedBuild();
      const commit = cmux.detectedCommit();
      const supported = detected && isSupportedCmuxVersion(version);
      const target = cmux.launchTarget();
      let directPlacementReady = false;
      let directIssue: { code: string; message: string } | undefined;
      if (supported && target) {
        try { await cmux.probeSocket(); directPlacementReady = true; }
        catch (cause) {
          directIssue = { code: cause instanceof CmuxHostError ? cause.code : "socket_unavailable", message: cause instanceof Error ? cause.message : String(cause) };
        }
      } else if (detected) {
        directIssue = { code: supported ? "socket_unavailable" : "unsupported_version", message: supported ? "cmux target capture is unavailable." : `Tether requires cmux ${MINIMUM_CMUX_VERSION} or later; detected ${version ?? "an unknown version"}.` };
      } else {
        directIssue = { code: "cmux_not_detected", message: "cmux was not detected in this terminal." };
      }
      const bridge = await (dependencies.readCmuxBridgeStatus ?? cmuxBridgeStatus)(config);
      return {
        response: success(command, {
          detected,
          supported,
          version,
          ...(build ? { build } : {}),
          ...(commit ? { commit } : {}),
          directPlacementReady,
          callbackPlacementReady: bridge.callbackPlacementReady,
          directPlacement: { ready: directPlacementReady, ...(directIssue ? { issue: directIssue } : {}) },
          callbackPlacement: { ready: bridge.callbackPlacementReady, ...(bridge.issue ? { issue: bridge.issue } : {}) },
          ...(directIssue ? { issue: directIssue } : bridge.issue ? { issue: bridge.issue } : {}),
        }),
        exitCode: 0,
      };
    }
    if (argv[0] === "wave" && argv[1] === "status") return { response: success(command, await waveLauncherStatus()), exitCode: 0 };
    if (argv[0] === "wave" && argv[1] === "install") return { response: success(command, await installWaveLaunchers({ recents: await new RecentsRegistry(config.recentsPath).list() })), exitCode: 0 };
    if (argv[0] === "wave" && argv[1] === "uninstall") return { response: success(command, await uninstallWaveLaunchers()), exitCode: 0 };

    if (["document.move", "document.outline", "document.context", "document.diff", "quote-candidates", "operation", "event"].includes(command)) {
      const action = command.startsWith("document.") ? command.replace(".", "/") : `review/${command}`;
      return { response: success(command, await requestControl(config, `/control/${action}`, {
        ...(command === "document.move" ? { path: resolve(parsed.positionals[0]!) } : documentReference(parsed.positionals[0]!)), ...readOptions(parsed),
        ...(command === "document.move" ? { target: resolve(parsed.positionals[1]!) } : {}),
        ...(command === "document.context" ? { threadId: parsed.positionals[1]! } : {}),
        ...(command === "document.diff" ? { fromRevision: requiredFlag(parsed, "--from-revision") } : {}),
        ...(command === "quote-candidates" ? { quote: requiredFlag(parsed, "--quote") } : {}),
        ...(command === "operation" ? { operationId: requiredFlag(parsed, "--operation-id") } : {}),
        ...(command === "event" ? { eventId: parsed.positionals[1]! } : {}),
      })), exitCode: 0 };
    }
    if (command === "document.read") {
      return { response: success(command, await requestControl(config, "/control/document/read", documentReference(parsed.positionals[0]!))), exitCode: 0 };
    }
    if (command === "document.create") {
      if (connection) usage("Document creation currently requires a local Tether profile on the file machine; no file was created.");
      const body = await bodyFile(requiredFlag(parsed, "--body-file"), dependencies, 16 * 1024 * 1024);
      let hostId = optionalFlag(parsed, "--host-id") ?? (dependencies.env ?? process.env).TETHER_PASEO_HOST_ID;
      if ("agentId" in signature && signature.agentId.startsWith("paseo:") && !hostId) hostId = await paseoHostId(dependencies.env);
      else if ("agentId" in signature && isSessionIdentity(signature.agentId) && !signature.agentId.startsWith("paseo:")) hostId = sessionHost(dependencies.env ?? process.env);
      return { response: success(command, await requestControl(config, "/control/document/create", {
        path: resolve(parsed.positionals[0]!), body, ...signature, ...(hostId ? { hostId } : {}),
        ...(optionalFlag(parsed, "--name") ? { name: optionalFlag(parsed, "--name") } : {}),
        ...(optionalFlag(parsed, "--icon") ? { icon: optionalFlag(parsed, "--icon") } : {}),
      })), exitCode: 0 };
    }
    if (command === "document.save") {
      const expectedBodyRevision = requiredFlag(parsed, "--expected-body-revision");
      const body = await bodyFile(requiredFlag(parsed, "--body-file"), dependencies, 16 * 1024 * 1024);
      return { response: success(command, await requestControl(config, "/control/document/save", { ...documentReference(parsed.positionals[0]!), body, expectedBodyRevision,
        ...(optionalFlag(parsed, "--actor") ? { actor: optionalFlag(parsed, "--actor"), ...signature } : "agentId" in signature ? { agentId: signature.agentId } : {}) })), exitCode: 0 };
    }

    if (command === "visual") {
      return { response: success(command, await requestControl(config, "/control/review/visual", { ...documentReference(parsed.positionals[0]!), threadId: parsed.positionals[1], mode: optionalFlag(parsed, "--mode") ?? "overview", ...(optionalFlag(parsed, "--history") ? { history: Number(optionalFlag(parsed, "--history")) } : {}), offset: Number(optionalFlag(parsed, "--offset") ?? 0) })), exitCode: 0 };
    }
    if (command === "pending") {
      const actor = requiredFlag(parsed, "--actor");
      return { response: success(command, await requestControl(config, "/control/review/pending", { ...documentReference(parsed.positionals[0]!), actor, ...signature, ...readOptions(parsed), ...(optionalFlag(parsed, "--consumer") ? { consumer: optionalFlag(parsed, "--consumer") } : {}) })), exitCode: 0 };
    }
    if (command === "thread" || command === "threads") {
      const beforeSequence = optionalFlag(parsed, "--before-sequence");
      const limit = optionalFlag(parsed, "--limit");
      const request = {
        ...documentReference(parsed.positionals[0]!), ...readOptions(parsed),
        ...(command === "thread" ? { threadId: parsed.positionals[1]! } : {}),
        ...(command === "threads" && optionalFlag(parsed, "--status") ? { status: optionalFlag(parsed, "--status") } : {}),
        ...(beforeSequence ? { beforeSequence: positiveInteger(beforeSequence, "--before-sequence") } : {}),
        ...(limit ? { limit: positiveInteger(limit, "--limit") } : {}),
      };
      return { response: success(command, await requestControl(config, `/control/review/${command}`, request)), exitCode: 0 };
    }
    if (["reply", "resolve", "reopen", "edit", "delete"].includes(command)) {
      const actor = requiredFlag(parsed, "--actor");
      const expectedThreadSequence = optionalFlag(parsed, "--expected-thread-sequence");
      const body = (command === "reply" || command === "edit") ? await bodyFile(requiredFlag(parsed, "--body-file"), dependencies) : undefined;
      return {
        response: success(command, await requestControl(config, `/control/review/${command}`, {
          ...documentReference(parsed.positionals[0]!), threadId: parsed.positionals[1]!, actor, ...signature,
          ...(["edit", "delete"].includes(command) ? { targetId: parsed.positionals[2]! } : {}),
          operationId: requiredFlag(parsed, "--operation-id"),
          ...(body === undefined ? {} : { body }),
          ...(expectedThreadSequence ? { expectedThreadSequence: positiveInteger(expectedThreadSequence, "--expected-thread-sequence") } : {}),
        })),
        exitCode: 0,
      };
    }
    if (command === "acknowledge") {
      const actor = requiredFlag(parsed, "--actor");
      return {
        response: success(command, await requestControl(config, "/control/review/acknowledge", {
          ...documentReference(parsed.positionals[0]!), actor, ...signature, cursor: requiredFlag(parsed, "--cursor"), operationId: requiredFlag(parsed, "--operation-id"),
          ...(optionalFlag(parsed, "--consumer") ? { consumer: optionalFlag(parsed, "--consumer") } : {}),
        })),
        exitCode: 0,
      };
    }
    if (command === "comment") {
      const body = await bodyFile(requiredFlag(parsed, "--body-file"), dependencies);
      return {
        response: success(command, await requestControl(config, "/control/review/comment", {
          ...documentReference(parsed.positionals[0]!), actor: requiredFlag(parsed, "--actor"), ...signature, quote: requiredFlag(parsed, "--quote"), body,
          operationId: requiredFlag(parsed, "--operation-id"),
          ...(optionalFlag(parsed, "--candidate-id") ? { candidateId: optionalFlag(parsed, "--candidate-id") } : {}),
          ...(optionalFlag(parsed, "--expected-body-revision") ? { expectedBodyRevision: optionalFlag(parsed, "--expected-body-revision") } : {}),
        })),
        exitCode: 0,
      };
    }
    if (command.startsWith("folio.")) {
      const action = command.slice("folio.".length);
      if (action === "sync") return { response: success(command, await requestControl(config, "/control/folio/sync", {})), exitCode: 0 };
      if (action === "list") {
        return { response: success(command, await requestControl(config, "/control/folio/list", {
          ...(optionalFlag(parsed, "--view") ? { view: optionalFlag(parsed, "--view") } : {}),
          ...(optionalFlag(parsed, "--sort") ? { sort: optionalFlag(parsed, "--sort") } : {}),
          ...((parsed.flags.has("--open-threads") || parsed.flags.has("--needs-attention")) ? { needsAttention: true } : {}),
          ...(parsed.flags.has("--missing") ? { missing: true } : {}),
          ...(optionalFlag(parsed, "--query") ? { query: optionalFlag(parsed, "--query") } : {}),
          ...(optionalFlag(parsed, "--directory") ? { directory: optionalFlag(parsed, "--directory") } : {}),
          ...(optionalFlag(parsed, "--agent-id") ? { agentId: optionalFlag(parsed, "--agent-id") } : {}),
          ...(optionalFlag(parsed, "--role-id") ? { roleId: optionalFlag(parsed, "--role-id") } : {}),
          ...(optionalFlag(parsed, "--repository") ? { repository: optionalFlag(parsed, "--repository") } : {}),
        })), exitCode: 0 };
      }
      if (["add", "archive", "restore"].includes(action)) {
        return { response: success(command, await requestControl(config, `/control/folio/${action}`, { ...localFolioSelection(parsed.positionals), ...(parsed.flags.has("--confirm") ? { confirmed: true } : {}), ...(action === "archive" ? {} : await caller()) })), exitCode: 0 };
      }
      if (action === "pin") {
        return { response: success(command, await requestControl(config, "/control/folio/pin", { ...localFolioSelection(parsed.positionals), pinned: !parsed.flags.has("--off") })), exitCode: 0 };
      }
      if (action === "locate") {
        const documentId = localDocumentId(parsed.positionals[0]!);
        return { response: success(command, await requestControl(config, "/control/folio/locate", { ...(documentId ? { documentId } : { path: resolve(parsed.positionals[0]!) }), target: resolve(requiredFlag(parsed, "--new-path")) })), exitCode: 0 };
      }
      if (action === "settings") {
        const retention = optionalFlag(parsed, "--retention");
        if (retention !== undefined && !parsed.flags.has("--confirm")) usage("Changing archive retention requires --confirm.");
        const setting = retention === undefined ? {} : retention === "forever" ? { retention: { mode: "forever" } } : retention === "immediate" ? { retention: { mode: "immediate" } } : { retention: { mode: "days", days: positiveInteger(retention, "--retention") } };
        return { response: success(command, await requestControl(config, "/control/folio/settings", { ...setting, ...(parsed.flags.has("--confirm") ? { confirmed: true } : {}) })), exitCode: 0 };
      }
      if (action === "export") {
        const output = resolve(requiredFlag(parsed, "--output"));
        const packageData = await requestControl(config, "/control/folio/export", localFolioSelection(parsed.positionals));
        await writeExport(output, `${JSON.stringify(packageData)}\n`, parsed.flags.has("--overwrite"));
        return { response: success(command, { output }), exitCode: 0 };
      }
      if (action === "import") {
        const packagePath = requiredFlag(parsed, "--package");
        let packageData: unknown;
        try { packageData = JSON.parse(await readBoundedInput(packagePath, 32 * 1024 * 1024)); }
        catch (cause) { if (!(cause instanceof SyntaxError)) throw cause; throw new ControlRequestError("invalid_package", `Unable to read package: ${cause instanceof Error ? cause.message : String(cause)}`, 400); }
        return { response: success(command, await requestControl(config, "/control/folio/import", { package: packageData, directory: resolve(requiredFlag(parsed, "--directory")) })), exitCode: 0 };
      }
    }
    usage();
  } catch (cause) {
    const usageError = cause instanceof CliUsageError;
    const coded = cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
      ? (cause as { code: string }).code
      : undefined;
    const code = usageError ? "usage" : coded ?? (cause instanceof ControlRequestError ? cause.code : "command_failed");
    const uncertain = cause && typeof cause === "object" && (cause as { details?: { outcome?: string } }).details?.outcome === "outcome_unknown";
    let reported = completed.length ? operationError(cause, { outcome: uncertain ? "outcome_unknown" : "partially_applied", completed }) : cause;
    if (["turn.takeover", "turn.assign", "turn.resume"].includes(command)) reported = operationError(reported, {
      instructions: [code === "daemon_unreachable" || code === "transport_unavailable"
        ? "The local connection could not be verified; the daemon may still be healthy. A network-restricted sandbox can block localhost. Use only an authorized connection or permission retry; do not change session permissions or replace the daemon to bypass this boundary. Retry the same handoff after restoring access."
        : uncertain ? "The result is unconfirmed. Retry the identical handoff command; its receipt verifies the receiver without repeating assignment. For an explicit takeover, inspect turn status before retrying."
        : "Stop and report this result. For a stale, used or expired handoff, copy a fresh prompt; never change the expected recipient to force takeover. For an unavailable host, restore the Tether plugin connection and retry the same command."],
    });
    return { response: failure(command, reported, code), exitCode: usageError ? 2 : 1 };
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const result = await runCli(argv);
  process.stdout.write(`${JSON.stringify(result.response)}\n`);
  return result.exitCode;
}

if (import.meta.main) process.exitCode = await main();
