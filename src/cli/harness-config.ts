import { mkdir, readFile, realpath, stat, chmod, rm, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { tetherUserPaths, type TetherConfig } from "../server/config";

type Run = (executable: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
export type HarnessSetupOptions = { root?: string; home?: string; env?: NodeJS.ProcessEnv; which?: (name: string) => string | null; run?: Run };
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
    if (code) throw new Error(`${executable} ${args.slice(0, 3).join(" ")} failed: ${stderr.trim() || stdout.trim()}`);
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

/** Invoked only by an approved skill-review decision; the harness owns all cache writes. */
export async function refreshHarnessPlugin(config: TetherConfig, host: "claude" | "codex", text: string, options: HarnessSetupOptions = {}) {
  const paths = locations(options), command = options.run ?? run, executable = (options.which ?? Bun.which)(host);
  if (!executable) throw new Error(`${host} is unavailable; the plugin review remains pending.`);
  await atomicWrite(join(paths.plugins, host, "tether/skills/tether-review/SKILL.md"), text);
  await command(executable, host === "claude" ? ["plugin", "update", "tether@tether", "--scope", "user"] : ["plugin", "add", "tether@tether", "--json"], paths.env);
}
