import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { runCli } from "../src/cli/main";
import { cmuxSession } from "../src/server/local-turns";
import { createAgentMenu } from "../src/web/agent-menu";

const WORKSPACE = "11111111-1111-4111-8111-111111111111", SURFACE = "22222222-2222-4222-8222-222222222222";
const CMUX = { host: "cmux", version: "0.64.22", workspace: "workspace:1", surface: "surface:2" };
const PASEO = { host: "paseo", hostId: "host", workspaceId: "workspace" };
const handoffOf = (prompt: string) => /handoff:[a-f0-9-]{36}/.exec(prompt)![0];
const shape = (prompt: string) => prompt.replace(/handoff:[a-f0-9-]{36}/, "handoff:X");
const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!await check()) { if (Date.now() > deadline) throw new Error("condition not reached"); await Bun.sleep(10); }
};

/** Disposable profile; agents are fixtures. Nothing reaches a real cmux, Wave or Paseo. */
async function fixture() {
  const directory = await mkdtemp("/tmp/tether-host-delivery-"), path = join(directory, "doc.md"), hooks = join(directory, "cmuxterm");
  await writeFile(path, "# Garden editor\n\nReview this.\n");
  await mkdir(hooks);
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const sent: { target: { workspaceId: string; surfaceId: string }; text: string }[] = [], notes: string[] = [];
  let bridge = true;
  const daemon = createDaemon({ config, startupGraceMs: 600_000, cmuxHookDir: hooks, localTurns: {
    pollMs: 20, sendReady: async () => bridge, send: async (target, text) => { sent.push({ target, text }); }, notify: async (_title, body) => { notes.push(body); },
  } });
  await daemon.ready;
  const run = async (args: string[], env: Record<string, string>) => (await runCli(args, { config, env })).response as any;
  const agents = {
    paseo: (session: string) => (args: string[]) => run(args, { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: "host" }),
    cmux: (session: string) => (args: string[]) => run(args, { CLAUDE_CODE_SESSION_ID: session, CMUX_WORKSPACE_ID: "workspace:1", CMUX_SURFACE_ID: "surface:2" }),
    wave: (session: string) => (args: string[]) => run(args, { CLAUDE_CODE_SESSION_ID: session, WAVETERM: "1" }),
    codex: (thread: string) => (args: string[]) => run(args, { CODEX_THREAD_ID: thread }),
  };
  /** cmux's own hook record for a Claude session. */
  const hook = (sessionId: string, lifecycle: string | null, updatedAt = Date.now() / 1000) => writeFile(join(hooks, "claude-hook-sessions.json"), JSON.stringify(lifecycle === null ? { sessions: {} } : {
    activeSessionsBySurface: { [SURFACE]: { sessionId } },
    sessions: { [sessionId]: { sessionId, surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: lifecycle, updatedAt } },
  }));
  const grant = await daemon.service.open(path);
  async function reader(target?: Record<string, string>) {
    const launch = await fetch(daemon.mintTicket(grant, target).url, { redirect: "manual" });
    const cookie = launch.headers.get("set-cookie")!.split(";", 1)[0]!;
    const base = `${daemon.origin}${launch.headers.get("location")!}`;
    const get = (route: string) => fetch(new URL(route, base), { headers: { cookie } });
    const post = (route: string, body: object) => fetch(new URL(route, base), { method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    return {
      prompt: async (query = "") => { const response = await get(`api/turn-prompt${query}`); return { status: response.status, ...(await response.json() as any) }; },
      turns: async () => (await (await get("api/turns")).json() as any).agents as any[],
      press: async (agentId: string) => { const response = await post("api/turn", { agentId, operationId: crypto.randomUUID() }); expect(response.ok).toBe(true); return await response.json() as any; },
    };
  }
  return { directory, path, daemon, agents, hook, reader, sent, notes, setBridge: (value: boolean) => { bridge = value; },
    subscriptions: () => daemon.hostTurns.subscriptions(), lease: () => daemon.hostTurns.lease("local", "host", "plugin"),
    async close() { await daemon.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test("cmux reader empty slot: a Claude session in cmux joins and Go is typed into its surface only while idle", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "running");
    const r = await f.reader(CMUX);
    const prompt = await r.prompt();
    expect(prompt.host).toBe("cmux");
    expect(prompt.prompt).toContain("turn assign");
    const joined = await f.agents.cmux("alpha")(["turn", "assign", handoffOf(prompt.prompt), "--name", "cmux"]);
    expect(joined.ok).toBe(true);
    expect(joined.data.identity).toMatchObject({ id: "claude:alpha", name: "cmux" });
    expect(joined.data.delivery.mode).toBe("cmux");
    expect(f.subscriptions()).toMatchObject([{ agentId: "claude:alpha", recipientId: "claude:alpha", hostId: "tether:cmux" }]);
    // Busy: held, never typed over the agent's work.
    await r.press("claude:alpha");
    await until(async () => (await r.turns())[0]?.reason === "Held until the cmux agent is idle");
    expect((await r.turns())[0]).toMatchObject({ state: "queued", delivery: "cmux" });
    expect(f.sent).toHaveLength(0);
    // Idle: typed once, as one line, into the mapped surface.
    await f.hook("alpha", "idle", Date.now() / 1000 - 5);
    await until(() => f.sent.length === 1);
    expect(f.sent[0]!.target).toEqual({ workspaceId: WORKSPACE, surfaceId: SURFACE });
    expect(f.sent[0]!.text).toMatch(/^<tether-turn [^\n]*\/>$/);
    await until(async () => (await r.turns())[0]?.state === "working");
    // Completed once cmux records the agent idle again after the press.
    await Bun.sleep(30);
    await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    await Bun.sleep(100);
    expect(f.sent).toHaveLength(1);
  } finally { await f.close(); }
});

test("cmux without a mapped surface or bridge falls back to turn wait and says so", async () => {
  const f = await fixture();
  try {
    await f.hook("other", "idle");
    const r = await f.reader(CMUX);
    const joined = await f.agents.cmux("alpha")(["turn", "assign", handoffOf((await r.prompt()).prompt)]);
    expect(joined.data.delivery).toMatchObject({ mode: "pull", wait: ["turn", "wait", expect.stringMatching(/doc\.md$/), "--actor", "Garden editor"] });
    expect(joined.data.delivery.reason).toContain("cmux hooks setup");
    await r.press("claude:alpha");
    await until(async () => /No cmux surface runs this agent/.test((await r.turns())[0]?.reason ?? ""));
    const waited = await f.agents.cmux("alpha")(["turn", "wait", f.path, "--actor", "Garden editor", "--timeout", "2"]);
    expect(waited.data.turn).toMatchObject({ agentId: "claude:alpha" });
    expect(waited.data.annotationWarning).toBeUndefined();
    expect(f.sent).toHaveLength(0);
    // Mapped and idle, but no bridge: still held for pull.
    await f.hook("alpha", "idle");
    f.setBridge(false);
    await f.agents.cmux("alpha")(["turn", "wait", f.path, "--actor", "Garden editor", "--after", waited.data.turn.cursor, "--timeout", "0"]);
    await r.press("claude:alpha");
    await until(async () => /cmux bridge is unavailable/.test((await r.turns())[0]?.reason ?? ""));
    expect(f.sent).toHaveLength(0);
  } finally { await f.close(); }
});

test("Wave and plain terminals pull through turn wait, Wave is notified, and rearming never replays", async () => {
  const f = await fixture();
  try {
    const r = await f.reader({ host: "wave", version: "0.14.5" });
    const prompt = await r.prompt();
    expect(prompt.host).toBe("wave");
    const joined = await f.agents.wave("wave")(["turn", "assign", handoffOf(prompt.prompt), "--name", "Waver"]);
    expect(joined.data.delivery.mode).toBe("pull");
    expect(joined.data.instructions.join(" ")).toContain("turn wait");
    expect(f.subscriptions()[0]!.hostId).toBe("tether:wave");
    const waiting = f.agents.wave("wave")(["turn", "wait", f.path, "--actor", "Waver", "--timeout", "3"]);
    await Bun.sleep(50);
    await r.press("claude:wave");
    const got = await waiting;
    const cursor = got.data.turn.cursor;
    expect(cursor).toMatch(/^pull:/);
    expect(got.data.turn.agentId).toBe("claude:wave");
    expect((await r.turns())[0]).toMatchObject({ state: "working" });
    // A wait without the cursor returns the same unconfirmed turn to the same session; another session gets nothing.
    expect((await f.agents.wave("wave")(["turn", "wait", f.path, "--actor", "Waver", "--timeout", "0"])).data.turn.signalId).toBe(got.data.turn.signalId);
    const rearmed = await f.agents.wave("wave")(["turn", "wait", f.path, "--actor", "Waver", "--after", cursor, "--timeout", "0"]);
    expect(rearmed.data.turn).toBeNull();
    expect((await r.turns())[0]).toMatchObject({ state: "ready", delivery: "pull" });
    await r.press("claude:wave");
    await until(() => f.notes.length === 2);
    expect(f.notes).toEqual(["Go: Waver", "Go: Waver"]);
    expect((await r.turns())[0]).toMatchObject({ state: "queued", reason: "Waiting for the agent's turn wait" });
    const terminal = await f.agents.codex("thread")(["turn", "assign", handoffOf((await r.prompt("?add=1")).prompt)]);
    expect(terminal.data).toMatchObject({ identity: { id: "codex:thread" }, delivery: { mode: "pull" } });
    expect(f.subscriptions().find(s => s.recipientId === "codex:thread")!.hostId).toBe("tether:terminal");
    const codexWait = f.agents.codex("thread")(["turn", "wait", f.path, "--actor", terminal.data.identity.name, "--timeout", "3"]);
    await Bun.sleep(50);
    await r.press("codex:thread");
    expect((await codexWait).data.turn).toMatchObject({ agentId: "codex:thread" });
  } finally { await f.close(); }
});

test("takeover rebinds a role across Paseo, Claude Code in cmux and Codex, keeping identity and retiring the old session", async () => {
  const f = await fixture();
  try {
    f.lease();
    await f.hook("beta", "idle");
    const r = await f.reader(CMUX);
    const first = await f.agents.paseo("first")(["turn", "assign", handoffOf((await r.prompt()).prompt)]);
    const role = first.data.identity;
    const toCmux = await f.agents.cmux("beta")(["turn", "takeover", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role.id)}`)).prompt)]);
    expect(toCmux.ok).toBe(true);
    expect(toCmux.data).toMatchObject({ identity: role, delivery: { mode: "cmux" } });
    expect(f.subscriptions()).toMatchObject([{ agentId: role.id, recipientId: "claude:beta", hostId: "tether:cmux" }]);
    expect((await f.agents.paseo("first")(["recents", "add", f.path])).data.go).toMatchObject({ registered: false, reason: "agent_role_reassigned" });
    await r.press(role.id);
    await until(() => f.sent.length === 1);
    await Bun.sleep(30); await f.hook("beta", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    const toCodex = await f.agents.codex("gamma")(["turn", "takeover", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role.id)}`)).prompt)]);
    expect(toCodex.data).toMatchObject({ identity: role, delivery: { mode: "pull" } });
    const back = handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role.id)}`)).prompt);
    const toPaseo = await f.agents.paseo("third")(["turn", "takeover", back]);
    expect(toPaseo.data).toMatchObject({ identity: role, delivery: { mode: "paseo" } });
    expect(f.subscriptions()).toMatchObject([{ agentId: role.id, recipientId: "paseo:third", hostId: "host" }]);
    // Single use and recipient identity hold for every identity kind.
    expect((await f.agents.codex("intruder")(["turn", "takeover", back])).error.code).toBe("handoff_used");
  } finally { await f.close(); }
});

test("mixed hosts on one daemon: prompts are host-neutral, readers report their host explicitly, and nothing falls back to Paseo", async () => {
  const f = await fixture();
  try {
    const targets: [Record<string, string> | undefined, string][] = [[undefined, "browser"], [CMUX, "cmux"], [{ ...CMUX, version: "0.1.0" }, "unknown"], [{ host: "mystery" }, "unknown"], [{ host: "wave", version: "0.1.0" }, "unknown"], [PASEO, "paseo"]];
    const shapes = new Set<string>();
    for (const [target, host] of targets) {
      const prompt = await (await f.reader(target)).prompt();
      expect(prompt.host).toBe(host);
      shapes.add(shape(prompt.prompt));
    }
    expect(shapes.size).toBe(1);
    // No Paseo adapter connected: a Paseo session is refused; a cmux session still joins through cmux.
    const unknown = await f.reader({ host: "mystery" });
    const handoff = handoffOf((await unknown.prompt()).prompt);
    expect((await f.agents.paseo("p")(["turn", "assign", handoff])).error.code).toBe("turn_host_unavailable");
    await f.hook("c", "idle");
    expect((await f.agents.cmux("c")(["turn", "assign", handoff])).data.delivery.mode).toBe("cmux");
    // Paseo connects later; the Paseo session joins as another agent through its own daemon.
    f.lease();
    const added = await f.agents.paseo("p")(["turn", "assign", handoffOf((await (await f.reader(CMUX)).prompt("?add=1")).prompt)]);
    expect(added.data.delivery.mode).toBe("paseo");
    expect(f.subscriptions().map(s => s.hostId).sort()).toEqual(["host", "tether:cmux"]);
    expect(f.daemon.hostTurns.snapshot("local", "host").subscriptions.map(s => s.recipientId)).toEqual(["paseo:p"]);
  } finally { await f.close(); }
});

test("handoff protections hold for non-Paseo sessions", async () => {
  const f = await fixture();
  try {
    const r = await f.reader(CMUX);
    const { prompt } = await r.prompt();
    const none = await runCli(["turn", "assign", handoffOf(prompt)], { config: resolveConfig({ profile: "test", runtimeDir: join(f.directory, "runtime"), configDir: join(f.directory, "config") }), env: {} });
    expect(none.exitCode).toBe(2);
    expect((await f.agents.codex("a")(["turn", "assign", handoffOf(prompt)])).ok).toBe(true);
    expect((await f.agents.codex("a")(["turn", "assign", handoffOf(prompt)])).ok).toBe(true); // same recipient: idempotent receipt
    expect((await f.agents.cmux("b")(["turn", "assign", handoffOf(prompt)])).error.code).toBe("handoff_used");
    expect((await r.prompt()).status).toBe(400); // the empty slot is filled
  } finally { await f.close(); }
});

test("cmux hook records resolve only the session that currently runs the surface", async () => {
  const directory = await mkdtemp("/tmp/tether-cmux-hooks-");
  try {
    const session = (sessionId: string, updatedAt: number, agentLifecycle = "idle") => ({ sessionId, surfaceId: SURFACE.toUpperCase(), workspaceId: WORKSPACE, agentLifecycle, updatedAt });
    await writeFile(join(directory, "claude-hook-sessions.json"), JSON.stringify({ activeSessionsBySurface: { [SURFACE.toUpperCase()]: { sessionId: "new" } }, sessions: { old: session("old", 1), new: session("new", 2, "needsInput") } }));
    expect(await cmuxSession(directory, "claude:old")).toBeUndefined();
    expect(await cmuxSession(directory, "claude:new")).toMatchObject({ surfaceId: SURFACE.toUpperCase(), idle: false });
    await writeFile(join(directory, "codex-hook-sessions.json"), JSON.stringify({ sessions: { a: session("a", 1), b: session("b", 2) } }));
    expect(await cmuxSession(directory, "codex:a")).toBeUndefined();
    expect(await cmuxSession(directory, "codex:b")).toMatchObject({ idle: true });
    expect(await cmuxSession(directory, "paseo:b")).toBeUndefined();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("agent menu withholds takeover for a turn-wait watcher without a role, with a reason", () => {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  const keys = ["document", "Event", "innerWidth", "innerHeight"] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as any)[key] });
  try {
    const menu = createAgentMenu({
      identity: id => ({ id, name: id, kind: "agent", icon: "flame", colorSlot: 1 }),
      hasGo: () => true, hasRole: id => id === "role",
      saveName: async () => {}, prompt: async () => "", notice: () => {},
    });
    const takeover = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === "Copy role takeover prompt")!;
    menu.open("watcher", 0, 0, "doc");
    expect(takeover().disabled).toBe(true);
    expect(takeover().title).toContain("turn wait");
    menu.open("role", 0, 0, "doc");
    expect(takeover().disabled).toBe(false);
  } finally { keys.forEach((key, index) => previous[index] ? Object.defineProperty(globalThis, key, previous[index]!) : delete (globalThis as any)[key]); }
});
