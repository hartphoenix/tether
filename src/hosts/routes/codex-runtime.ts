import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DeliveryError, refusedText } from "./local";

/**
 * Go for Codex sessions through `codex queue`, which adds a message to the thread's server-side
 * queue on Codex's shared app-server daemon. An idle loaded thread starts a turn at once; the TUI's
 * composer and any draft are never touched.
 */
export type CodexQueueOptions = { codex?: string; env?: Record<string, string | undefined>; run?: (argv: string[], env: Record<string, string>) => Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }> };

const codexHome = (env: Record<string, string | undefined>) => env.CODEX_HOME?.trim() || join(homedir(), ".codex");
const THREAD = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const TIMEOUT_MS = 20_000;

/**
 * Whether this Codex process is a client of the shared app-server daemon. Codex runs embedded,
 * without the daemon, whenever it gets `-c` overrides, `--profile` or `--no-daemon`; cmux's launch
 * wrapper adds `-c hooks.*` unless `cmux hooks codex install` set the hooks up. A line queued
 * through the daemon for a thread it hasn't loaded is stored until that thread is next resumed,
 * so only a proven daemon client receives queued presses.
 */
export async function codexOnDaemon(pid: number, options: CodexQueueOptions & { lsof?: (pid: number) => Promise<string> } = {}): Promise<boolean> {
  const home = codexHome(options.env ?? process.env);
  let daemon: unknown;
  try { daemon = JSON.parse(await readFile(join(home, "app-server-daemon", "daemon.pid"), "utf8")).pid; } catch { return false; }
  if (!Number.isSafeInteger(daemon) || (daemon as number) <= 1 || !Number.isSafeInteger(pid) || pid <= 1) return false;
  const lsof = options.lsof ?? listUnixSockets;
  const [server, client] = await Promise.all([lsof(daemon as number), lsof(pid)]);
  return daemonClient(server, client, join(home, "app-server-control", "app-server-control.sock"));
}

/** File identity changes when the queue runtime exits or replaces its listener. */
export async function codexCapabilityKey(): Promise<string> {
  const home = codexHome(process.env);
  const values = await Promise.all(["app-server-daemon/daemon.pid", "app-server-control/app-server-control.sock"].map(async name => {
    try { const info = await stat(join(home, name)); return [info.ino, info.mtimeMs, info.size]; } catch { return null; }
  }));
  let daemonAlive = false;
  try {
    const { pid } = JSON.parse(await readFile(join(home, "app-server-daemon/daemon.pid"), "utf8"));
    if (Number.isSafeInteger(pid) && pid > 1) { process.kill(pid, 0); daemonAlive = true; }
  } catch { /* A stale pid/socket file cannot keep queue readiness alive. */ }
  return JSON.stringify([values, daemonAlive]);
}

/** From `lsof -F dn` output: the client holds a socket whose peer is one the daemon accepted on its control socket. */
export function daemonClient(server: string, client: string, socketPath: string): boolean {
  const accepted = new Set<string>();
  let device = "";
  for (const line of server.split("\n")) {
    if (line.startsWith("f")) device = "";
    else if (line.startsWith("d")) device = line.slice(1);
    else if (line.startsWith("n") && device && line.slice(1) === socketPath) accepted.add(device);
  }
  return client.split("\n").some(line => line.startsWith("n->") && accepted.has(line.slice(3)));
}

async function listUnixSockets(pid: number): Promise<string> {
  const child = Bun.spawn(["/usr/sbin/lsof", "-a", "-U", "-p", String(pid), "-F", "dn"], { env: { LC_ALL: "C", PATH: "/usr/sbin:/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return out;
}

export async function queueCodexTurn(threadId: string, text: string, options: CodexQueueOptions = {}): Promise<void> {
  if (!THREAD.test(threadId)) throw new DeliveryError("Invalid Codex thread ID.", false);
  const source = options.env ?? process.env;
  const path = [source.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":");
  const codex = options.codex ?? Bun.which("codex", { PATH: path });
  if (!codex) throw new DeliveryError("The codex executable was not found.", false);
  const env: Record<string, string> = { PATH: path, HOME: source.HOME ?? homedir(), CODEX_HOME: codexHome(source) };
  // The message is one argument to a process started without a shell: nothing is typed or interpreted.
  let result: Awaited<ReturnType<NonNullable<CodexQueueOptions["run"]>>>;
  try { result = await (options.run ?? run)([codex, "queue", "--thread", threadId, "--message", text], env); }
  catch (cause) {
    const refused = refusedText(cause, "codex queue");
    throw refused ? new DeliveryError(refused, false, true) : cause;
  }
  // A timed-out queue may already have stored the message; a failed exit stored nothing.
  if (result.timedOut) throw new DeliveryError("codex queue timed out.", true);
  if (result.exitCode !== 0) throw new DeliveryError(`codex queue failed: ${result.stderr.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 200)}`, false);
}

async function run(argv: string[], env: Record<string, string>) {
  const child = Bun.spawn(argv, { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, TIMEOUT_MS);
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  clearTimeout(timer);
  return { exitCode, stderr, timedOut };
}
