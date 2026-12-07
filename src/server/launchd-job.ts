import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { serviceCommand, type ServiceCommand } from "./macos-service";
import { defaultConfigRoot, type TetherConfig } from "./config";
import { managedStartupLabel, startupLabel } from "./startup-assets";

/**
 * The launchd job this profile's service runs in, when it runs in one: the packaged login item, a legacy
 * login plist, or a source checkout's service. launchd tells a job its label in `XPC_SERVICE_NAME`; the service
 * records it, so `tether daemon start` and `restart` can go through launchd, which then owns the new process,
 * even while the service is down. A job that no longer exists is ignored, and the start is a plain one.
 */
/** `pid`: the process launchd runs for the job, when it runs one. */
export type LaunchdJob = { label: string; target: string; pid?: number };
const recordPath = (config: TetherConfig) => join(config.configDir, "launchd-job.json");
const TETHER_LABEL = /^(?:local|org)\.tether\.[A-Za-z0-9._-]+$/;

/** The label of the Tether launchd job this process runs in, if any. */
export function currentLaunchdLabel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const label = env.XPC_SERVICE_NAME;
  return label && TETHER_LABEL.test(label) ? label : undefined;
}

/** Called as the service starts: a service started by launchd records its job; one started otherwise leaves the record. */
export async function recordLaunchdJob(config: TetherConfig, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (process.platform !== "darwin") return;
  const label = currentLaunchdLabel(env);
  if (label) await writeFile(recordPath(config), JSON.stringify({ label }) + "\n", { mode: 0o600 });
}

/** A source checkout's service for this profile (`scripts/install-headless.ts`). */
export const sourceServiceLabel = (config: TetherConfig) => `org.tether.source.service.${config.profile}.agent`;

/**
 * The service's job, made ready to start: the one it recorded; or, for a service started before it recorded
 * one, the login item setup made (packaged, then legacy) or this profile's source-checkout service. A job
 * launchd has loaded is used as it is; one whose plist is in ~/Library/LaunchAgents is bootstrapped first.
 * Undefined when there is none: a recorded job launchd no longer knows is then dropped.
 */
export async function launchdJob(config: TetherConfig, options: { command?: ServiceCommand; uid?: number; home?: string } = {}): Promise<LaunchdJob | undefined> {
  if (process.platform !== "darwin" && !options.command) return undefined;
  const command = options.command ?? serviceCommand;
  let recorded: unknown;
  try { recorded = JSON.parse(await readFile(recordPath(config), "utf8")).label; } catch { /* None recorded. */ }
  // Login items' labels carry a hash of the config folder; a source service's names only the profile, so it is
  // taken only for the profile's default folder, where such a service keeps its data.
  const ownsSource = config.configDir === resolve(defaultConfigRoot(), config.profile);
  const labels = typeof recorded === "string" && TETHER_LABEL.test(recorded) ? [recorded]
    : [managedStartupLabel(config), startupLabel(config), ...ownsSource ? [sourceServiceLabel(config)] : []];
  const domain = `gui/${options.uid ?? process.getuid!()}`;
  for (const label of labels) {
    const target = `${domain}/${label}`, printed = await command(["/bin/launchctl", "print", target]);
    const pid = Number(/^\s*pid = (\d+)$/m.exec(printed.stdout)?.[1]);
    if (printed.code === 0) return { label, target, ...Number.isSafeInteger(pid) && pid > 0 ? { pid } : {} };
  }
  for (const label of labels) {
    const plist = join(options.home ?? homedir(), "Library/LaunchAgents", `${label}.plist`);
    if (existsSync(plist) && (await command(["/bin/launchctl", "bootstrap", domain, plist])).code === 0) return { label, target: `${domain}/${label}` };
  }
  if (recorded !== undefined) await rm(recordPath(config), { force: true });
  return undefined;
}

/** Start the job, or with `restart` end its process first; launchd owns the process it starts. */
export async function kickstart(job: LaunchdJob, restart: boolean, command: ServiceCommand = serviceCommand): Promise<void> {
  const result = await command(["/bin/launchctl", "kickstart", ...restart ? ["-k"] : [], job.target]);
  if (result.code !== 0) throw new Error(`launchd could not start ${job.label}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
}

/**
 * Start the service again from inside it, as its Restart and an update do once it has stopped serving. As a
 * launchd job, launchd restarts the job, ending this process, so it owns the new one; otherwise `detached` starts it.
 */
export async function relaunch(config: TetherConfig, detached: () => Promise<unknown>, options: { command?: ServiceCommand; uid?: number; home?: string } = {}): Promise<void> {
  const job = await launchdJob(config, options).catch(() => undefined);
  if (!job) { await detached(); return; }
  try { await kickstart(job, true, options.command); }
  catch { await detached(); }
}
