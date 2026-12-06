import { openReader, readerSocket } from "./reader-launch";
import { expect, setSystemTime, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createDaemon } from "../src/server/server";
import { readControlToken, resolveConfig } from "../src/server/config";
import { runCli } from "../src/cli/main";
import { cmuxSession, DeliveryError, processAlive, SAFE_TYPED_LINE } from "../src/hosts/routes/local";
import { carriedReview } from "../src/server/host-turns";

const WORKSPACE = "11111111-1111-4111-8111-111111111111", SURFACE = "22222222-2222-4222-8222-222222222222";
const CMUX = { host: "cmux", version: "0.64.22", workspace: "workspace:1", surface: "surface:2" };
const PASEO = { host: "paseo", hostId: "host", workspaceId: "workspace" };
const handoffOf = (prompt: string) => /handoff:[a-f0-9-]{36}/.exec(prompt)![0];
const shape = (prompt: string) => prompt.replace(/handoff:[a-f0-9-]{36}/, "handoff:X");
const until = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!await check()) { if (Date.now() > deadline) throw new Error("condition not reached"); await Bun.sleep(10); }
};

/** Disposable profile; agents are fixtures. Nothing reaches a real cmux or Paseo. */
async function fixture() {
  const directory = await realpath(await mkdtemp("/tmp/tether-host-delivery-")), path = join(directory, "doc.md"), hooks = join(directory, "cmuxterm");
  await writeFile(path, "# Garden editor\n\nReview this.\n");
  await mkdir(hooks);
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const sent: { target: { workspaceId: string; surfaceId: string }; text: string; via?: string; agent?: string; afterDraft?: boolean }[] = [], tickets: string[] = [];
  const focused: { workspaceId: string; surfaceId: string }[] = [];
  const queued: { threadId: string; text: string }[] = [];
  let bridge = true, alive = true, codexDaemon = true, refuse: DeliveryError | undefined, holdTickets = false;
  let blocker: "draft" | "dialog" | undefined;
  let observations = 0, identityChecks = 0, queueChecks = 0, livenessChecks = 0, capability = 0;
  /** Stands in for the bridges: they hold only the control token and redeem what the daemon issued. */
  const redeem = async (ticket: string, kind: string) => {
    const response = await fetch(`${daemon.origin}/control/delivery/redeem`, { method: "POST", headers: { authorization: `Bearer ${await readControlToken(config)}`, "content-type": "application/json" }, body: JSON.stringify({ ticket, kind }) });
    if (!response.ok) throw new DeliveryError("ticket refused", false);
    return await response.json() as any;
  };
  const daemon = createDaemon({ config, startupGraceMs: 600_000, cmuxHookDir: hooks, localTurns: {
    sendReady: async () => bridge, alive: async pid => { identityChecks++; return alive && pid === 4242; },
    probe: async pid => { livenessChecks++; return alive && pid === 4242; },
    capabilityKey: async () => String(capability),
    inputBlocker: async () => { observations++; return blocker; },
    send: async ticket => {
      tickets.push(ticket);
      if (holdTickets) throw new DeliveryError("held by the test", false);
      const value = await redeem(ticket, "cmux-send");
      if (refuse) throw refuse;
      sent.push({ target: { workspaceId: value.workspaceId, surfaceId: value.surfaceId }, text: value.text, via: value.via, agent: value.agent, ...(value.afterDraft ? { afterDraft: true } : {}) });
    },
    codexReady: async (pid: number) => { queueChecks++; return pid === 4242 && codexDaemon; },
    codexQueue: async (threadId, text) => { if (refuse) throw refuse; queued.push({ threadId, text }); },
    focus: async target => { focused.push(target); },
  } });
  await daemon.ready;
  const run = async (args: string[], env: Record<string, string>) => (await runCli(args, { config, env })).response as any;
  const agents = {
    paseo: (session: string) => (args: string[]) => run(args, { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: "host" }),
    cmux: (session: string) => (args: string[]) => run(args, { CLAUDE_CODE_SESSION_ID: session, CMUX_WORKSPACE_ID: "workspace:1", CMUX_SURFACE_ID: "surface:2" }),
    terminal: (session: string) => (args: string[]) => run(args, { CLAUDE_CODE_SESSION_ID: session }),
    codex: (thread: string) => (args: string[]) => run(args, { CODEX_THREAD_ID: thread }),
    cmuxCodex: (thread: string) => (args: string[]) => run(args, { CODEX_THREAD_ID: thread, CMUX_WORKSPACE_ID: "workspace:1", CMUX_SURFACE_ID: "surface:2" }),
  };
  /** cmux's own hook record for a Claude session. */
  const hook = (sessionId: string, lifecycle: string | null, updatedAt = Date.now() / 1000, destination = join(hooks, "claude-hook-sessions.json")) => writeFile(destination, JSON.stringify(lifecycle === null ? { sessions: {} } : {
    activeSessionsBySurface: { [SURFACE]: { sessionId } },
    sessions: { [sessionId]: { sessionId, surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: lifecycle, updatedAt, pid: 4242, pidStartSeconds: 1_700_000_000 } },
  }));
  const grant = await daemon.service.open(path);
  async function reader(target?: Record<string, string>) {
    const { cookie, base: base } = await openReader(daemon, grant.documentId, target);
    const get = (route: string) => fetch(new URL(route, base), { headers: { cookie } });
    const post = (route: string, body: object) => fetch(new URL(route, base), { method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    return {
      prompt: async (query = "") => { const response = await get(`api/turn-prompt${query}`); return { status: response.status, ...(await response.json() as any) }; },
      turns: async () => (await (await get("api/turns")).json() as any).agents as any[],
      cancel: async (agentId: string, signalId: string) => (await post("api/turn-cancel", { agentId, signalId })).ok,
      chatAvailable: async (roleId: string) => (await (await get(`api/agent-chat?${new URLSearchParams({ roleId })}`)).json() as any).available,
      openChat: async (roleId: string) => (await post("api/agent-chat", { roleId })).ok,
      press: async (agentId: string, request?: string) => { const response = await post("api/turn", { agentId, operationId: crypto.randomUUID(), ...(request === undefined ? {} : { request }) }); expect(response.ok).toBe(true); return await response.json() as any; },
      /** The reader subscribes, as it does when it opens or returns to view. */
      subscribe: async () => { const socket = await readerSocket(daemon, { base, cookie }); await socket.next(event => event.type === "turns"); socket.close(); },
    };
  }
  return { directory, path, config, daemon, agents, hook, reader, sent, tickets, redeem, grant, queued, focused,
    setCodexDaemon: (value: boolean) => { codexDaemon = value; capability++; },
    setInputBlocker: (value?: "draft" | "dialog") => { blocker = value; },
    observations: () => observations,
    checks: () => ({ identityChecks, queueChecks }),
    livenessChecks: () => livenessChecks,
    setBridge: (value: boolean) => { bridge = value; }, holdTickets: (value: boolean) => { holdTickets = value; }, setAlive: (value: boolean) => { alive = value; }, setRefusal: (value?: DeliveryError) => { refuse = value; },
    subscriptions: () => daemon.hostTurns.subscriptions(), lease: () => daemon.hostTurns.lease("local", "host", "plugin"),
    async close() { await daemon.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test("add for Codex exposes Go only while its actual delivery path can receive", async () => {
  const f = await fixture();
  try {
    f.lease(); // A connected Paseo plugin must never receive a local Codex press.
    const added = await f.agents.cmuxCodex("new-thread")(["add", f.path]);
    expect(added.data.go[0]).toMatchObject({ registered: true, delivery: "pull" });
    const r = await f.reader(CMUX);
    expect((await r.turns())[0]).toMatchObject({ state: "unavailable", reason: expect.stringContaining("No cmux surface") });
    expect((await f.agents.codex("new-thread")(["folio", "list"])).data.files[0]?.agents[0]).toMatchObject({ state: "unavailable" });
    expect(f.daemon.hostTurns.snapshot("local", "host").subscriptions).toEqual([]);
    await writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), JSON.stringify({
      sessions: { thread: { sessionId: "new-thread", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: "idle", updatedAt: Date.now() / 1000, pid: 4242, pidStartSeconds: 1_700_000_000 } },
    }));
    f.setCodexDaemon(false);
    f.setBridge(false);
    await r.subscribe();
    await until(async () => /bridge is unavailable/.test((await r.turns())[0]?.reason ?? ""));
    expect((await r.turns())[0]?.state).toBe("unavailable");
    f.setBridge(true);
    f.setAlive(false);
    await r.subscribe();
    await until(async () => /process is not running/.test((await r.turns())[0]?.reason ?? ""));
    f.setAlive(true);
    // A new hook event records the replacement process; a dead identity never revives from PID liveness alone.
    await writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), await Bun.file(join(f.directory, "cmuxterm", "codex-hook-sessions.json")).text());
    await until(async () => (await r.turns())[0]?.state === "ready");
    await r.press("codex:new-thread");
    await until(() => f.sent.length === 1);
    expect(f.sent[0]).toMatchObject({ target: { workspaceId: WORKSPACE, surfaceId: SURFACE }, agent: "codex", via: "type" });
    expect(f.queued).toEqual([]);
  } finally { await f.close(); }
});

test("add for terminal Codex requires a live document-scoped tether wait", async () => {
  const f = await fixture();
  try {
    const cli = f.agents.codex("terminal-thread");
    const added = await cli(["add", f.path]);
    expect(added.data.go[0].delivery).toBe("pull");
    const r = await f.reader();
    expect((await r.turns())[0]).toMatchObject({ state: "unavailable", reason: expect.stringContaining("tether wait") });
    const other = join(f.directory, "other.md");
    await writeFile(other, "# Other document\n");
    await cli(["add", other]);
    const wait = cli(["wait", f.path, "--timeout", "2"]);
    await until(async () => (await r.turns())[0]?.state === "ready");
    const otherId = f.subscriptions().find(s => s.path.endsWith("/other.md"))!.documentId;
    expect(f.daemon.hostTurns.agents(otherId)[0]?.state).toBe("unavailable");
    await r.press("codex:terminal-thread");
    const received = await wait;
    expect(received.data.turn).toMatchObject({ doc: f.path });
    expect((await r.turns())[0]?.state).toBe("underway");
    await cli(["wait", f.path, "--after", received.data.turn.cursor, "--timeout", "0"]);
    await until(async () => (await r.turns())[0]?.state === "unavailable");
    // A listener expiring without a press also withdraws readiness.
    const expired = cli(["wait", f.path, "--timeout", "1"]);
    await until(async () => (await r.turns())[0]?.state === "ready");
    expect((await expired).data.turn).toBeNull();
    await until(async () => (await r.turns())[0]?.state === "unavailable");
    expect(f.sent).toEqual([]);
    expect(f.queued).toEqual([]);
  } finally { await f.close(); }
});

test("cmux reader empty slot: a Claude session in cmux joins and Go is sent to its surface as a cmux agent message only while idle", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "running");
    const r = await f.reader(CMUX);
    const prompt = await r.prompt();
    expect(prompt.host).toBe("cmux");
    expect(prompt.prompt).toContain(" join 'handoff:");
    const joined = await f.agents.cmux("alpha")(["join", handoffOf(prompt.prompt)]);
    expect(joined.ok).toBe(true);
    expect(joined.data.role).toBe("claude:alpha");
    expect(joined.data.delivery).toBe("cmux");
    expect(f.subscriptions()).toMatchObject([{ agentId: "claude:alpha", recipientId: "claude:alpha", hostId: "tether:cmux" }]);
    // cmux's hooks report it running: busy.
    await until(async () => (await r.turns())[0]?.state === "busy");
    // A press while busy is accepted and held by the host adapter, never sent into the agent's work.
    await r.press("claude:alpha");
    await until(async () => (await r.turns())[0]?.reason === "Held until the cmux agent is idle");
    expect((await r.turns())[0]).toMatchObject({ state: "underway", delivery: "cmux" });
    expect(f.sent).toHaveLength(0);
    // Idle: sent once, with its review, to the mapped surface, as an agent message (nothing typed).
    await f.hook("alpha", "idle", Date.now() / 1000 - 5);
    await until(() => f.sent.length === 1);
    const signalId = (await r.turns())[0]!.signalId!;
    expect(f.sent[0]!.target).toEqual({ workspaceId: WORKSPACE, surfaceId: SURFACE });
    expect(f.sent[0]).toMatchObject({ via: "message", text: f.daemon.hostTurns.signal(signalId)!.text });
    expect(f.sent[0]!.text).toContain("<tether-review>");
    // cmux can't look the Go up: underway until the agent's first call on the document.
    await until(async () => f.daemon.hostTurns.signal(signalId)?.state === "sent");
    expect((await r.turns())[0]?.state).toBe("underway");
    await f.agents.cmux("alpha")(["review", f.path]);
    expect(f.daemon.hostTurns.signal(signalId)?.state).toBe("accepted");
    // Completed once cmux records the agent idle again after the press.
    await Bun.sleep(30);
    await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    await Bun.sleep(100);
    expect(f.sent).toHaveLength(1);
    // A Go the agent never acts on fails when cmux reports it idle.
    await r.press("claude:alpha");
    await until(() => f.sent.length === 2);
    await Bun.sleep(30);
    await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "failed");
    expect((await r.turns())[0]?.reason).toBe("The agent went idle without opening the document.");
  } finally { await f.close(); }
});

test("embedded Codex reports busy and draft together, waits for input clearance without a timer, and never reads draft text", async () => {
  const f = await fixture();
  const codexHook = (lifecycle: string) => writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), JSON.stringify({ activeSessionsBySurface: { [SURFACE]: { sessionId: "thread" } },
    sessions: { thread: { sessionId: "thread", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: lifecycle, updatedAt: Date.now() / 1000 - 5, pid: 4242, pidStartSeconds: 1_700_000_000 } } }));
  try {
    f.setCodexDaemon(false);
    f.setInputBlocker("draft");
    await codexHook("running");
    const r = await f.reader(CMUX);
    await f.agents.cmuxCodex("thread")(["join", handoffOf((await r.prompt()).prompt)]);
    await r.press("codex:thread");
    await until(async () => (await r.turns())[0]?.wait?.input === "draft");
    expect((await r.turns())[0]).toMatchObject({ state: "underway", wait: { agentWorking: true, input: "draft" } });
    await codexHook("idle");
    await until(async () => (await r.turns())[0]?.wait?.agentWorking !== true);
    expect(f.sent).toHaveLength(0);
    // Nothing announces a cleared input, and no timer looks for it: the Go waits for the next event.
    f.setInputBlocker();
    const looked = f.observations();
    await Bun.sleep(300);
    expect(f.observations()).toBe(looked);
    expect(f.sent).toHaveLength(0);
    // The reader returning to view looks again, and the Go is typed.
    await r.subscribe();
    await until(() => f.sent.length === 1);
    expect(f.observations()).toBeLessThan(8);
  } finally { await f.close(); }
});

test("a Go held by unsent text: Cancel cancels it, Go to agent chat focuses the agent, and a second press sends it after the text as one message", async () => {
  const f = await fixture();
  const codexHook = (lifecycle: string) => writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), JSON.stringify({ activeSessionsBySurface: { [SURFACE]: { sessionId: "thread" } },
    sessions: { thread: { sessionId: "thread", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: lifecycle, updatedAt: Date.now() / 1000 - 5, pid: 4242, pidStartSeconds: 1_700_000_000 } } }));
  try {
    f.setCodexDaemon(false);
    f.setInputBlocker("draft");
    await codexHook("idle");
    const r = await f.reader(CMUX);
    await f.agents.cmuxCodex("thread")(["join", handoffOf((await r.prompt()).prompt)]);
    // Go to agent chat brings the agent's cmux surface to the front.
    expect(await r.chatAvailable("codex:thread")).toBe(true);
    expect(await r.openChat("codex:thread")).toBe(true);
    expect(f.focused).toEqual([{ workspaceId: WORKSPACE, surfaceId: SURFACE }]);
    // The first press is held by the unsent text; Cancel cancels it and nothing is sent.
    const first = await r.press("codex:thread");
    await until(async () => (await r.turns())[0]?.wait?.input === "draft");
    expect(await r.cancel("codex:thread", first.signalId)).toBe(true);
    await until(async () => (await r.turns())[0]?.state !== "underway");
    expect(f.sent).toHaveLength(0);
    // Pressed, held, then pressed again (the reader's double-click): typed after the text, and sent once.
    await r.press("codex:thread");
    await until(async () => (await r.turns())[0]?.wait?.input === "draft");
    expect(f.sent).toHaveLength(0);
    await r.press("codex:thread");
    await until(() => f.sent.length === 1);
    expect(f.sent[0]).toMatchObject({ via: "type", agent: "codex", afterDraft: true, target: { workspaceId: WORKSPACE, surfaceId: SURFACE } });
    await Bun.sleep(100);
    expect(f.sent).toHaveLength(1);
  } finally { await f.close(); }
});

test("a cmux dialog holds Go until the agent answers it and becomes idle", async () => {
  const f = await fixture();
  try {
    f.setInputBlocker("dialog");
    await f.hook("alpha", "needsInput");
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    await r.press("claude:alpha");
    await until(async () => (await r.turns())[0]?.wait?.input === "dialog");
    expect((await r.turns())[0]?.wait).toEqual({ input: "dialog" });
    await f.hook("alpha", "idle");
    await Bun.sleep(100);
    expect(f.sent).toHaveLength(0);
    // Answering the dialog lets the agent work, and its hooks report it idle again.
    f.setInputBlocker();
    await f.hook("alpha", "running");
    await f.hook("alpha", "idle");
    await until(() => f.sent.length === 1);
  } finally { await f.close(); }
});

test("Codex in cmux: queued through codex queue on Codex's shared daemon, otherwise typed only at an empty idle prompt", async () => {
  const f = await fixture();
  const codexHook = (lifecycle: string, updatedAt = Date.now() / 1000) => writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), JSON.stringify({ activeSessionsBySurface: { [SURFACE]: { sessionId: "thread" } },
    sessions: { thread: { sessionId: "thread", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: lifecycle, updatedAt, pid: 4242, pidStartSeconds: 1_700_000_000 } } }));
  const line = async (r: Awaited<ReturnType<typeof f.reader>>) => `tether-turn: take your next turn on document id:${f.grant.documentId} signal ${(await r.turns())[0]?.signalId}`;
  try {
    await codexHook("idle");
    const r = await f.reader(CMUX);
    const joined = await f.agents.cmuxCodex("thread")(["join", handoffOf((await r.prompt()).prompt)]);
    expect(joined.data.delivery).toBe("cmux");
    // On the shared daemon: queued once on the session's own thread, nothing typed; completed when idle again.
    await codexHook("idle", Date.now() / 1000 - 5);
    await r.press("codex:thread");
    await until(() => f.queued.length === 1);
    const queued = (await r.turns())[0]!.signalId!;
    // The queue carries the Go with its review, as one argument.
    expect(f.queued[0]).toEqual({ threadId: "thread", text: f.daemon.hostTurns.signal(queued)!.text });
    expect(f.sent).toHaveLength(0);
    await until(async () => f.daemon.hostTurns.signal(queued)?.state === "sent");
    await f.agents.cmuxCodex("thread")(["review", f.path]);
    await Bun.sleep(30);
    await codexHook("idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    // Embedded (launch flags keep it off the daemon): told it is typed, and the bridge gets a typing ticket.
    f.setCodexDaemon(false);
    const embedded = await f.agents.cmuxCodex("thread")(["join", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(joined.data.role)}`)).prompt)]);
    expect(embedded.data.delivery).toBe("cmux");
    await codexHook("idle", Date.now() / 1000 - 5);
    await r.press("codex:thread");
    await until(() => f.sent.length === 1);
    // Typed text can't carry the review: only the ID-built line.
    expect(f.sent[0]).toMatchObject({ target: { workspaceId: WORKSPACE, surfaceId: SURFACE }, via: "type", agent: "codex", text: await line(r) });
    expect(f.queued).toHaveLength(1);
    await until(async () => f.daemon.hostTurns.signal((await r.turns())[0]!.signalId!)?.state === "sent");
    await f.agents.cmuxCodex("thread")(["review", f.path]);
    await Bun.sleep(30);
    await codexHook("idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    // The bridge refused before typing (a draft): back to pull, never uncertain.
    f.setRefusal(new DeliveryError("Not typed: the agent's prompt holds a draft.", false));
    await r.press("codex:thread");
    await until(async () => /Not sent through cmux typing/.test((await r.turns())[0]?.reason ?? ""));
    expect((await r.turns())[0]?.state).toBe("underway");
  } finally { await f.close(); }
});

test("a Go's request leads the review on each route that carries it; the typed route's review returns it until the Go settles", async () => {
  const f = await fixture();
  const REQUEST = "Needs reorganizing; use your best judgment.";
  const keys = (text: string) => Object.keys(carriedReview(text) as object);
  const codexHook = (lifecycle: string, updatedAt = Date.now() / 1000) => writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), JSON.stringify({ activeSessionsBySurface: { [SURFACE]: { sessionId: "thread" } },
    sessions: { thread: { sessionId: "thread", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: lifecycle, updatedAt, pid: 4242, pidStartSeconds: 1_700_000_000 } } }));
  const note = async (body: string) => {
    const { bodyRevision } = await f.daemon.service.read(f.grant.documentId);
    await f.daemon.service.appendEvent({ type: "note", documentId: f.grant.documentId, actor: "hart", operationId: crypto.randomUUID(), expectedBodyRevision: bodyRevision, body,
      anchor: { exact: "Review", prefix: "", suffix: " this.", projectionStart: 16, projectionEnd: 22, bodyRevision } });
  };
  try {
    // A cmux agent message: a request with nothing new is the review alone; with a new note it comes first.
    await f.hook("alpha", "idle", Date.now() / 1000 - 5);
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    await r.press("claude:alpha", REQUEST);
    await until(() => f.sent.length === 1);
    expect(carriedReview(f.sent[0]!.text)).toEqual({ request: REQUEST });
    // A route that carried the review doesn't repeat the request.
    const carried = await f.agents.cmux("alpha")(["review", f.path]);
    expect(carried.data.request).toBeUndefined();
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    await note("Is this clear?");
    await r.press("claude:alpha", REQUEST);
    await until(() => f.sent.length === 2);
    expect(keys(f.sent[1]!.text)).toEqual(["request", "threads"]);
    expect((carriedReview(f.sent[1]!.text) as any).request).toBe(REQUEST);
    await f.agents.cmux("alpha")(["review", f.path]);
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    // A plain press carries no request; a blank one is none.
    await r.press("claude:alpha", "  \n");
    await until(() => f.sent.length === 3);
    expect(carriedReview(f.sent[2]!.text)).toEqual({ threads: [] });
    await f.agents.cmux("alpha")(["review", f.path]);
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");

    // codex queue carries it at the top; typed text carries only the ID-built line, and review returns the request first.
    await codexHook("idle", Date.now() / 1000 - 5);
    const codex = await f.agents.cmuxCodex("thread")(["join", handoffOf((await r.prompt("?add=1")).prompt)]);
    expect(codex.data.delivery).toBe("cmux");
    await note("And this?");
    await r.press("codex:thread", REQUEST);
    await until(() => f.queued.length === 1);
    expect(keys(f.queued[0]!.text)[0]).toBe("request");
    expect((await f.agents.cmuxCodex("thread")(["review", f.path])).data.request).toBeUndefined();
    await Bun.sleep(30); await codexHook("idle");
    await until(async () => (await r.turns()).find(a => a.agentId === "codex:thread")?.state === "ready");
    f.setCodexDaemon(false);
    await codexHook("idle", Date.now() / 1000 - 5);
    await r.press("codex:thread", REQUEST);
    await until(() => f.sent.length === 4);
    const typed = (await r.turns()).find(a => a.agentId === "codex:thread")!.signalId!;
    expect(f.sent[3]).toMatchObject({ via: "type", text: `tether-turn: take your next turn on document id:${f.grant.documentId} signal ${typed}` });
    await until(async () => f.daemon.hostTurns.signal(typed)?.state === "sent");
    const first = await f.agents.cmuxCodex("thread")(["review", f.path]);
    expect(Object.keys(first.data)[0]).toBe("request");
    expect(first.data.request).toBe(REQUEST);
    expect((await f.agents.cmuxCodex("thread")(["review", f.path])).data.request).toBe(REQUEST);
    await Bun.sleep(30); await codexHook("idle");
    await until(async () => f.daemon.hostTurns.signal(typed)?.state === "completed");
    expect((await f.agents.cmuxCodex("thread")(["review", f.path])).data.request).toBeUndefined();

    // tether wait carries it at the top of the review it returns.
    const terminal = await f.agents.terminal("plain")(["join", handoffOf((await r.prompt("?add=1")).prompt)]);
    expect(terminal.data.delivery).toBe("pull");
    const waiting = f.agents.terminal("plain")(["wait", f.path, "--timeout", "3"]);
    await Bun.sleep(50);
    await r.press("claude:plain", REQUEST);
    const waited = await waiting;
    expect(Object.keys(waited.data.review)[0]).toBe("request");
    expect(waited.data.review.request).toBe(REQUEST);

    // Paseo's message carries it at the top.
    f.lease();
    const paseo = await f.agents.paseo("first")(["join", handoffOf((await r.prompt("?add=1")).prompt)]);
    const pressed = await r.press(paseo.data.role, REQUEST);
    expect(keys(f.daemon.hostTurns.signal(pressed.signalId)!.text)[0]).toBe("request");

    // The request lives with the Go only: nothing in the conversation holds it.
    const events = f.daemon.service.store.db.query("SELECT body FROM annotation_events WHERE document_id=?").all(f.grant.documentId) as { body: string | null }[];
    expect(events.length).toBeGreaterThan(0);
    expect(events.some(event => event.body?.includes(REQUEST))).toBe(false);
  } finally { await f.close(); }
});

test("a request the agent didn't receive rides with the next press, the earlier first, and only until one arrives", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "running");
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    await until(async () => (await r.turns())[0]?.state === "busy");
    // Held while the agent works: a later press replaces it and carries its request first.
    const replaced = await r.press("claude:alpha", "first note");
    await r.press("claude:alpha", "second note");
    expect(f.daemon.hostTurns.signal(replaced.signalId)).toMatchObject({ state: "cancelled", reason: "Replaced by a later Go." });
    await f.hook("alpha", "idle", Date.now() / 1000 - 5);
    await until(() => f.sent.length === 1);
    expect(carriedReview(f.sent[0]!.text)).toEqual({ request: ["first note", "second note"] });
    // The agent never opens the document: the Go fails, and a plain press carries both again.
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "failed");
    await r.press("claude:alpha");
    await until(() => f.sent.length === 2);
    expect(carriedReview(f.sent[1]!.text)).toEqual({ request: ["first note", "second note"] });
    // This one arrives; what it carried isn't carried again.
    await f.agents.cmux("alpha")(["review", f.path]);
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    await r.press("claude:alpha", "third note");
    await until(() => f.sent.length === 3);
    expect(carriedReview(f.sent[2]!.text)).toEqual({ request: "third note" });
    await f.agents.cmux("alpha")(["review", f.path]);
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    await r.press("claude:alpha");
    await until(() => f.sent.length === 4);
    expect(carriedReview(f.sent[3]!.text)).toEqual({ threads: [] });
  } finally { await f.close(); }
});

test("a note on a Go still in flight isn't carried, but is owed once that Go fails without arriving", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "idle", Date.now() / 1000 - 5);
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    const first = await r.press("claude:alpha", "note A");
    await until(async () => f.daemon.hostTurns.signal(first.signalId)?.state === "sent");
    // Pressed again before the agent opens the document: the first Go may still arrive, so its note isn't repeated.
    const second = await r.press("claude:alpha", "note B");
    await until(async () => f.daemon.hostTurns.signal(second.signalId)?.state === "sent");
    expect(carriedReview(f.daemon.hostTurns.signal(second.signalId)!.text)).toEqual({ request: "note B" });
    // Idle without a call fails both; the next press carries both notes, oldest first, and then neither is owed.
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => f.daemon.hostTurns.signal(first.signalId)?.state === "failed" && f.daemon.hostTurns.signal(second.signalId)?.state === "failed");
    const third = await r.press("claude:alpha", "note C");
    await until(async () => f.daemon.hostTurns.signal(third.signalId)?.state === "sent");
    expect(carriedReview(f.daemon.hostTurns.signal(third.signalId)!.text)).toEqual({ request: ["note A", "note B", "note C"] });
    await f.agents.cmux("alpha")(["review", f.path]);
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    const fourth = await r.press("claude:alpha");
    await until(async () => f.daemon.hostTurns.signal(fourth.signalId)?.state === "sent");
    expect(carriedReview(f.daemon.hostTurns.signal(fourth.signalId)!.text)).toEqual({ threads: [] });
  } finally { await f.close(); }
});

test("a Go retired by takeover or removal carries its note to the next press, pending or in flight; a cancelled one doesn't", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "running");
    const r = await f.reader(CMUX);
    const joined = await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    const role = joined.data.role as string;
    await until(async () => (await r.turns())[0]?.state === "busy");
    // Withdrawn by the human: not carried.
    const withdrawn = await r.press(role, "withdrawn note");
    await until(async () => (await r.turns())[0]?.cancellable === true);
    f.daemon.hostTurns.cancel(f.grant.documentId, role, withdrawn.signalId);
    // Pending, held while the agent works, then retired by a takeover: not replayed, but its note is owed.
    const pending = await r.press(role, "pending note");
    await f.agents.terminal("beta")(["join", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role)}`)).prompt)]);
    expect(f.daemon.hostTurns.signal(pending.signalId)?.state).toBe("cancelled");
    // In flight (sent, never opened), then retired by removing the agent.
    await f.hook("alpha", "idle", Date.now() / 1000 - 5);
    const back = await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role)}`)).prompt)]);
    expect(back.data.delivery).toBe("cmux");
    const flying = await r.press(role, "in-flight note");
    await until(async () => f.daemon.hostTurns.signal(flying.signalId)?.state === "sent");
    expect(carriedReview(f.daemon.hostTurns.signal(flying.signalId)!.text)).toEqual({ request: ["pending note", "in-flight note"] });
    await f.agents.cmux("alpha")(["leave", f.path]);
    expect(f.daemon.hostTurns.signal(flying.signalId)?.state).toBe("failed");
    await f.agents.cmux("alpha")(["add", f.path]);
    const next = await r.press(role, "new note");
    await until(async () => f.daemon.hostTurns.signal(next.signalId)?.state === "sent");
    expect(carriedReview(f.daemon.hostTurns.signal(next.signalId)!.text)).toEqual({ request: ["pending note", "in-flight note", "new note"] });
  } finally { await f.close(); }
});

test("a Go's request is held to a note's limit", async () => {
  const f = await fixture();
  try {
    const r = await f.reader();
    await f.agents.terminal("plain")(["join", handoffOf((await r.prompt()).prompt)]);
    const { cookie, base } = await openReader(f.daemon, f.grant.documentId);
    const response = await fetch(new URL("api/turn", base), { method: "POST", headers: { cookie, origin: f.daemon.origin, "content-type": "application/json" },
      body: JSON.stringify({ agentId: "claude:plain", request: "x".repeat(256 * 1024 + 1) }) });
    expect(response.status).toBe(400);
  } finally { await f.close(); }
});

test("cmux without a mapped surface or bridge falls back to tether wait and says so", async () => {
  const f = await fixture();
  try {
    await f.hook("other", "idle");
    const r = await f.reader(CMUX);
    const joined = await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    expect(joined.data.delivery).toBe("pull");
    expect(joined.data.news).toContain(`tether wait ${f.path}`);
    await r.press("claude:alpha");
    await until(async () => /No cmux surface runs this agent/.test((await r.turns())[0]?.reason ?? ""));
    const waited = await f.agents.cmux("alpha")(["wait", f.path, "--timeout", "2"]);
    expect(waited.data.turn).toMatchObject({ doc: f.path });
    expect(waited.data.annotationWarning).toBeUndefined();
    expect(f.sent).toHaveLength(0);
    // Mapped and idle, but no bridge: still held for pull.
    await f.hook("alpha", "idle");
    f.setBridge(false);
    await f.agents.cmux("alpha")(["wait", f.path, "--after", waited.data.turn.cursor, "--timeout", "0"]);
    await r.press("claude:alpha");
    await until(async () => /cmux bridge is unavailable/.test((await r.turns())[0]?.reason ?? ""));
    expect(f.sent).toHaveLength(0);
    // The bridge recovers and rewrites its record: that event, not a timer, sends the held Go.
    await Bun.sleep(300);
    f.setBridge(true);
    await Bun.sleep(300);
    expect(f.sent).toHaveLength(0);
    await mkdir(dirname(f.config.cmuxBridgePath), { recursive: true });
    await writeFile(f.config.cmuxBridgePath, "{}");
    await until(() => f.sent.length === 1);
  } finally { await f.close(); }
});

test("retained tether:wave registrations persist and complete Go through the local pull loop", async () => {
  const f = await fixture();
  try {
    const r = await f.reader();
    const joined = await f.agents.terminal("legacy")(["join", handoffOf((await r.prompt()).prompt)]);
    expect(joined.ok).toBe(true);
    const subscription = f.subscriptions()[0]!;
    f.daemon.hostTurns.unregister(subscription.documentId, subscription.agentId);
    f.daemon.hostTurns.register({ ...subscription, hostId: "tether:wave" });
    const stored = f.daemon.service.store.db.query("SELECT host_id FROM endpoints WHERE participant_id=?").get(subscription.agentId) as { host_id: string };
    expect(stored.host_id).toBe("tether:wave");
    await r.press("claude:legacy");
    // Until tether wait claims the press, the Go says what holds it: nobody is listening.
    await until(async () => (await r.turns())[0]?.reason === "The agent is not listening; run tether wait");
    expect((await r.turns())[0]?.state).toBe("underway");
    const received = await f.agents.terminal("legacy")(["wait", f.path, "--timeout", "0"]);
    expect(received.data.turn.doc).toBe(f.path);
    expect((await r.turns())[0]).toMatchObject({ state: "underway", delivery: "pull" });
    await f.agents.terminal("legacy")(["wait", f.path, "--after", received.data.turn.cursor, "--timeout", "0"]);
    await until(async () => (await r.turns())[0]?.state === "unavailable");
    expect((await r.turns())[0]).toMatchObject({ state: "unavailable", delivery: "pull", reason: expect.stringContaining("tether wait") });
    expect(f.sent).toEqual([]);
    expect(f.queued).toEqual([]);
  } finally { await f.close(); }
});

test("plain terminals pull through tether wait, and rearming never replays", async () => {
  const f = await fixture();
  try {
    const r = await f.reader();
    const prompt = await r.prompt();
    expect(prompt.host).toBe("browser");
    const joined = await f.agents.terminal("plain")(["join", handoffOf(prompt.prompt)]);
    expect(joined.data.delivery).toBe("pull");
    expect(joined.data.news).toContain(`tether wait ${f.path}`);
    expect(f.subscriptions()[0]!.hostId).toBe("tether:terminal");
    const waiting = f.agents.terminal("plain")(["wait", f.path, "--timeout", "3"]);
    await Bun.sleep(50);
    await r.press("claude:plain");
    const got = await waiting;
    const cursor = got.data.turn.cursor;
    expect(cursor).toMatch(/^pull:/);
    expect((await r.turns())[0]).toMatchObject({ state: "underway" });
    // A wait without the cursor returns the same unconfirmed turn to the same session; another session gets nothing.
    expect((await f.agents.terminal("plain")(["wait", f.path, "--timeout", "0"])).data.turn.cursor).toBe(cursor);
    const rearmed = await f.agents.terminal("plain")(["wait", f.path, "--after", cursor, "--timeout", "0"]);
    expect(rearmed.data.turn).toBeNull();
    await until(async () => (await r.turns())[0]?.state === "unavailable");
    expect((await r.turns())[0]).toMatchObject({ state: "unavailable", delivery: "pull", reason: expect.stringContaining("tether wait") });
    await r.press("claude:plain");
    await until(async () => (await r.turns())[0]?.state === "underway");
    expect((await r.turns())[0]).toMatchObject({ state: "underway", reason: "The agent is not listening; run tether wait" });
    const terminal = await f.agents.codex("thread")(["join", handoffOf((await r.prompt("?add=1")).prompt)]);
    expect(terminal.data).toMatchObject({ role: "codex:thread", delivery: "pull" });
    expect(f.subscriptions().find(s => s.recipientId === "codex:thread")!.hostId).toBe("tether:terminal");
    const codexWait = f.agents.codex("thread")(["wait", f.path, "--timeout", "3"]);
    await Bun.sleep(50);
    await r.press("codex:thread");
    expect((await codexWait).data.turn).toMatchObject({ doc: f.path });
  } finally { await f.close(); }
});

test("takeover rebinds a role across Paseo, Claude Code in cmux and Codex, keeping identity and retiring the old session", async () => {
  const f = await fixture();
  try {
    f.lease();
    await f.hook("beta", "idle");
    const r = await f.reader(CMUX);
    const first = await f.agents.paseo("first")(["join", handoffOf((await r.prompt()).prompt)]);
    const role = { id: first.data.role as string, ...f.daemon.service.store.identities.find(first.data.role) };
    const toCmux = await f.agents.cmux("beta")(["join", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role.id)}`)).prompt)]);
    expect(toCmux.ok).toBe(true);
    expect(toCmux.data).toMatchObject({ role: role.id, delivery: "cmux" });
    expect(f.subscriptions()).toMatchObject([{ agentId: role.id, recipientId: "claude:beta", hostId: "tether:cmux" }]);
    expect((await f.agents.paseo("first")(["add", f.path])).data.go).toMatchObject([{ registered: false, message: "This session's role was taken over. Stop using its identity; the new session owns it." }]);
    await r.press(role.id);
    await until(() => f.sent.length === 1);
    await f.agents.cmux("beta")(["review", f.path]);
    await Bun.sleep(30); await f.hook("beta", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    const toCodex = await f.agents.codex("gamma")(["join", handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role.id)}`)).prompt)]);
    expect(toCodex.data).toMatchObject({ role: role.id, delivery: "pull" });
    const back = handoffOf((await r.prompt(`?agentId=${encodeURIComponent(role.id)}`)).prompt);
    const toPaseo = await f.agents.paseo("third")(["join", back]);
    expect(toPaseo.data).toMatchObject({ role: role.id, delivery: "paseo" });
    expect(f.daemon.service.store.identities.find(role.id)).toEqual(f.daemon.service.store.identities.find(first.data.role));
    expect(f.subscriptions()).toMatchObject([{ agentId: role.id, recipientId: "paseo:third", hostId: "host" }]);
    // Single use and recipient identity hold for every identity kind.
    expect((await f.agents.codex("intruder")(["join", back])).error.code).toBe("handoff_used");
  } finally { await f.close(); }
});

test("mixed hosts on one daemon: prompts are host-neutral, readers report their host explicitly, and nothing falls back to Paseo", async () => {
  const f = await fixture();
  try {
    const targets: [Record<string, string> | undefined, string][] = [[undefined, "browser"], [CMUX, "cmux"], [{ ...CMUX, version: "0.1.0" }, "unknown"], [{ host: "mystery" }, "unknown"], [PASEO, "paseo"]];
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
    expect((await f.agents.paseo("p")(["join", handoff])).error.code).toBe("turn_host_unavailable");
    await f.hook("c", "idle");
    expect((await f.agents.cmux("c")(["join", handoff])).data.delivery).toBe("cmux");
    // Paseo connects later; the Paseo session joins as another agent through its own daemon.
    f.lease();
    const added = await f.agents.paseo("p")(["join", handoffOf((await (await f.reader(CMUX)).prompt("?add=1")).prompt)]);
    expect(added.data.delivery).toBe("paseo");
    expect(f.subscriptions().map(s => s.hostId).sort()).toEqual(["host", "tether:cmux"]);
    expect(f.daemon.hostTurns.snapshot("local", "host").subscriptions.map(s => s.recipientId)).toEqual(["paseo:p"]);
  } finally { await f.close(); }
});

test("handoff protections hold for non-Paseo sessions", async () => {
  const f = await fixture();
  try {
    const r = await f.reader(CMUX);
    const { prompt } = await r.prompt();
    const none = await runCli(["join", handoffOf(prompt)], { config: resolveConfig({ profile: "test", runtimeDir: join(f.directory, "runtime"), configDir: join(f.directory, "config") }), env: {} });
    expect(none.exitCode).toBe(2);
    expect((await f.agents.codex("a")(["join", handoffOf(prompt)])).ok).toBe(true);
    expect((await f.agents.codex("a")(["join", handoffOf(prompt)])).ok).toBe(true); // same recipient: idempotent receipt
    expect((await f.agents.cmux("b")(["join", handoffOf(prompt)])).error.code).toBe("handoff_used");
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

test("hostile filenames never reach a typed line: what cmux types is built from IDs and is shell-inert", async () => {
  const f = await fixture();
  // Embedded Codex: off the shared daemon, so its Go is typed.
  const codexHook = () => writeFile(join(f.directory, "cmuxterm", "codex-hook-sessions.json"), JSON.stringify({ activeSessionsBySurface: { [SURFACE]: { sessionId: "hostile" } },
    sessions: { hostile: { sessionId: "hostile", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: "idle", updatedAt: Date.now() / 1000 - 5, pid: 4242, pidStartSeconds: 1_700_000_000 } } }));
  try {
    f.setCodexDaemon(false);
    for (const name of ["$(touch pwned)", "`id`", "esc\x1b[2Jx", "ctl\x03\x15c", "tab\tname", "quote'\"; rm -rf ~ #"]) {
      const path = join(f.directory, `${name}.md`);
      await writeFile(path, `# ${name}\n`);
      const grant = await f.daemon.service.open(path);
      await codexHook();
      const assigned = await f.agents.cmuxCodex("hostile")(["add", path]);
      expect(assigned.data.go).toMatchObject([{ registered: true, delivery: "cmux" }]);
      const before = f.sent.length;
      const { cookie, base } = await openReader(f.daemon, grant.documentId, CMUX);
      const response = await fetch(new URL("api/turn", base), { method: "POST", headers: { cookie, origin: f.daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ agentId: "codex:hostile", operationId: crypto.randomUUID() }) });
      expect(response.ok).toBe(true);
      await until(() => f.sent.length === before + 1);
      const line = f.sent.at(-1)!.text;
      expect(f.sent.at(-1)!.via).toBe("type");
      expect(line).toMatch(SAFE_TYPED_LINE);
      expect(line).not.toMatch(/[\p{Cc}$`'"<>|;&(){}\[\]*?~#\\]/u);
      expect(line).toContain(`id:${grant.documentId}`);
    }
  } finally { await f.close(); }
});

test("an agent that exited to its shell, a refused message, and a failure after queueing are handled distinctly", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "idle");
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    // Exited to the shell: the stale hook record still says idle, but the process is gone.
    f.setAlive(false);
    await r.press("claude:alpha");
    await until(async () => /cmux process is not running/.test((await r.turns())[0]?.reason ?? ""));
    expect(f.sent).toHaveLength(0);
    const pulled = await f.agents.cmux("alpha")(["wait", f.path, "--timeout", "1"]);
    expect(pulled.data.turn.doc).toBe(f.path);
    await f.agents.cmux("alpha")(["wait", f.path, "--after", pulled.data.turn.cursor, "--timeout", "0"]);
    // cmux refused the message (older cmux, messages off): back to pull, never uncertain.
    f.setAlive(true);
    f.setRefusal(new DeliveryError("Recipient has messages disabled.", false));
    await r.press("claude:alpha");
    await until(async () => /Not sent through a cmux message/.test((await r.turns())[0]?.reason ?? ""));
    expect((await r.turns())[0]?.state).toBe("underway");
    const requeued = await f.agents.cmux("alpha")(["wait", f.path, "--timeout", "1"]);
    expect(requeued.data.turn.doc).toBe(f.path);
    await f.agents.cmux("alpha")(["wait", f.path, "--after", requeued.data.turn.cursor, "--timeout", "0"]);
    // The message may have been queued: sent, never resent; the agent's call or cmux's idle report settles it.
    f.setRefusal(new DeliveryError("bridge connection lost", true));
    const lost = await r.press("claude:alpha");
    await until(async () => f.daemon.hostTurns.signal(lost.signalId)?.state === "sent");
    expect((await r.turns())[0]?.state).toBe("underway");
    await f.agents.cmux("alpha")(["review", f.path]);
    expect(f.daemon.hostTurns.signal(lost.signalId)?.state).toBe("accepted");
    await Bun.sleep(30); await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    // cmux can't take this text at all: the Go fails with the reason, and nothing falls back.
    f.setRefusal(new DeliveryError("The Go is too large for cmux to take.", false, true));
    await r.press("claude:alpha");
    await until(async () => (await r.turns())[0]?.state === "failed");
    expect((await r.turns())[0]?.reason).toBe("The Go is too large for cmux to take.");
  } finally { await f.close(); }
});

test("delivery tickets are single use, kind-bound, and the bridge routes accept nothing else", async () => {
  const f = await fixture();
  try {
    await expect(f.redeem(crypto.randomUUID(), "cmux-send")).rejects.toThrow("ticket refused");
    await f.hook("alpha", "idle");
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    await r.press("claude:alpha");
    await until(() => f.sent.length === 1);
    // A token holder replaying the redeemed ticket, or using it for another kind, gets nothing.
    await expect(f.redeem(f.tickets[0]!, "cmux-send")).rejects.toThrow("ticket refused");
    const token = await readControlToken(f.config);
    const forged = await fetch(`${f.daemon.origin}/control/delivery/redeem`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ ticket: "x", kind: "cmux-send" }) });
    expect(forged.status).toBe(403);
    // Local hosts can't be leased by an outside adapter.
    const lease = await fetch(`${f.daemon.origin}/control/turn/adapter`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ action: "lease", hostId: "tether:cmux", instance: "intruder" }) });
    expect(lease.ok).toBe(false);
  } finally { await f.close(); }
});

test("process liveness rejects a dead PID and a reused PID with a different start time", async () => {
  const child = Bun.spawn(["/bin/sleep", "5"]);
  try {
    const out = await new Response(Bun.spawn(["/bin/ps", "-o", "lstart=", "-p", String(child.pid)], { env: { LC_ALL: "C", PATH: "/bin:/usr/bin" } }).stdout).text();
    const started = Date.parse(out.trim()) / 1000;
    expect(await processAlive(child.pid, started)).toBe(true);
    expect(await processAlive(child.pid, started - 3600)).toBe(false);
  } finally { child.kill(); await child.exited; }
  expect(await processAlive(child.pid, 0)).toBe(false);
});

test("a refreshed dead hook cannot hide the live Codex replacement on the same cmux surface", async () => {
  const f = await fixture();
  try {
    const hooks = join(f.directory, "cmuxterm", "codex-hook-sessions.json");
    const current = { sessionId: "replacement", workspaceId: WORKSPACE, surfaceId: SURFACE, updatedAt: 100, agentLifecycle: "idle", pid: 4242, pidStartSeconds: 2 };
    const stale = { ...current, sessionId: "ended", updatedAt: 100.006, agentLifecycle: "unknown", pid: 4241, pidStartSeconds: 1 };
    const write = (sessions: object, activeSessionsBySurface?: object) => writeFile(hooks, JSON.stringify({ sessions, ...(activeSessionsBySurface ? { activeSessionsBySurface } : {}) }));
    await write({ stale, current });
    const alive = async (pid: number, startedAt: number) => pid === 4242 && startedAt === 2;
    expect(await cmuxSession(join(f.directory, "cmuxterm"), "codex:replacement", alive)).toMatchObject({ surfaceId: SURFACE, pid: 4242, idle: true });
    // A live competitor or one whose identity cannot be checked must still fence delivery.
    expect(await cmuxSession(join(f.directory, "cmuxterm"), "codex:replacement", async () => true)).toBeUndefined();
    await write({ stale: { ...stale, pid: undefined }, current });
    expect(await cmuxSession(join(f.directory, "cmuxterm"), "codex:replacement", alive)).toBeUndefined();
    await write({ stale, current }, { [SURFACE]: { sessionId: "ended" } });
    expect(await cmuxSession(join(f.directory, "cmuxterm"), "codex:replacement", alive)).toBeUndefined();
    await write({ stale, current });
    f.setCodexDaemon(false);
    const added = await f.agents.cmuxCodex("replacement")(["add", f.path]);
    expect(added.data.go[0].delivery).toBe("cmux");
    const reader = await f.reader(CMUX);
    expect((await reader.turns())[0]?.state).toBe("ready");
    await reader.press("codex:replacement");
    await until(() => f.sent.length === 1);
    expect(f.sent[0]).toMatchObject({ target: { surfaceId: SURFACE, workspaceId: WORKSPACE }, agent: "codex" });
    expect(f.queued).toEqual([]);
  } finally { await f.close(); }
});


test("readiness shares observations across documents, uses no idle identity/queue probes, and watches atomic hook replacement", async () => {
  const f = await fixture();
  try {
    await f.agents.cmux("idle-agent")(["add", f.path]);
    const r = await f.reader(CMUX);
    // Arm the watcher before publishing the first hook, then wait for it to observe the hook.
    await until(async () => (await r.turns())[0]?.reason?.startsWith("No cmux surface") === true);
    const hook = join(f.directory, "cmuxterm", "claude-hook-sessions.json");
    const temporary = join(f.directory, "claude-hook-sessions.json.next");
    await f.hook("idle-agent", "idle", undefined, temporary);
    await rename(temporary, hook);
    await until(async () => (await r.turns())[0]?.state === "ready");
    const before = f.checks(), probes = f.livenessChecks();
    // Idle, with no Go underway: nothing is probed at all.
    await Bun.sleep(300);
    expect(f.livenessChecks()).toBe(probes);
    expect(f.checks()).toEqual(before);
    const next = JSON.parse(await Bun.file(hook).text());
    next.activeSessionsBySurface[SURFACE].sessionId = "replacement";
    await writeFile(temporary, JSON.stringify(next)); await rename(temporary, hook);
    await until(async () => (await r.turns())[0]?.state === "unavailable");
    await r.press("claude:idle-agent"); await Bun.sleep(100);
    expect(f.sent).toHaveLength(0); expect(f.queued).toHaveLength(0);
  } finally { await f.close(); }
});

test("queue capability loss updates readiness and is revalidated before delivery", async () => {
  const f = await fixture();
  try {
    const hook = join(f.directory, "cmuxterm", "codex-hook-sessions.json");
    await writeFile(hook, JSON.stringify({ sessions: { q: { sessionId: "queue-agent", surfaceId: SURFACE, workspaceId: WORKSPACE, agentLifecycle: "idle", updatedAt: Date.now() / 1000, pid: 4242, pidStartSeconds: 1_700_000_000 } } }));
    f.setBridge(false);
    await f.agents.cmuxCodex("queue-agent")(["add", f.path]);
    const r = await f.reader(CMUX);
    await until(async () => (await r.turns())[0]?.state === "ready");
    await Bun.sleep(100); // Let registration and its hook event settle before sampling steady idle.
    const before = f.checks(); await Bun.sleep(160); expect(f.checks()).toEqual(before);
    f.setCodexDaemon(false);
    await r.subscribe();
    await until(async () => (await r.turns())[0]?.state === "unavailable");
    await r.press("codex:queue-agent"); await Bun.sleep(100);
    expect(f.queued).toHaveLength(0); expect(f.sent).toHaveLength(0);
  } finally { await f.close(); }
});

test("the local Go route runs no timer with no cmux slot and no Go underway", async () => {
  const f = await fixture();
  try {
    const snapshots = () => calls;
    let calls = 0;
    const snapshot = f.daemon.hostTurns.snapshot.bind(f.daemon.hostTurns);
    f.daemon.hostTurns.snapshot = (...args) => { calls++; return snapshot(...args); };
    await Bun.sleep(200);
    expect(snapshots()).toBe(0);
    // A terminal agent registered and waiting for nothing: still nothing on a timer.
    const r = await f.reader();
    await f.agents.terminal("solo")(["join", handoffOf((await r.prompt()).prompt)]);
    await Bun.sleep(100);
    const settled = snapshots();
    await Bun.sleep(300);
    expect(snapshots()).toBe(settled);
  } finally { await f.close(); }
});

test("a cmux slot runs no timer, with or without a Go underway; a reader's subscribe checks it again, and hook events move a Go underway", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "idle");
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    await until(async () => (await r.turns())[0]?.state === "ready");
    // The agent exits while the reader stays on screen: its button stays until the reader looks again.
    f.setAlive(false);
    const probes = f.livenessChecks(), checked = f.checks();
    // A hook event that changes nothing cmux recorded (here a mode change) checks nothing either.
    await chmod(join(f.directory, "cmuxterm", "claude-hook-sessions.json"), 0o600);
    await Bun.sleep(300);
    expect(f.livenessChecks()).toBe(probes);
    expect(f.checks()).toEqual(checked);
    expect((await r.turns())[0]?.state).toBe("ready");
    await r.subscribe();
    await until(async () => /process is not running/.test((await r.turns())[0]?.reason ?? ""));
    // A new process in the surface: its hook event makes it ready again.
    f.setAlive(true);
    await f.hook("alpha", "idle");
    await until(async () => (await r.turns())[0]?.state === "ready");
    // A Go held for a working agent runs no timer: nothing is looked at until cmux's hooks record a change.
    await f.hook("alpha", "running");
    await until(async () => (await r.turns())[0]?.state === "busy");
    const held = await r.press("claude:alpha");
    await until(async () => (await r.turns())[0]?.reason === "Held until the cmux agent is idle");
    const looked = f.checks(), probed = f.livenessChecks(), observed = f.observations();
    await Bun.sleep(300);
    expect(f.checks()).toEqual(looked);
    expect(f.livenessChecks()).toBe(probed);
    expect(f.observations()).toBe(observed);
    expect(f.daemon.hostTurns.signal(held.signalId)?.state).toBe("pending");
    // The hook write that records the agent idle delivers the Go.
    await f.hook("alpha", "idle");
    await until(() => f.sent.length === 1);
    // The agent's session ends during the Go: the press reports it.
    await f.hook("alpha", null);
    await until(() => f.daemon.hostTurns.signal(held.signalId)?.state === "failed");
    expect(f.daemon.hostTurns.signal(held.signalId)?.reason).toBe("The agent's cmux session ended.");
    // Settled: the timer stops.
    const settled = f.livenessChecks();
    await Bun.sleep(300);
    expect(f.livenessChecks()).toBe(settled);
  } finally { await f.close(); }
});

test("an expired delivery ticket is refused and dropped when presented", async () => {
  const f = await fixture();
  try {
    await f.hook("alpha", "idle");
    const r = await f.reader(CMUX);
    await f.agents.cmux("alpha")(["join", handoffOf((await r.prompt()).prompt)]);
    f.holdTickets(true);
    await r.press("claude:alpha");
    await until(() => f.tickets.length === 1);
    const ticket = f.tickets[0]!;
    setSystemTime(new Date(Date.now() + 16_000));
    await expect(f.redeem(ticket, "cmux-send")).rejects.toThrow("ticket refused");
    setSystemTime();
    // Within its time again, it is still refused: it was dropped, not merely out of date.
    await expect(f.redeem(ticket, "cmux-send")).rejects.toThrow("ticket refused");
  } finally { setSystemTime(); await f.close(); }
});
