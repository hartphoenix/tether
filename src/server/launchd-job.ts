import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { serviceCommand, type ServiceCommand } from "./macos-service";
import type { TetherConfig } from "./config";

/**
 * The launchd job this profile's service runs in, when it runs in one: the packaged login item, a legacy
 * login plist, or a source checkout's service. launchd tells a job its label in `XPC_SERVICE_NAME`; the service
 * records it, so `tether daemon start` and `restart` can go through launchd, which then owns the new process,
 * even while the service is down. A job that no longer exists is ignored, and the start is a plain one.
 */
export type LaunchdJob = { label: string; target: string };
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

/**
 * The recorded job, made ready to start: loaded already, or bootstrapped from its plist in ~/Library/LaunchAgents.
 * Undefined when there is none, or launchd no longer knows it: the record is then dropped.
 */
export async function launchdJob(config: TetherConfig, options: { command?: ServiceCommand; uid?: number; home?: string } = {}): Promise<LaunchdJob | undefined> {
  if (process.platform !== "darwin" && !options.command) return undefined;
  const command = options.command ?? serviceCommand;
  let label: unknown;
  try { label = JSON.parse(await readFile(recordPath(config), "utf8")).label; } catch { return undefined; }
  if (typeof label !== "string" || !TETHER_LABEL.test(label)) return undefined;
  const domain = `gui/${options.uid ?? process.getuid!()}`, target = `${domain}/${label}`;
  if ((await command(["/bin/launchctl", "print", target])).code === 0) return { label, target };
  const plist = join(options.home ?? homedir(), "Library/LaunchAgents", `${label}.plist`);
  if ((await command(["/bin/launchctl", "bootstrap", domain, plist])).code === 0) return { label, target };
  await rm(recordPath(config), { force: true });
  return undefined;
}

/** Start the job, or with `restart` end its process first; launchd owns the process it starts. */
export async function kickstart(job: LaunchdJob, restart: boolean, command: ServiceCommand = serviceCommand): Promise<void> {
  const result = await command(["/bin/launchctl", "kickstart", ...restart ? ["-k"] : [], job.target]);
  if (result.code !== 0) throw new Error(`launchd could not start ${job.label}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
}
