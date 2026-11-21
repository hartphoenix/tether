import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repository = join(import.meta.dir, "..");
const cleanup: Array<() => unknown> = [];

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Files under `directory` that process `pid` holds open. */
async function openFiles(pid: number, directory: string): Promise<string[]> {
  if (process.platform === "linux") { // Linux lists them in /proc, and a stock install has no lsof.
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => []);
    const paths = await Promise.all(fds.map(fd => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
    return paths.filter(path => path.startsWith(directory));
  }
  const lsof = Bun.spawn(["lsof", "-Fn", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const output = await new Response(lsof.stdout).text();
  await lsof.exited;
  return output.split("\n").filter(line => line.startsWith("n" + directory)).map(line => line.slice(1));
}

afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

test("a service started past an occupied saved port opens the store once, exits on stop and leaves no file open", async () => {
  const directory = await realpath(await mkdtemp("/tmp/tether-collision-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const configDir = join(directory, "config"), runtimeDir = join(directory, "runtime"), home = join(directory, "home");
  for (const path of [configDir, runtimeDir, home]) await mkdir(path, { recursive: true, mode: 0o700 });
  // The test owns the occupant, so the saved port is taken by nothing else.
  const occupant = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("occupied") });
  cleanup.push(() => occupant.stop(true));
  await writeFile(join(runtimeDir, "listener.json"), JSON.stringify({ port: occupant.port }), { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home,
    TETHER_PROFILE: "collision", TETHER_CONFIG_DIR: configDir, TETHER_RUNTIME_DIR: runtimeDir, TETHER_SUPPRESS_BROWSER: "1",
  };
  const cli = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, "mdreview", ...args], { cwd: repository, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return JSON.parse(stdout || stderr);
  };

  expect(await cli("folio", "list")).toMatchObject({ ok: true });
  const status = await cli("daemon", "status");
  expect(status.data).toMatchObject({ running: true, listenerCollision: { code: "listener_port_occupied", previousPort: occupant.port } });
  const pid = status.data.pid as number;
  cleanup.push(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  expect(JSON.parse(await readFile(join(runtimeDir, "listener.json"), "utf8")).port).toBe(Number(new URL(status.data.origin).port));
  // The attempt on the occupied port opened nothing: the service holds the store once, as a normal start does.
  expect((await openFiles(pid, configDir)).filter(path => path.endsWith("/tether.sqlite"))).toHaveLength(1);
  expect(await cli("daemon", "stop")).toMatchObject({ ok: true, data: { running: false, stopping: false } });

  const deadline = Date.now() + 5_000;
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(50);
  expect(await openFiles(pid, configDir)).toEqual([]);
  expect(alive(pid)).toBe(false);
}, 30_000);
