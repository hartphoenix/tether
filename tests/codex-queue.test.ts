import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { codexDaemonRunning, queueCodexTurn } from "../src/hosts/codex-queue";

test("codex queue gets the thread and line as separate arguments, and failures say whether anything was stored", async () => {
  const calls: string[][] = [];
  let result = { exitCode: 0 as number | null, stderr: "", timedOut: false };
  const run = async (argv: string[]) => { calls.push(argv); return result; };
  const line = "tether-turn: take your next turn on document id:abc signal def";
  await queueCodexTurn("019a-thread", line, { run, codex: "/fake/codex", env: { PATH: "/usr/bin", HOME: "/tmp" } });
  expect(calls[0]).toEqual(["/fake/codex", "queue", "--thread", "019a-thread", "--message", line]);
  for (const [thread, text] of [["-x", line], ["a b", line], ["t", "$(id)"], ["t", "two\nlines"]]) {
    await expect(queueCodexTurn(thread!, text!, { run })).rejects.toMatchObject({ typingStarted: false });
  }
  expect(calls).toHaveLength(1);
  result = { exitCode: 1, stderr: "the local app-server daemon does not support thread/queue/add\x1b[0m", timedOut: false };
  await expect(queueCodexTurn("t", line, { run, codex: "/fake/codex" })).rejects.toMatchObject({ typingStarted: false, message: expect.stringContaining("thread/queue/add") });
  result = { exitCode: null, stderr: "", timedOut: true };
  await expect(queueCodexTurn("t", line, { run, codex: "/fake/codex" })).rejects.toMatchObject({ typingStarted: true });
});

test("the shared Codex daemon counts as running only when its control socket exists", async () => {
  const home = await mkdtemp("/tmp/tether-codex-home-");
  try {
    expect(await codexDaemonRunning({ env: { CODEX_HOME: home } })).toBe(false);
    await mkdir(join(home, "app-server-control"));
    await writeFile(join(home, "app-server-control", "app-server-control.sock"), "");
    expect(await codexDaemonRunning({ env: { CODEX_HOME: home } })).toBe(false); // a plain file is not a socket
    await rm(join(home, "app-server-control", "app-server-control.sock"));
    const server = createServer().listen(join(home, "app-server-control", "app-server-control.sock"));
    await new Promise(resolve => server.once("listening", resolve));
    expect(await codexDaemonRunning({ env: { CODEX_HOME: home } })).toBe(true);
    server.close();
  } finally { await rm(home, { recursive: true, force: true }); }
});
