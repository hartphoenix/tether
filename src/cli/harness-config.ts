import { mkdir, readFile, realpath, stat, chmod, rm, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { tetherUserPaths, type TetherConfig } from "../server/config";

type Run = (executable: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
export type HarnessSetupOptions = { root?: string; home?: string; env?: NodeJS.ProcessEnv; which?: (name: string) => string | null; run?: Run };
/** The environment that says where the agent hosts and Tether's plugin folder are: `locations` reads it, and `which` reads
 * PATH. The service receives it from whatever starts it, so it finds and runs a host where doctor, run from that shell, finds it. */
const hostEnvironment = ["HOME", "PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;
export const pickHostEnvironment = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(hostEnvironment.flatMap(name => env[name] === undefined ? [] : [[name, env[name]]]));
export function locations(options: HarnessSetupOptions) {
  const home = options.home ?? homedir(), env = { ...process.env, ...options.env, HOME: home };
  const claude = options.env?.CLAUDE_CONFIG_DIR ?? (options.home ? join(home, ".claude") : process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"));
  const codex = options.env?.CODEX_HOME ?? (options.home ? join(home, ".codex") : process.env.CODEX_HOME ?? join(home, ".codex"));
  return { home, claude, codex, env: { ...env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex },
    plugins: tetherUserPaths(home, env).plugins };
}
export async function run(executable: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const child = Bun.spawn([executable, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    // The last line usually holds the cause; earlier lines are often warnings.
    if (code) throw new Error(`${basename(executable)} ${args.slice(0, 3).join(" ")} failed: ${(stderr.trim() || stdout.trim()).split("\n").map(line => line.trim()).filter(Boolean).at(-1) ?? `exit ${code}`}`);
    return stdout;
  } finally { clearTimeout(timer); }
}
export async function json(path: string): Promise<any> {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null; throw cause; }
}
export async function atomicWrite(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const target = await realpath(path).catch(cause => { if (cause.code === "ENOENT") return path; throw cause; });
  const mode = await stat(target).then(info => info.mode & 0o777).catch(cause => { if (cause.code === "ENOENT") return 0o600; throw cause; });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try { await writeFile(temp, content, { mode }); await chmod(temp, mode); await rename(temp, target); }
  finally { await rm(temp, { force: true }); }
}
