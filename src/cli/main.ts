#!/usr/bin/env -S bun --no-env-file
import { tetherCommand } from "../server/command";
import { isSessionIdentity, sessionHost } from "../hosts/routes/local";
import { agentError, errorFacts, type ErrorFacts } from "../shared/errors";
import { diagnosticText, errorDetails, operationError } from "../shared/diagnostics";
import { commandResult } from "./results";
import { lstat, realpath, readFile, readlink, unlink, rename } from "node:fs/promises";
import { readBoundedInput, writeExport } from "./io";
import { agentView, checkRequired, verbFlags, verbNamed, words, type Verb } from "../shared/operations";
import { PASEO_PLUGIN_ENV, PASEO_PLUGIN_RELOAD, PASEO_PLUGIN_VERSION } from "../../integrations/paseo/shared/plugin-version";
import { usageText, commandSpecs, commandPrefix, CliUsageError, parseCommand, requiredFlag, optionalFlag, focusPreference, positiveInteger, usage } from "./commands";
import { dirname, resolve, join } from "node:path";
import { homedir } from "node:os";
import { resolveConfig, type TetherConfig } from "../server/config";
import { cancelLaunch, controlRecentsLaunch, controlRequest, ControlRequestError, ensureDaemon, restartDaemon, startService, statusDaemon, stopDaemon, waitUntilStopped } from "../server/lifecycle";
import { createBrowserHost } from "../hosts/browser";
import { createCmuxHost, CmuxHostAdapter, CmuxHostError, isSupportedCmuxVersion, MINIMUM_CMUX_VERSION } from "../hosts/cmux";
import { cmuxBridgeStatus, startCmuxBridge, stopCmuxBridge, type CmuxBridgeStatus } from "../hosts/cmux-bridge";
import type { HostAdapter } from "../hosts/host-adapter";
import { PASEO_HOST, PaseoHostAdapter, paseoLaunchTarget } from "../hosts/paseo";
import type { ProtocolResponse } from "../shared/contracts";
import { removeWaveWidgets, uninstallWave, type WaveCleanupOptions } from "../hosts/wave-cleanup";
import { bundleDoctor, bundleReport, reconcileBundle, removeBundle, reloadLine, type BundleOptions, type BundleOutcome } from "./bundle";
import { agentSetupGuidance, hostPreference, readHostPreference, releaseNotesDocument, saveHostPreference, welcomeGuide, type HostPreference } from "./setup";
import { backupState, restoreState } from "./backup";
import { installVerifiedRelease, readUpdateTrust } from "../releases/verified-update";
import { localDay, readUpdateState, UpdateService, writeUpdateState } from "../server/updates";
import { discoverHosts } from "./host-discovery";
import { removeManagedPaseo } from "./paseo-setup";
import { ISSUED_AGENT, ISSUED_AGENT_CLI } from "../server/agent-news";
import { runtimeRoot } from "../runtime-paths";
import { needsConversion, readStoreUpgrade, StoreNeedsConversionError } from "../storage/conversion";
import type { RecoveryView } from "../hosts/recovery";
import { cmuxStartupStatus, setupCmux, enableStartup, disableStartup, refreshCmuxHook, startupStatus } from "./startup";

export type CliDependencies = {
  harnessSetup?: BundleOptions;
  waveCleanup?: WaveCleanupOptions;
  config?: TetherConfig;
  open?: (url: string) => Promise<void>;
  readBody?: (path: string) => Promise<string>;
  host?: HostAdapter;
  cmuxHost?: CmuxHostAdapter;
  readCmuxBridgeStatus?: (config: TetherConfig) => Promise<CmuxBridgeStatus>;
  /** Environment for host agent IDs; defaults to process.env. */
  env?: Record<string, string | undefined>;
};

/**
 * The agent session running this command, from its host's environment: Paseo, Claude Code or
 * Codex. Without one the service issues an ID, which the agent passes back as --agent.
 */
export function sessionAgent(env: Record<string, string | undefined> = process.env): string | undefined {
  const paseo = env.PASEO_AGENT_ID?.trim(), claude = env.CLAUDE_CODE_SESSION_ID?.trim(), codex = env.CODEX_THREAD_ID?.trim();
  if (paseo) return `paseo:${paseo}`;
  if (claude) return `claude:${claude}`;
  if (codex) return `codex:${codex}`;
  return undefined;
}

/** The host that delivers Go to an agent session: its Paseo daemon, or the cmux surface or terminal it runs in. */
async function sessionHostId(agent: string, env: Record<string, string | undefined>): Promise<string | undefined> {
  if (!agent.startsWith("paseo:")) return isSessionIdentity(agent) ? sessionHost(env) : undefined;
  return env.TETHER_PASEO_HOST_ID ?? await paseoHostId(env).catch(() => undefined);
}

/** The local Paseo daemon's ID, which scopes Go registrations to this host. */
async function paseoHostId(env: Record<string, string | undefined> = process.env): Promise<string> {
  const raw = env.PASEO_HOME ?? join(homedir(), ".paseo");
  const path = join(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw, "server-id");
  return (await readFile(path, "utf8")).trim();
}

function createPaseoHost(config: TetherConfig): PaseoHostAdapter {
  return new PaseoHostAdapter({ enqueue: intent => controlRequest(config, `/control/hosts/${PASEO_HOST}/enqueue`, intent) });
}

async function paseoConnected(config: TetherConfig): Promise<boolean> {
  try { return (await controlRequest<{ listening?: unknown }>(config, `/control/hosts/${PASEO_HOST}/status`, {}, { start: false })).listening === true; }
  catch { return false; }
}

/** Checks and tests set TETHER_SUPPRESS_BROWSER=1 so nothing opens on the user's screen. A host the caller injects is
 * its own, never the user's, so it still receives the view. */
function showsView(dependencies: CliDependencies): boolean {
  return process.env.TETHER_SUPPRESS_BROWSER !== "1" || dependencies.host !== undefined;
}

async function launchHost(dependencies: CliDependencies, preference: HostPreference = "auto", config?: TetherConfig): Promise<HostAdapter> {
  if (dependencies.host) return dependencies.host;
  if (preference === "browser") return createBrowserHost({ open: dependencies.open });
  if (preference === "paseo") {
    if (!config) throw new ControlRequestError("invalid_request", "Paseo launches require daemon configuration.", 400);
    return createPaseoHost(config);
  }
  if (preference === "cmux") {
    const host = dependencies.cmuxHost ?? createCmuxHost();
    if (!await host.detect()) throw new ControlRequestError("cmux_required", "Launch from cmux, or explicitly select --host browser.", 400);
    return host;
  }
  if (!dependencies.open) {
    // Paseo is checked first: a Paseo daemon started from another host's
    // terminal inherits that host's environment, and the innermost host wins.
    if (config && paseoLaunchTarget() && await paseoConnected(config)) return createPaseoHost(config);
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

function failure(command: string, cause: unknown, code: string, facts: ErrorFacts): ProtocolResponse<never> {
  const details = errorDetails(cause);
  const message = diagnosticText(cause instanceof Error ? cause.message : String(cause));
  const evidence = details.diagnostic as Record<string, unknown> | undefined;
  if (evidence && evidence.message === message && Object.keys(evidence).every(key => key === "message" || key === "code") && (evidence.code === undefined || evidence.code === code)) delete details.diagnostic;
  return {
    protocol: 1,
    ok: false,
    command,
    error: { code, message, details: { ...details, ...facts } },
  };
}

async function launchFailure(config: TetherConfig, url: string, cause: unknown, resumeId?: string): Promise<unknown> {
  try { await cancelLaunch(config, url, resumeId); }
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

/**
 * `wait`: chain the service's bounded waits until the human presses this agent's Go, or the
 * overall timeout passes. A daemon that restarts or a laptop that sleeps is a reconnect, not a failure.
 */
async function waitForGo(config: TetherConfig, input: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let after = input.after, failures = 0, issued: Record<string, unknown> = {};
  type Waited = { turn: { signalId: string; cursor: string; path: string; agentId: string } | null; cursor?: string; stopped?: true; review?: unknown; agent?: string; news?: string };
  while (true) {
    const seconds = Math.max(0, Math.min(25_000, deadline - Date.now())) / 1000;
    let result: Waited;
    try {
      result = await controlRequest<Waited>(config, "/control/wait", { ...input, ...(after === undefined ? {} : { after }), timeout: seconds }, { timeoutMs: seconds * 1000 + 10_000 });
      failures = 0;
      // Later waits sign with the ID the service issued on the first.
      if (result.agent) { input.agent = result.agent; issued = { agent: result.agent, news: result.news }; }
    } catch (cause) {
      // `tether daemon stop` is deliberate: exit rather than start the service again.
      if (cause instanceof ControlRequestError && cause.code === "service_stopped") return { ...issued, turn: null, stopped: true };
      const transient = cause instanceof ControlRequestError && (cause.status === 503 || cause.code === "transport_unavailable" || cause.code === "daemon_unavailable" || cause.incomplete);
      if (!transient || Date.now() >= deadline) throw cause;
      failures += 1;
      await Bun.sleep(Math.min(1_000 * Math.min(failures, 30), deadline - Date.now()));
      continue;
    }
    if (result.stopped) return { ...issued, turn: null, stopped: true };
    const turn = result.turn;
    if (turn) {
      const received = await controlRequest<{ received: boolean }>(config, "/control/turn/received", { path: turn.path, agentId: turn.agentId, signalId: turn.signalId }, { start: false })
        .then(value => value.received, () => false);
      return { ...issued, turn: { doc: turn.path, cursor: turn.cursor }, ...(result.review === undefined ? {} : { review: result.review }),
        ...(received ? {} : { news: [issued.news, "Tether couldn't confirm it delivered this turn, so it may come again."].filter(Boolean).join(" ") }) };
    }
    after = result.cursor;
    if (Date.now() >= deadline) return { ...issued, turn: null, cursor: result.cursor };
  }
}

/** What an agent verb prints: a read's data, a change's news as its sentence or as data, or `ok`. */
function rendered(verb: Verb, result: unknown): string {
  const view = agentView(verb, result);
  return !view ? "ok" : "text" in view ? view.text : JSON.stringify(view.data);
}

/**
 * A verb's route body from its command line: each word from its positional or flag, a document
 * as an absolute path or id:UUID, `--body-file` read into `body`, and the calling session as `agent`.
 */
async function verbInput(verb: Verb, parsed: ReturnType<typeof parseCommand>, dependencies: CliDependencies, env: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const input: Record<string, unknown> = {}, { positionals, flags } = verbFlags(verb);
  const document = (value: string) => localDocumentId(value) ? value : resolve(value);
  for (const [index, word] of positionals.entries()) {
    const value = parsed.positionals[index]!;
    input[word] = word === "doc" ? verb.name === "add" ? parsed.positionals.map(document) : document(value) : word === "to" ? resolve(value) : value;
  }
  for (const [flag, word] of flags) {
    const value = parsed.flags.get(flag);
    if (value === undefined) continue;
    if (word === "body-file") {
      if (parsed.flags.has("--body")) throw new CliUsageError(`Pass --body or --body-file, not both. Usage: ${verb.usage}`);
      input.body = await bodyFile(value as string, dependencies);
    } else if (word === "timeout") {
      if (!Number.isFinite(Number(value)) || Number(value) < 0) throw new CliUsageError(`--timeout is a number of seconds. Usage: ${verb.usage}`);
      input.timeout = Number(value);
    } else input[word] = words[word]!.cli === "switch" ? true : value;
  }
  try { checkRequired(verb, input); }
  catch (cause) { throw new CliUsageError(`${(cause as Error).message} Usage: ${verb.usage}`); }
  input.agent ??= sessionAgent(env);
  if (input.agent === undefined) delete input.agent;
  if (verb.name === "join" && !isSessionIdentity(input.agent)) throw new CliUsageError("Run join from your own agent session: Paseo, Claude Code or Codex.");
  if ((verb.name === "add" || verb.name === "join") && typeof input.agent === "string") {
    const hostId = await sessionHostId(input.agent, env);
    if (hostId) input.hostId = hostId;
  }
  return input;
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

/** A command whose contract to the Paseo plugin changed refuses an older plugin; its `usage` code makes that plugin say to reload. */
function requireCurrentPaseoPlugin(env: Record<string, string | undefined>): void {
  if (env[PASEO_PLUGIN_ENV] !== PASEO_PLUGIN_VERSION) throw new CliUsageError(PASEO_PLUGIN_RELOAD);
}

/**
 * `output` is what the command prints for an agent verb: a read's data, a change's news, or
 * `ok`; `--json` prints the whole response instead. Other commands print the response.
 */
export async function runCli(argv = process.argv.slice(2), dependencies: CliDependencies = {}): Promise<{ response: ProtocolResponse; exitCode: number; output?: string }> {
  let command = commandPrefix(argv).name;
  const verb = verbNamed(command), json = argv.includes("--json");
  const completed: Array<{ step: string; path?: string }> = [];
  try {
    if (argv.length === 1 && argv[0] === "--help") {
      return { response: success("help", { usage: usageText, commands: [...new Set(Object.keys(commandSpecs).map(name => name.split(".")[0]))] }), exitCode: 0 };
    }
    if (argv.length === 2 && argv[1] === "--help") {
      const commands = Object.values(commandSpecs).filter(spec => spec.name.startsWith(`${argv[0]}.`)).map(({ name, usage }) => ({ name, usage }));
      if (commands.length) return { response: success("help", { command: argv[0], usage: commandSpecs[argv[0]!]?.usage ?? `tether ${argv[0]} <command> [arguments] [flags]`, commands }), exitCode: 0 };
    }
    const parsed = parseCommand(argv);
    command = parsed.spec.name;
    if (parsed.help) return { response: success("help", { command, usage: parsed.spec.usage, ...(verb ? { description: verb.description, output: verb.readOnly ? "Prints the data as JSON; --json wraps it in the protocol envelope." : "Prints what the change did, or ok; --json prints the whole result." } : {}), ...(command === "setup" ? { agentSetup: agentSetupGuidance } : {}) }), exitCode: 0 };
    const config = dependencies.config ?? resolveConfig();
    const env = dependencies.env ?? process.env;
    // The calling agent's session and its host, so the service can give it a Go button; humans send nothing.
    const caller = async (): Promise<{ agent?: string; hostId?: string }> => {
      const agent = sessionAgent(env);
      if (!agent) return {};
      const hostId = await sessionHostId(agent, env);
      return { agent, ...(hostId ? { hostId } : {}) };
    };
    const requestControl: typeof controlRequest = async (localConfig, route, input = {}, options) =>
      controlRequest(localConfig, route, input, { ...options, automatic: options?.automatic ?? (dependencies.env ?? process.env).TETHER_AUTOMATIC === "1" });
    if (command === "cmux.setup") return { response: success(command, await setupCmux(config, { noShell: parsed.flags.has("--no-shell") })), exitCode: 0 };
    if (command === "startup.status") return { response: success(command, await startupStatus(config)), exitCode: 0 };
    if (command === "startup.enable") return { response: success(command, await enableStartup(config)), exitCode: 0 };
    if (command === "startup.disable") return { response: success(command, await disableStartup(config)), exitCode: 0 };
    if (command === "cmux.attach") {
      // Called by the cmux shell hook with that terminal's fresh authority.
      if (!process.env.CMUX_SOCKET_CAPABILITY || !process.env.CMUX_SOCKET_PATH) throw new ControlRequestError("cmux_required", "Run this from a cmux terminal.", 400);
      const automatic = parsed.flags.has("--automatic");
      if (automatic && await (await import("../server/start-policy")).deliberatelyStopped(config)) return { response: success(command, { attached: false, reason: "daemon_stopped" }), exitCode: 0 };
      await ensureDaemon({ config, background: true, automatic });
      await startCmuxBridge(config, process.env);
      await refreshCmuxHook(config).catch(() => false);
      return { response: success(command, { attached: true }), exitCode: 0 };
    }
    if (command === "resume") {
      const inspect = parsed.flags.has("--inspect");
      const cmux = dependencies.cmuxHost ?? createCmuxHost();
      if (!await cmux.detect()) throw new ControlRequestError("cmux_required", "tether resume recovers cmux panes. Run it from a cmux terminal.", 400);
      const host = await launchHost({ ...dependencies, host: dependencies.host ?? cmux }, "cmux");
      if (!host.recoverViews) throw new ControlRequestError("invalid_request", "This host does not support in-place recovery.", 400);
      // Verify service availability before inspecting the host; inspection never starts it.
      await requestControl(config, "/control/recovery/views", { keys: [] }, { start: !inspect });
      if (!inspect && !dependencies.host) await startCmuxBridge(config, process.env, cmuxBridgeOptions(host));
      return { response: success(command, await host.recoverViews(async keys => (await requestControl<{ views: RecoveryView[] }>(config, "/control/recovery/views", { keys }, { start: false })).views, inspect)), exitCode: 0 };
    }
    const selectedHost = parsed.flags.has("--host") ? hostPreference(optionalFlag(parsed, "--host")!) : ["open", "recent", "recents", "folio", "setup"].includes(command) ? await readHostPreference(config) : "auto";
    if (command === "backup") return { response: success(command, await backupState(config, requiredFlag(parsed, "--output"))), exitCode: 0 };
    if (command === "restore") return { response: success(command, await restoreState(requiredFlag(parsed, "--source"), requiredFlag(parsed, "--directory"))), exitCode: 0 };
    if (command === "uninstall") {
      if (!process.env.TETHER_INSTALL_ROOT) throw new ControlRequestError("source_checkout", "This command removes a managed installation, not a source checkout.", 400);
      if ((await statusDaemon(config)).running) throw new ControlRequestError("service_running", `Save your work and quit Tether before uninstalling: ${tetherCommand("daemon stop")}`, 409);
      const startup = await disableStartup(config);
      if (!startup.unloaded) throw new Error(`The login startup job could not be unloaded; installation was preserved. Retry: ${tetherCommand("startup disable")}`);
      completed.push({ step: "login_item_removed" });
      const root = dirname(dirname(runtimeRoot()));
      const installation = JSON.parse(await readFile(resolve(root, "install.json"), "utf8"));
      if (typeof installation.binDirectory !== "string") throw new Error("Missing installation metadata.");
      // A command link that no longer leads to this installation isn't Tether's to remove; a changed one is named.
      const commands: string[] = [], kept: string[] = [];
      for (const name of ["tether", "mdreview"]) {
        const path = resolve(installation.binDirectory, name);
        const target = await readlink(path).catch(() => null);
        const leadsHere = target !== null && await realpath(resolve(dirname(path), target)).catch(() => null) === await realpath(resolve(root, "current", name));
        if (leadsHere) commands.push(path);
        else if (await lstat(path).then(() => true, () => false)) kept.push(`${path} now points somewhere else, so uninstall left it.`);
      }
      const bundle = await removeBundle(config, dependencies.harnessSetup);
      if (bundle.removed.length) completed.push({ step: "agent_host_plugins_removed" });
      kept.unshift(...bundle.kept);
      const paseo = await removeManagedPaseo((await discoverHosts()).find(host => host.id === "paseo")!);
      if (paseo.removed) completed.push({ step: "paseo_plugin_removed" });
      if (paseo.kept) kept.push(paseo.kept);
      if ((await removeWaveWidgets(dependencies.waveCleanup)).length) completed.push({ step: "wave_launchers_removed" });
      for (const path of commands) { await unlink(path); completed.push({ step: "command_removed", path }); }
      const retained = resolve(root, `uninstalled-${Date.now()}`);
      await rename(resolve(root, "current"), retained);
      return { response: success(command, { removedCommands: commands, retainedInstallation: retained, privateData: config.configDir,
        removed: bundle.removed,
        message: [...kept, "Documents, private reviews, agent skills, and release files are retained. Reinstall to restore command launchers."].join(" ") }), exitCode: 0 };
    }
    if (command === "update") {
      if (!process.env.TETHER_INSTALL_ROOT) throw new ControlRequestError("source_checkout", "Source checkouts update through Git. Use the release installer for a managed installation.", 400);
      if (parsed.flags.has("--check")) {
        const checked = (await statusDaemon(config)).running
          ? await requestControl(config, "/control/updates/check", {}, { timeoutMs: 60_000 })
          : await new UpdateService({ config, root: runtimeRoot() }).status(true);
        return { response: success(command, checked), exitCode: 0 };
      }
      if ((await statusDaemon(config)).running) throw new ControlRequestError("service_running", `Save your work and quit Tether before updating: ${tetherCommand("daemon stop")}`, 409);
      const root = runtimeRoot();
      await readUpdateTrust(root);
      const output = resolve(config.configDir, "..", `backup-before-update-${Date.now()}`);
      const backup = await backupState(config, output);
      completed.push({ step: "backup_created", path: backup.directory });
      const version = optionalFlag(parsed, "--version");
      const log = await installVerifiedRelease(root, config, version);
      return { response: success(command, { backup, message: log, next: `Start the updated release: ${tetherCommand("daemon start")}` }), exitCode: 0 };
    }
    const bundleOptions = (port?: number): BundleOptions => ({ ...dependencies.harnessSetup, ...(port ? { port } : {}),
      skip: (dependencies.env ?? process.env).TETHER_SETUP_SKIP?.split(",").filter(Boolean) ?? dependencies.harnessSetup?.skip });
    if (command === "doctor") {
      const upgrade = await readStoreUpgrade(config).catch(() => null);
      const { paseoReload } = await readUpdateState(config);
      const conversion = needsConversion(config) ? new StoreNeedsConversionError({ config, failure: upgrade?.state === "failed" ? upgrade : undefined }) : undefined;
      const daemon = await statusDaemon(config);
      const bundle = await bundleDoctor(config, bundleOptions(daemon.origin ? Number(new URL(daemon.origin).port) : undefined));
      return { response: success(command, { platform: process.platform, architecture: process.arch, runtime: Bun.version,
        configDirectory: config.configDir, hostPreference: await readHostPreference(config).catch(cause => ({ error: errorDetails(cause) })), daemon, bundle,
        ...(conversion ? { storeNeedsConversion: true } : {}), ...(upgrade ? { storeUpgrade: upgrade } : {}),
        report: [
          ...(conversion ? [conversion.message] : []),
          ...(bundle.differences.length ? bundle.differences.map(item => item.message) : ["Everything Tether installs is in place."]),
          ...bundle.notFound,
          ...bundle.hosts.filter(item => item.state !== "not_found").map(item => item.message),
          // Last, and dated: what the update did then. A step that failed then is current only if a difference above says so.
          ...(upgrade?.state === "done" ? [`On ${localDay(upgrade.at)}, the update from the earlier version did this (history, not the current state):`, ...upgrade.report.map(line => `  ${line}`)] : []),
          ...(paseoReload ? [`On ${localDay(paseoReload.at)}, the update${paseoReload.version ? ` to ${paseoReload.version}` : ""} did this (history, not the current state):`, `  ${paseoReload.line}`] : []),
        ],
        cmux: (await runCli(["cmux", "status"], dependencies)).response,
      }), exitCode: 0 };
    }
    if (command === "setup") {
      // The service's port goes into each host's plugin, so the service must be running.
      const daemon = await ensureDaemon({ config });
      const setupOutcomes: BundleOutcome[] = [];
      if (parsed.flags.has("--host")) {
        const previousHost = await readHostPreference(config);
        await saveHostPreference(config, selectedHost);
        completed.push({ step: "host_preference_saved", path: resolve(config.configDir, "launch.json") });
        if (previousHost !== selectedHost) {
          const messages: Record<HostPreference, string> = {
            auto: "Tether now chooses where to open documents.",
            browser: "Tether now opens documents in your browser.",
            cmux: "Tether now opens documents in cmux.",
            paseo: "Tether now opens documents in Paseo.",
          };
          setupOutcomes.push({ part: "host_preference", state: "changed", message: messages[selectedHost] });
        }
      }
      for (const name of ["agent-skills.json", "tetherball-offer.json"]) {
        const path = resolve(config.configDir, name);
        try { await unlink(path); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue; throw cause; }
        completed.push({ step: "obsolete_skill_record_removed", path });
      }
      const guide = (await welcomeGuide(config)).path, firstRun = !await Bun.file(guide).exists();
      const { outcomes, defaultProfile } = await reconcileBundle(config, "setup", bundleOptions(Number(new URL(daemon.origin).port)));
      if (await Bun.file(guide).exists()) await requestControl(config, "/control/add", { doc: [guide] });
      // A newcomer starts with the guide; the release notes are for people updating.
      if (firstRun) await writeUpdateState(config, { releaseNotesShown: (await releaseNotesDocument(config))?.version ?? null });
      const release = await readFile(resolve(runtimeRoot(), "release.json"), "utf8").then(JSON.parse).catch(() => null);
      const trusted = Boolean(process.env.TETHER_INSTALL_ROOT) && await Promise.all(["update-root.json", "update-trust.json"].map(name => readFile(resolve(runtimeRoot(), name), "utf8").then(JSON.parse))).then(() => true, () => false);
      const updates = { configured: trusted, version: release?.version ?? null, next: trusted ? `Signed update channel configured. Run ${tetherCommand("update --check")} to verify current service availability.` : "This source checkout or local package has no configured signed update channel." };
      return { response: success(command, { path: guide, bundle: outcomes, report: bundleReport([...outcomes, ...setupOutcomes]), defaultProfile, hostPreference: selectedHost, updates,
        next: reloadLine }), exitCode: 0 };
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
        if (!path) throw new ControlRequestError("recent_unavailable", `Recent Markdown file ${index} is unavailable.`, 404);
      }
      if (!path) usage();
      const documentId = localDocumentId(path);
      const canonicalPath = documentId ? undefined : await realpath(resolve(path));
      const host = await launchHost(dependencies, selectedHost, config);
      const target = host.launchTarget?.();
      const resumeId = optionalFlag(parsed, "--resume");
      const launch = await requestControl<{ url: string; expiresAt?: number; path: string; documentId: string; go?: unknown }>(config, "/control/launch", {
        ...(documentId ? { documentId } : { path: canonicalPath }), ...(target ? { target } : {}), ...(resumeId ? { resumeId } : {}), ...(parsed.flags.has("--restore") ? { restoreArchived: true } : {}),
        ...(argv[0] === "open" ? await caller() : {}),
      });
      completed.push({ step: "registered", path: launch.path });
      if (host.id === "cmux" && !dependencies.host) {
        try { await startCmuxBridge(config, process.env, cmuxBridgeOptions(host)); }
        catch (cause) { throw await launchFailure(config, launch.url, cause, resumeId); }
      }
      let notified = false;
      const show = showsView(dependencies);
      if (show) {
        try {
          const result = await host.openView({ url: launch.url + (parsed.flags.has("--open-threads") ? "#tether-threads" : ""), path: launch.path, ...(documentId || host.id === "paseo" ? { documentId: launch.documentId } : {}), kind: "document", focus, allowFocusedFallback: focus, target });
          if (result?.launchConsumed === false) await cancelLaunch(config, launch.url, resumeId);
          notified = result?.notified === true;
        }
        catch (cause) { throw await launchFailure(config, launch.url, cause, resumeId); }
      }
      return { response: success(argv[0], { path: launch.path, ...(launch.expiresAt === undefined ? {} : { expiresAt: launch.expiresAt }), opened: show && !notified, ...(notified ? { notified: true } : {}), ...(launch.go ? { go: launch.go } : {}) }), exitCode: 0 };
    }
    if (verb) {
      const input = await verbInput(verb, parsed, dependencies, env);
      const send = () => requestControl<Record<string, unknown>>(config, `/control/${verb.name}`, input);
      // A handoff's receipt is durable: when join's answer was lost, asking again returns it without assigning twice.
      const result = verb.name === "wait" ? await waitForGo(config, input, input.timeout === undefined ? Infinity : Number(input.timeout) * 1000)
        : verb.name === "join" ? await send().catch(cause => errorDetails(cause).outcome !== "outcome_unknown" ? Promise.reject(cause)
          : send().catch(retry => { throw operationError(retry, { outcome: "outcome_unknown" }); }))
        : await send();
      // The service's news names the tools' `agent` argument; the CLI names its flag.
      if (typeof result.news === "string") result.news = result.news.replace(ISSUED_AGENT, ISSUED_AGENT_CLI);
      // Inside Paseo, an agent's addition names the document on its workspace's Tether button.
      if (verb.name === "add" && !dependencies.host && paseoLaunchTarget() !== undefined && await paseoConnected(config)) {
        for (const path of result.added as string[]) await createPaseoHost(config).announce(path);
      }
      return { response: success(command, result), exitCode: 0, ...(json ? {} : { output: rendered(verb, result) }) };
    }
    if (command === "recents" || command === "folio") {
      const focus = focusPreference(parsed);
      const host = await launchHost(dependencies, selectedHost, config);
      const target = host.launchTarget?.();
      const launch = await controlRecentsLaunch(config, target);
      // Embedders consume the URL themselves; no host placement or bridge startup.
      if (parsed.flags.has("--url")) {
        if (selectedHost === "paseo") requireCurrentPaseoPlugin(dependencies.env ?? process.env);
        return { response: success(command, { url: launch.url, ...(launch.expiresAt === undefined ? {} : { expiresAt: launch.expiresAt }) }), exitCode: 0 };
      }
      let notified = false;
      const show = showsView(dependencies);
      try {
        if (host.id === "cmux" && !dependencies.host) await startCmuxBridge(config, process.env, cmuxBridgeOptions(host));
        if (show) {
          const result = await host.openView({ url: launch.url, kind: "recents", focus, allowFocusedFallback: focus, target });
          if (result?.launchConsumed === false) await cancelLaunch(config, launch.url);
          notified = result?.notified === true;
        }
      } catch (cause) {
        throw await launchFailure(config, launch.url, cause);
      }
      return { response: success(command, { ...(launch.expiresAt === undefined ? {} : { expiresAt: launch.expiresAt }), opened: show && !notified, ...(notified ? { notified: true } : {}) }), exitCode: 0 };
    }
    if (command === "paseo.chat") {
      const input = JSON.parse(await readBoundedInput(parsed.positionals[0]!, 32 * 1024 * 1024));
      return { response: success(command, await controlRequest(config, "/control/chat", input, { automatic: true, timeoutMs: 30_000 })), exitCode: 0 };
    }
    if (command === "paseo.theme") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/theme`, { clientId: parsed.positionals[0], theme: parsed.positionals[1] === "unknown" ? null : parsed.positionals[1] }, { automatic: true })), exitCode: 0 };
    }
    if (command === "paseo.status") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/status`, {}, { start: false }).catch(() => ({ listening: false, pending: 0, running: false }))), exitCode: 0 };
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
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/wait`, { after, folio, timeoutMs: seconds * 1000, ...(optionalFlag(parsed, "--agent-chat-host") ? { agentChatHost: optionalFlag(parsed, "--agent-chat-host") } : {}) }, { timeoutMs: seconds * 1000 + 10_000, automatic: true })), exitCode: 0 };
    }
    if (command === "paseo.turn-connection") {
      requireCurrentPaseoPlugin(dependencies.env ?? process.env);
      // `--start`: a person acted in Paseo, so a quit Tether starts, as their own command would start it.
      const discovery = await ensureDaemon({ config, automatic: !parsed.flags.has("--start"), background: true });
      // Only an unchecked listener (Linux) takes the control token; on macOS the account check identifies the plugin.
      return { response: success(command, { origin: discovery.origin, ...(discovery.controlToken ? { credentialPath: config.controlPath } : {}) }), exitCode: 0 };
    }
    if (["turn.status", "turn.send", "turn.cancel"].includes(command)) {
      if (command === "turn.send" && sessionAgent(env)) usage("Only the human presses Go. Run turn send from your own terminal, not an agent session.");
      const reference = parsed.positionals[0]!;
      return { response: success(command, await requestControl(config, `/control/turn/${command.split(".")[1]}`, {
        ...localDocumentId(reference) ? { documentId: localDocumentId(reference) } : { path: resolve(reference) },
        ...(optionalFlag(parsed, "--agent") ? { agentId: optionalFlag(parsed, "--agent") } : {}),
        ...(optionalFlag(parsed, "--signal-id") ? { signalId: optionalFlag(parsed, "--signal-id") } : {}),
      })), exitCode: 0 };
    }
    if (command === "paseo.ack") {
      return { response: success(command, await requestControl(config, `/control/hosts/${PASEO_HOST}/ack`, { ids: parsed.positionals }, { automatic: true })), exitCode: 0 };
    }
    if (argv[0] === "daemon" && argv[1] === "status") return { response: success(command, await statusDaemon(config)), exitCode: 0 };
    // Explicit, so both end a quit. Restart also ends a service that runs but doesn't answer.
    if (argv[0] === "daemon" && argv[1] === "start") { await startService(config); return { response: success(command, await statusDaemon(config)), exitCode: 0 }; }
    if (argv[0] === "daemon" && argv[1] === "restart") { await restartDaemon(config); return { response: success(command, await statusDaemon(config)), exitCode: 0 }; }
    if (argv[0] === "daemon" && argv[1] === "stop") {
      const result = await stopDaemon(config, { deliberate: true });
      if (result.stopping && !await waitUntilStopped(config)) {
        throw new ControlRequestError("daemon_still_stopping", `Tether is still stopping. Check with ${tetherCommand("daemon status")}.`, 503, { outcome: "applied", retrySafe: true });
      }
      return { response: success(command, { running: false, stopping: false }), exitCode: 0 };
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
          startup: await cmuxStartupStatus(config),
          ...(bridge.recovery ? { recovery: bridge.recovery } : {}),
          directPlacement: { ready: directPlacementReady, ...(directIssue ? { issue: directIssue } : {}) },
          callbackPlacement: { ready: bridge.callbackPlacementReady, ...(bridge.issue ? { issue: bridge.issue } : {}) },
          ...(directIssue ? { issue: directIssue } : bridge.issue ? { issue: bridge.issue } : {}),
        }),
        exitCode: 0,
      };
    }
    if (command === "wave.uninstall") return { response: success(command, await uninstallWave(config, dependencies.waveCleanup)), exitCode: 0 };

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
      if (action === "archive") {
        return { response: success(command, await requestControl(config, "/control/folio/archive", { ...localFolioSelection(parsed.positionals), ...(parsed.flags.has("--confirm") ? { confirmed: true } : {}) })), exitCode: 0 };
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
    if (command === "doctor" && coded === "default_profile_invalid") {
      return { response: success(command, { defaultProfile: { path: (cause as Error & { path: string }).path, error: (cause as Error).message } }), exitCode: 0 };
    }
    const failureCause = cause && typeof cause === "object" ? cause as { status?: unknown; details?: { outcome?: unknown } } : undefined;
    const status = usageError ? 400 : typeof failureCause?.status === "number" ? failureCause.status : 500;
    const uncertain = failureCause?.details?.outcome === "outcome_unknown";
    const reported = completed.length ? operationError(cause, { outcome: uncertain ? "outcome_unknown" : "partially_applied", completed }) : cause;
    const details = reported && typeof reported === "object" ? (reported as { details?: unknown }).details : undefined;
    const exitCode = usageError ? 2 : 1;
    // An agent verb's refusal names the fix and nothing else. Every other refusal, a removed or unknown command's included, also says whether anything applied.
    if (verb) {
      const error = agentError(code, diagnosticText(cause instanceof Error ? cause.message : String(cause)), details);
      return { response: { protocol: 1, ok: false, command, error }, exitCode, ...(verb && !json ? { output: JSON.stringify({ error }) } : {}) };
    }
    return { response: failure(command, reported, code, errorFacts(status, details)), exitCode };
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const result = await runCli(argv);
  const output = result.output ?? JSON.stringify(result.response);
  if (output) process.stdout.write(`${output}\n`);
  return result.exitCode;
}

if (import.meta.main) process.exitCode = await main();
