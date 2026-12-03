import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A service whose every connection is owned by process 4242, with Claude Code's session records in a fake folder. */
async function fixture() {
  const root = await realpath(await mkdtemp("/tmp/tether-caller-")); roots.push(root);
  const doc = join(root, "review.md"); await writeFile(doc, "# Review\n\nA unique passage.\n");
  const sessions = join(root, "claude-sessions"); await mkdir(sessions);
  const config = resolveConfig({ profile: "caller-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, accountCheck: { status: "checked" }, claudeSessions: sessions,
    connectionOwnerReader: { owner: () => ({ uid: process.getuid!(), pid: 4242 }) }, web: () => new Response("web") });
  daemons.push(daemon); await daemon.ready;
  const session = (sessionId: string, owner = 4242) => writeFile(join(sessions, `${owner}.json`), JSON.stringify({ pid: owner, sessionId, kind: "interactive" }));
  const call = async (name: string, args: Record<string, unknown>, options: { meta?: Record<string, unknown>; headers?: Record<string, string> } = {}) => {
    const response = await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...options.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { doc, ...args }, ...(options.meta ? { _meta: options.meta } : {}) } }) });
    const { result } = await response.json() as any;
    const text = result.content[0].text as string;
    return { isError: result.isError as boolean | undefined, text, data: (text === "ok" ? {} : JSON.parse(text)) as Record<string, any> };
  };
  const cli = async (args: string[], env: Record<string, string>) => (await runCli(args, { config, env, readBody: async () => "A note." })).response as any;
  return { daemon, config, doc, sessions, call, cli, session, identities: daemon.service.store.identities };
}

test("a Claude caller is known from the process behind its connection, on every call, without agent", async () => {
  const f = await fixture();
  await f.session("conversation-1");
  const first = await f.call("review", { name: "Claude reviewer" });
  const second = await f.call("review", { name: "Claude reviewer" });
  expect(first.isError).toBeUndefined(); expect(second.isError).toBeUndefined();
  // Identified: no ID to carry, and the second call is the same agent, not a clash.
  expect(first.data.agent).toBeUndefined(); expect(second.data.agent).toBeUndefined();
  expect(f.identities.find("claude:conversation-1")?.name).toBe("Claude reviewer");
});

test("/clear starts a new identity even on a kept-alive connection", async () => {
  const f = await fixture();
  await f.session("before-clear");
  expect((await f.call("review", { name: "Before clear" })).data.agent).toBeUndefined();
  // Claude Code rewrites its record when /clear starts a new conversation; the connection may stay open.
  await f.session("after-clear");
  expect((await f.call("review", { name: "After clear" })).data.agent).toBeUndefined();
  expect(f.identities.find("claude:before-clear")?.name).toBe("Before clear");
  expect(f.identities.find("claude:after-clear")?.name).toBe("After clear");
});

test("a failed Claude lookup issues an ID, and the ID the agent passes wins over the lookup", async () => {
  const f = await fixture();
  // No record for the owning process: Tether can't tell, so it issues an ID.
  const issued = await f.call("review", { name: "Unknown host" });
  expect(issued.data.agent).toStartWith("tether:");
  expect(issued.data.news).toContain("issued you the ID in `agent`");
  // A record for another process, or a malformed one, is no identification either.
  await f.session("someone-else", 9999);
  expect((await f.call("review", { name: "Still unknown" })).data.agent).toStartWith("tether:");
  await writeFile(join(f.sessions, "4242.json"), "{");
  expect((await f.call("review", { name: "Malformed" })).data.agent).toStartWith("tether:");
  // A subagent sharing its parent's connection keeps its own issued identity.
  await f.session("parent");
  await f.call("review", { name: "Parent" });
  const sub = await f.call("review", { name: "Subagent", agent: issued.data.agent });
  expect(sub.isError).toBeUndefined(); expect(sub.data.agent).toBeUndefined();
  expect(f.identities.find(issued.data.agent)?.name).toBe("Unknown host");
  expect(f.identities.find("claude:parent")?.name).toBe("Parent");
});

test("the CLI and the agent tools resolve one conversation to one identity", async () => {
  const f = await fixture();
  // Claude Code: the CLI's session variable and the connection's session record.
  await f.session("shared-claude");
  expect((await f.cli(["review", f.doc, "--name", "Claude pair"], { CLAUDE_CODE_SESSION_ID: "shared-claude" })).ok).toBe(true);
  expect((await f.call("review", { name: "ignored" })).data.agent).toBeUndefined();
  // Codex: the CLI's thread variable and the call's metadata.
  expect((await f.cli(["review", f.doc, "--name", "Codex pair"], { CODEX_THREAD_ID: "shared-thread" })).ok).toBe(true);
  expect((await f.call("review", { name: "ignored" }, { meta: { threadId: "shared-thread" } })).data.agent).toBeUndefined();
  // Codex in Paseo: Paseo's agent ID, from the environment and from the plugin's header, wins over the thread.
  expect((await f.cli(["review", f.doc, "--name", "Paseo pair"], { PASEO_AGENT_ID: "paseo-agent", CODEX_THREAD_ID: "inner-thread" })).ok).toBe(true);
  expect((await f.call("review", { name: "ignored" }, { meta: { threadId: "inner-thread" }, headers: { "tether-paseo-agent-id": "paseo-agent" } })).data.agent).toBeUndefined();
  expect(["claude:shared-claude", "codex:shared-thread", "paseo:paseo-agent"].map(id => f.identities.find(id)?.name)).toEqual(["Claude pair", "Codex pair", "Paseo pair"]);
  expect(f.identities.find("codex:inner-thread")).toBeUndefined();
});

test("an archived Paseo agent's name is free at once; a taken-over session frees nothing", async () => {
  const f = await fixture();
  const { token } = f.daemon.hostTurns.lease("local", "paseo-host", "adapter");
  const archived = (agentId: string) => fetch(`${f.daemon.origin}/control/turn/adapter`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "archived", hostId: "paseo-host", token, agentId }) }).then(response => response.json() as Promise<any>);
  f.identities.claim("paseo:first", "Builder");
  expect(() => f.identities.claim("paseo:second", "Builder")).toThrow("Another agent is named");
  expect(await archived("paseo:first")).toEqual({ released: true });
  expect(f.identities.claim("paseo:second", "Builder").identity.name).toBe("Builder");
  // A role taken over by another session: archiving the old session leaves the role's name held.
  f.identities.claim("paseo:role", "Planner");
  f.identities.takeOver("paseo:role", "paseo:successor", "paseo:role");
  expect(await archived("paseo:role")).toEqual({ released: false });
  expect(() => f.identities.claim("paseo:third", "Planner")).toThrow("Another agent is named");
  // A stale lease is refused.
  const stale = await fetch(`${f.daemon.origin}/control/turn/adapter`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "archived", hostId: "paseo-host", token: "stale", agentId: "paseo:second" }) });
  expect(stale.ok).toBe(false);
});

test("an agent Tether can't identify sees its issued ID in a change's result, and keeps its name with it", async () => {
  const f = await fixture();
  const human = await f.cli(["note", f.doc, "--quote", "A unique passage.", "--body", "Human note.", "--name", "human"], {});
  const thread = human.data.thread as string;
  // No session record for the connection and no session variable: each first call issues an ID.
  const firstCalls: Array<[string, Record<string, unknown>, string[]]> = [
    ["note", { quote: "A unique passage.", body: "Agent note." }, ["note", f.doc, "--quote", "A unique passage.", "--body", "Agent note."]],
    ["reply", { thread, body: "Agent reply." }, ["reply", f.doc, thread, "--body", "Agent reply."]],
  ];
  for (const [index, [verb, args, argv]] of firstCalls.entries()) {
    const named = { name: `Tool ${index}` };
    // Through the tools: the ID comes back as `agent`, and a later call with it and the same name is the same agent.
    const tool = await f.call(verb, { ...args, ...named });
    expect(tool.isError).toBeUndefined();
    expect(tool.data.agent).toStartWith("tether:");
    expect(tool.data.news).toContain("issued you the ID in `agent`");
    expect((await f.call("review", { agent: tool.data.agent, name: `Tool ${index}` })).isError).toBeUndefined();
    // Through the CLI, as the agent reads it (no --json).
    const printed = await runCli([...argv, "--name", `Cli ${index}`], { config: f.config, env: {} });
    expect(printed.exitCode).toBe(0);
    const issued = JSON.parse(printed.output!).agent as string;
    expect(issued).toStartWith("tether:");
    expect((await runCli(["review", f.doc, "--agent", issued, "--name", `Cli ${index}`], { config: f.config, env: {} })).exitCode).toBe(0);
  }
  // A first acknowledge has had no review shown, so it is refused and its ID discarded; after a review, it returns nothing.
  expect((await f.call("acknowledge", {})).data.error.message).toContain("`review` shows one");
  const reviewed = (await f.call("review", { name: "Acknowledger" })).data.agent;
  expect((await f.call("acknowledge", { agent: reviewed })).text).toBe("ok");
});
