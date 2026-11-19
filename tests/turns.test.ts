import { openReader } from "./reader-launch";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseCommand } from "../src/cli/commands";
import { runCli } from "../src/cli/main";
import { readControlToken, resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { turnIcon, turnIcons } from "../src/web/turn-icons";
import { AGENT_ICON_NAMES } from "../src/shared/agent-identity";

const directories: string[] = [];
const daemons: TetherDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(join("/tmp", "tether-turns-"));
  directories.push(directory);
  const path = join(directory, "document.md");
  await writeFile(path, "Body\n");
  const config = resolveConfig({ profile: "turns", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  return { path: await realpath(path), config, daemon };
}

async function session(daemon: TetherDaemon, path: string) {
  const { location, cookie } = await openReader(daemon, (await daemon.service.open(path)).documentId);
  return (pathname: string, init: RequestInit = {}) => fetch(new URL(pathname, `${daemon.origin}${location}`).href, {
    ...init, headers: { cookie, origin: daemon.origin, "content-type": "application/json", ...init.headers },
  });
}

async function controlWait(daemon: TetherDaemon, body: Record<string, unknown>, signal?: AbortSignal) {
  const token = await readControlToken(daemon.config);
  return fetch(`${daemon.origin}/control/turn/wait`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal });
}

test("a process with no agent session is registered on its first wait and receives only its own presses", async () => {
  const { path, daemon } = await fixture();
  const api = await session(daemon, path);
  const agents = async () => (await (await api("api/turns")).json() as { agents: Array<{ agentId: string; state: string; label?: string }> }).agents;
  expect(await agents()).toEqual([]);
  const security = controlWait(daemon, { path, actor: "security", label: "Security sweep", timeoutMs: 10_000 });
  const elegance = controlWait(daemon, { path, actor: "elegance", timeoutMs: 10_000 });
  const ready = async () => (await agents()).filter(agent => agent.state === "ready").length;
  for (let i = 0; i < 300 && await ready() < 2; i++) await Bun.sleep(10);
  expect((await agents()).sort((a, b) => a.agentId.localeCompare(b.agentId))).toMatchObject([{ agentId: "elegance", state: "ready", delivery: "pull" }, { agentId: "security", label: "Security sweep", state: "ready", delivery: "pull" }]);
  expect((await api("api/turn", { method: "POST", headers: { origin: "http://evil.invalid" }, body: JSON.stringify({ agentId: "security" }) })).status).toBe(403);
  expect((await api("api/turn", { method: "POST", body: JSON.stringify({ agentId: "nobody" }) })).status).toBe(409);
  const pressed = await (await api("api/turn", { method: "POST", body: JSON.stringify({ agentId: "security" }) })).json() as { signalId: string };
  const turn = await (await security).json() as { turn: { cursor: string } };
  expect(turn).toMatchObject({ turn: { signalId: pressed.signalId, cursor: `pull:${pressed.signalId}`, path, agentId: "security" } });
  // Rearming with the returned cursor ends that turn.
  expect(await (await controlWait(daemon, { path, actor: "security", after: turn.turn.cursor, timeoutMs: 20 })).json()).toMatchObject({ turn: null });
  expect((daemon.hostTurns.signal(pressed.signalId))?.state).toBe("completed");
  expect((await controlWait(daemon, { path, timeoutMs: 20 })).status).toBe(400);
  expect((await controlWait(daemon, { path, actor: "a", label: "x".repeat(61), timeoutMs: 20 })).status).toBe(400);
  expect((await controlWait(daemon, { path: join(path, "..", "missing.md"), actor: "a", timeoutMs: 20 })).status).toBe(404);
  const pending = elegance;
  await daemon.stop();
  expect(await (await pending).json()).toMatchObject({ turn: null });
});

test("a registered watcher that stops waiting keeps its button, marked as not listening", async () => {
  const { path, daemon } = await fixture();
  const api = await session(daemon, path);
  await (await controlWait(daemon, { path, actor: "watcher", timeoutMs: 20 })).json();
  let agent: { state: string; reason?: string } | undefined;
  for (let i = 0; i < 100; i++) {
    agent = (await (await api("api/turns")).json() as { agents: Array<{ state: string; reason?: string }> }).agents[0];
    if (agent?.state === "unavailable") break;
    await Bun.sleep(20);
  }
  expect(agent).toMatchObject({ state: "unavailable", reason: "The agent is not listening; run turn wait" });
});

test("tether turn wait parses, returns its own press, and exits on a deliberate stop", async () => {
  expect(parseCommand(["turn", "wait", "doc.md", "--actor", "a", "--label", "Sweep", "--after", "x:1", "--timeout", "3"]).spec.name).toBe("turn.wait");
  expect(() => parseCommand(["turn", "wait", "doc.md"])).toThrow("--actor is required");
  expect(() => parseCommand(["turn", "wait", "doc.md", "--actor", "a", "--label", "x".repeat(61)])).toThrow("60 characters");
  const { path, config, daemon } = await fixture();
  expect((await runCli(["turn", "wait", path, "--actor", "a", "--agent-id", "a", "--timeout", "0.05"], { config })).response).toMatchObject({ ok: true, command: "turn.wait", data: { turn: null } });
  const api = await session(daemon, path);
  const waiting = runCli(["turn", "wait", path, "--actor", "a", "--agent-id", "a"], { config });
  await Bun.sleep(300);
  const { signalId } = await (await api("api/turn", { method: "POST", body: JSON.stringify({ agentId: "a" }) })).json() as { signalId: string };
  expect((await waiting).response).toMatchObject({ ok: true, command: "turn.wait", data: { turn: { signalId, cursor: `pull:${signalId}`, path, agentId: "a" } } });
  // A wait without the turn's cursor (its answer was lost) returns the same turn again.
  expect((await runCli(["turn", "wait", path, "--actor", "a", "--agent-id", "a", "--after", "pull:earlier"], { config })).response).toMatchObject({ data: { turn: { signalId } } });
  const stopping = runCli(["turn", "wait", path, "--actor", "a", "--agent-id", "a", "--after", `pull:${signalId}`], { config });
  await Bun.sleep(300);
  const token = await readControlToken(config);
  expect((await fetch(`${daemon.origin}/control/stop`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ deliberate: true }) })).status).toBe(200);
  expect((await stopping).response).toMatchObject({ ok: true, data: { turn: null, stopped: true } });
});

test("a takeover stop releases waits without telling agents to stay stopped", async () => {
  const { path, daemon } = await fixture();
  const waiting = controlWait(daemon, { path, actor: "a", timeoutMs: 10_000 });
  await Bun.sleep(100);
  const token = await readControlToken(daemon.config);
  expect((await fetch(`${daemon.origin}/control/stop`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
  const released = await (await waiting).json() as Record<string, unknown>;
  expect(released.stopped).toBeUndefined();
  expect(released).toMatchObject({ turn: null });
});

test("every registry icon name has its own Go icon", () => {
  expect(turnIcons).toHaveLength(AGENT_ICON_NAMES.length);
  AGENT_ICON_NAMES.forEach((name, index) => {
    expect(turnIcons[index]).toMatch(new RegExp(`class="tether-icon (lucide lucide|tether-turn)-${name}"`));
    expect(turnIcon(name)).toBe(turnIcons[index]!);
  });
});

test("a move keeps a waiting agent's Go button, and the press reaches it at the new path", async () => {
  const { path, config, daemon } = await fixture();
  const api = await session(daemon, path);
  const agents = async () => (await (await api("api/turns")).json() as { agents: Array<{ agentId: string; state: string }> }).agents;
  const waiting = controlWait(daemon, { path, actor: "watcher", timeoutMs: 10_000 });
  for (let i = 0; i < 50 && !(await agents()).length; i++) await Bun.sleep(10);
  const moved = join(path, "..", "moved.md");
  expect((await runCli(["document", "move", path, moved], { config })).exitCode).toBe(0);
  // The registration is keyed by the document's ID: the open view still shows the button.
  expect(await agents()).toMatchObject([{ agentId: "watcher", state: "ready" }]);
  const pressed = await (await api("api/turn", { method: "POST", body: JSON.stringify({ agentId: "watcher" }) })).json() as { signalId: string };
  expect(await (await waiting).json()).toMatchObject({ turn: { signalId: pressed.signalId, path: await realpath(moved), agentId: "watcher" } });
});
