import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codexOnDaemon, daemonClient, queueCodexTurn } from "../src/hosts/routes/codex-runtime";

test("codex queue gets the thread and the whole Go as separate arguments, and failures say whether anything was stored", async () => {
  const calls: string[][] = [];
  let result = { exitCode: 0 as number | null, stderr: "", timedOut: false };
  const run = async (argv: string[]) => { calls.push(argv); return result; };
  const line = "tether-turn: take your next turn on document id:abc signal def";
  await queueCodexTurn("019a-thread", line, { run, codex: "/fake/codex", env: { PATH: "/usr/bin", HOME: "/tmp" } });
  expect(calls[0]).toEqual(["/fake/codex", "queue", "--thread", "019a-thread", "--message", line]);
  // The message is one argument to a process started without a shell: it arrives byte for byte.
  const go = `<tether-review>{"body":"Line one\nsecond \"quoted\" \`code\` \\u003cb>"}</tether-review>\n- a leading dash line\n$(id); a\x07 b\n\n<tether-turn path="/x" />`;
  await queueCodexTurn("019a-thread", go, { run, codex: "/fake/codex", env: { PATH: "/usr/bin", HOME: "/tmp" } });
  expect(calls[1]).toEqual(["/fake/codex", "queue", "--thread", "019a-thread", "--message", go]);
  for (const thread of ["-x", "a b"]) await expect(queueCodexTurn(thread, line, { run })).rejects.toMatchObject({ typingStarted: false });
  expect(calls).toHaveLength(2);
  result = { exitCode: 1, stderr: "the local app-server daemon does not support thread/queue/add\x1b[0m", timedOut: false };
  await expect(queueCodexTurn("t", line, { run, codex: "/fake/codex" })).rejects.toMatchObject({ typingStarted: false, message: expect.stringContaining("thread/queue/add") });
  result = { exitCode: null, stderr: "", timedOut: true };
  await expect(queueCodexTurn("t", line, { run, codex: "/fake/codex" })).rejects.toMatchObject({ typingStarted: true });
});

test("a Go the system can't hand to codex queue (a NUL, or too large) is refused with its reason, never cut or sent short", async () => {
  // The real spawn path: posix_spawn refuses these before any process starts.
  for (const [text, reason] of [["a\u0000b", "The Go holds a character codex queue can't take."], ["x".repeat(2_000_000), "The Go is too large for codex queue to take."]] as const) {
    await expect(queueCodexTurn("thread", text, { codex: "/usr/bin/true", env: { PATH: "/usr/bin", HOME: "/tmp" } })).rejects.toMatchObject({ refused: true, typingStarted: false, message: reason });
  }
});

test("a Codex process counts as on the shared daemon only when one of its sockets is a connection the daemon accepted", async () => {
  const path = "/h/.codex/app-server-control/app-server-control.sock";
  const server = ["p1", "f3", "d0xlisten", `n${path}`, "f4", "d0xaccepted", `n${path}`, "f5", "d0xother", "n/elsewhere.sock", ""].join("\n");
  expect(daemonClient(server, ["p2", "f9", "d0xmine", "n->0xaccepted", ""].join("\n"), path)).toBe(true);
  expect(daemonClient(server, ["p2", "f9", "d0xmine", "n->0xother", ""].join("\n"), path)).toBe(false); // another server's socket
  expect(daemonClient(server, ["p2", "f9", "d0xmine", "n->0xunknown", ""].join("\n"), path)).toBe(false);
  expect(daemonClient("", ["p2", "n->0xaccepted"].join("\n"), path)).toBe(false);
});

test("without a daemon pid file or a valid pid, no Codex process counts as on the daemon", async () => {
  const home = await mkdtemp("/tmp/tether-codex-home-");
  try {
    const lsof = async () => { throw new Error("lsof should not run"); };
    expect(await codexOnDaemon(4242, { env: { CODEX_HOME: home }, lsof })).toBe(false);
    await mkdir(join(home, "app-server-daemon"));
    await writeFile(join(home, "app-server-daemon", "daemon.pid"), JSON.stringify({ pid: 1 }));
    expect(await codexOnDaemon(4242, { env: { CODEX_HOME: home }, lsof })).toBe(false);
    await writeFile(join(home, "app-server-daemon", "daemon.pid"), JSON.stringify({ pid: 5000 }));
    const seen: number[] = [];
    const path = join(home, "app-server-control", "app-server-control.sock");
    expect(await codexOnDaemon(4242, { env: { CODEX_HOME: home }, lsof: async pid => { seen.push(pid); return pid === 5000 ? `f4\nd0xa\nn${path}\n` : "f9\nn->0xa\n"; } })).toBe(true);
    expect(seen.sort()).toEqual([4242, 5000]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
