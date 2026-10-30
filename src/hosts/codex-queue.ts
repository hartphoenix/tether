import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DeliveryError, SAFE_TYPED_LINE } from "../server/local-turns";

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
 * Whether the shared daemon is running. Without it, `codex queue` would start a server where the
 * thread isn't loaded and persist the message for a later resume, so a press must wait for pull.
 */
export async function codexDaemonRunning(options: CodexQueueOptions = {}): Promise<boolean> {
  const socket = join(codexHome(options.env ?? process.env), "app-server-control", "app-server-control.sock");
  try { return (await stat(socket)).isSocket(); } catch { return false; }
}

export async function queueCodexTurn(threadId: string, text: string, options: CodexQueueOptions = {}): Promise<void> {
  if (!THREAD.test(threadId)) throw new DeliveryError("Invalid Codex thread ID.", false);
  if (!SAFE_TYPED_LINE.test(text)) throw new DeliveryError("Only a Tether turn line can be queued.", false);
  const source = options.env ?? process.env;
  const path = [source.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":");
  const codex = options.codex ?? Bun.which("codex", { PATH: path });
  if (!codex) throw new DeliveryError("The codex executable was not found.", false);
  const env: Record<string, string> = { PATH: path, HOME: source.HOME ?? homedir(), CODEX_HOME: codexHome(source) };
  const result = await (options.run ?? run)([codex, "queue", "--thread", threadId, "--message", text], env);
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
