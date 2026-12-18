import { createHash } from "node:crypto";
import { bodyRevision, createAnchor } from "../src/core/annotation-ledger";
import { encodePng } from "../src/documents/visual-png";
import { runCli } from "../src/cli/main";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { handleMcp } from "../src/server/mcp";
import { agentFailure } from "../src/server/server";
import { macAccountCheck } from "./mac-account";
const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp("/tmp/tether-mcp-")); roots.push(root);
  const doc = join(root, "review.md"); await writeFile(doc, "# Review\n\nA unique passage. Repeat here. Repeat there.\n");
  const config = resolveConfig({ profile: "mcp-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600000 });
  daemons.push(daemon); await daemon.ready;
  const rpc = async (method: string, params: any = {}, query = "", headers = {}) => {
    const response = await fetch(`${daemon.origin}/mcp${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { response, value: await response.json() as any };
  };
  const call = async (name: string, args: any, query = "", meta?: Record<string, unknown>) => {
    const { value } = await rpc("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, query);
    // One representation: the text block alone.
    expect(value.result.data).toBeUndefined(); expect(value.result.content).toHaveLength(1);
    const text = value.result.content[0].text as string;
    return { isError: value.result.isError, text, data: text.startsWith("{") ? JSON.parse(text) : undefined };
  };
  return { daemon, doc, rpc, call, config };
}
test("stateless MCP negotiates all client revisions and exposes the eight tools", async () => {
  const { daemon, rpc } = await fixture();
  for (const protocolVersion of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const { response, value } = await rpc("initialize", { protocolVersion });
    expect(value.result.protocolVersion).toBe(protocolVersion); expect(response.headers.has("mcp-session-id")).toBe(false);
  }
  expect((await rpc("server/discover")).value.result.protocolVersion).toBe("2026-07-28");
  const tools = (await rpc("tools/list")).value.result.tools;
  expect(tools.map((tool: any) => tool.name)).toEqual(["review", "thread", "reply", "note", "acknowledge", "add", "moved", "leave"]);
  expect(tools.filter((tool: any) => tool.annotations.readOnlyHint).map((tool: any) => tool.name)).toEqual(["review", "thread"]);
  expect((await rpc("ping")).value.result).toEqual({});
  expect((await fetch(`${daemon.origin}/mcp`)).status).toBe(405);
  expect((await fetch(`${daemon.origin}/mcp`, { method: "DELETE" })).status).toBe(200);
  expect((await fetch(`${daemon.origin}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status).toBe(202);
  expect((await rpc("resources/list")).value.error.code).toBe(-32601);
});
test("review loop: an unknown caller is issued an ID, replies, resolves, acknowledges; foreign Origins are refused", async () => {
  const { doc, rpc, call } = await fixture();
  const { value } = await rpc("tools/call", { name: "note", arguments: { doc, name: "human", quote: "unique passage", body: "Question" } });
  expect(Object.keys(value.result).sort()).toEqual(["content"]);
  expect(value.result.content).toEqual([{ type: "text", text: expect.stringMatching(/^Started thread a-\S+\.$/) }]);
  const start = (await call("review", { doc, name: "Reviewer" }, "?callerAgentId=")).data;
  expect(start.agent).toStartWith("tether:");
  expect(start.news).toContain("issued you the ID in `agent`");
  const id = start.threads[0].id;
  expect(start.threads[0]).toEqual({ id, quote: "unique passage", messages: [{ author: "you", body: "Question" }] });
  expect((await call("reply", { doc, agent: start.agent, thread: id, body: "Answer", resolve: true }, "?callerAgentId=")).text).toBe(`Replied in thread ${id} and resolved it.`);
  const thread = (await call("thread", { doc, agent: start.agent, thread: id }, "?callerAgentId=")).data;
  expect(thread.status).toBe("resolved"); expect(thread.messages[1]).toEqual({ author: "Reviewer", body: "Answer" });
  expect((await call("acknowledge", { doc, agent: start.agent }, "?callerAgentId=")).text).toBe("ok");
  const foreign = await rpc("tools/call", { name: "reply", arguments: { doc, thread: id, body: "No" } }, "", { origin: "https://foreign.example" });
  expect(foreign.response.status).toBe(403); expect(foreign.value.error.code).toBe("origin_mismatch"); expect(foreign.response.headers.has("access-control-allow-origin")).toBe(false);
  expect((await call("thread", { doc, thread: id })).data.messages).toHaveLength(2);
});
test("repeated quotes use context", async () => {
  const { doc, rpc, call } = await fixture();
  const { value } = await rpc("tools/call", { name: "note", arguments: { doc, name: "human", quote: "Repeat", body: "Which?" } });
  expect(Object.keys(value.result).sort()).toEqual(["content", "isError"]);
  expect(value.result.isError).toBe(true);
  const ambiguous = JSON.parse(value.result.content[0].text);
  expect(ambiguous.error.code).toBe("quote_ambiguous");
  expect(ambiguous.error.message).toContain("prefix");
  expect(ambiguous.error.details.candidates[0].prefix).toBeString();
  expect((await call("note", { doc, name: "human", quote: "Repeat", suffix: " there.", body: "Here" })).isError).toBeUndefined();
});
test("thread returns long messages whole", async () => {
  const { doc, call } = await fixture();
  const text = "🐚".repeat(12000);
  expect((await call("note", { doc, name: "human", quote: "unique", body: text }, "?callerAgentId=large")).text).toMatch(/^Started thread /);
  const id = (await call("review", { doc }, "?callerAgentId=reader")).data.threads[0].id;
  expect((await call("reply", { doc, thread: id, body: "Second" }, "?callerAgentId=large")).isError).toBeUndefined();
  const thread = (await call("thread", { doc, thread: id }, "?callerAgentId=reader")).data;
  expect(thread.messages[0]).toEqual({ author: "you", body: text });
  // A message past the page's budget comes whole on its own page; the next one follows.
  expect(thread.messages).toHaveLength(1);
  const next = (await call("thread", { doc, thread: id, continuation: thread.continuation }, "?callerAgentId=reader")).data;
  expect(next.messages).toEqual([{ author: expect.stringMatching(/^agent-/), body: "Second" }]); expect(next.continuation).toBeUndefined();
});

test("MCP refuses invalid arguments, naming what fixes them, and exposes no turn-sending tool", async () => {
  const { daemon, doc, call } = await fixture();
  for (const [name, args] of [["turn_send", {}], ["thread", { doc }], ["thread", { doc, thread: "x", before: 0 }], ["review", { doc, all: "yes" }], ["add", { doc: [] }]]) {
    expect((await call(name as string, args)).isError).toBe(true);
  }
  expect(await call("edit", { doc, old: "unique", new: "changed" })).toMatchObject({ isError: true, data: { error: { code: "invalid_request", message: "edit was removed. Tether no longer edits files: edit the file with your own tools." } } });
  expect(await call("frobnicate", {})).toMatchObject({ isError: true, data: { error: { code: "invalid_request", message: "Tether has no such tool. Its tools are review, thread, reply, note, acknowledge, add, moved, leave." } } });
  expect((await call("thread", { doc })).data.error.message).toBe("thread needs thread. It takes doc, thread, continuation, agent.");
  expect((await call("review", { doc, all: "yes" })).data.error.message).toBe("all must be true or false.");
  expect((await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { host: "foreign.example" }, body: "{}" })).status).toBe(403);
  const invalid = await fetch(`${daemon.origin}/mcp`, { method: "POST", body: "[" });
  expect(invalid.status).toBe(400);
  expect((await invalid.json() as any).error.code).toBe(-32700);
});

test("MCP reports a thrown non-Error as a failure, saying more only when the outcome is uncertain", async () => {
  const failure = (cause: unknown) => ({ error: agentFailure(cause).error });
  const unknown = { outcome: "outcome_unknown" };
  const cases = [
    [null, { code: "internal_error", message: expect.any(String), details: unknown }],
    [42, { code: "internal_error", message: expect.any(String), details: unknown }],
    [{ message: "Bad input", code: "invalid_request", details: { retry: true } }, { code: "invalid_request", message: "Bad input" }],
    [{ message: "Two of three applied", code: "partial", details: { outcome: "partially_applied", retrySafe: false, completed: ["one"] } }, { code: "partial", message: "Two of three applied", details: { outcome: "partially_applied", completed: ["one"] } }],
  ];
  for (const [cause, error] of cases) {
    const request = new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "throw-test", method: "tools/call", params: { name: "review", arguments: { doc: "/tmp/review.md" } } }) });
    const response = await handleMcp(request, async () => { throw cause; }, "test", failure);
    expect(response.status).toBe(200);
    const value = await response.json() as any;
    expect(value.result.isError).toBe(true);
    expect(JSON.parse(value.result.content[0].text)).toEqual({ error });
  }
});

test("a review pages through many threads by continuation", async () => {
  const { doc, call } = await fixture();
  await writeFile(doc, "# Review\n\n" + "A long body. ".repeat(5000));
  for (let i = 0; i < 40; i++) expect((await call("note", { doc, name: "human", quote: "Review", body: "Question ".repeat(50) })).isError).toBeUndefined();
  let review = (await call("review", { doc, name: "Body reader" }, "?callerAgentId=pager")).data;
  const threads = new Set<string>();
  for (;;) {
    for (const thread of review.threads) threads.add(thread.id);
    if (!review.continuation) break;
    review = (await call("review", { doc, continuation: review.continuation }, "?callerAgentId=pager")).data;
  }
  expect(threads.size).toBe(40);
});

test("a Codex Go role is known by its call's threadId, on every call, without agent", async () => {
  const { daemon, doc, call } = await fixture();
  const grant = await daemon.service.open(doc), role = "codex:review-thread", thread = { threadId: "review-thread" };
  daemon.service.store.identities.claim(role, "Codex reviewer");
  daemon.hostTurns.register({ documentId: grant.documentId, machineId: grant.machineId, path: grant.path, agentId: role, recipientId: role, hostId: "test-host", owner: "local" });
  await call("note", { doc, name: "human", quote: "unique", body: "Review" });
  // Another conversation can't take the name, and isn't told whose it is.
  const other = await call("review", { doc, name: "Codex reviewer" });
  expect(other.data.error).toEqual({ code: "agent_name_taken", message: 'Another agent is named "Codex reviewer". Pass a different name.' });
  const start = await call("review", { doc, name: "Codex reviewer" }, "", thread);
  expect(start.isError).toBeUndefined();
  expect(start.data).not.toHaveProperty("agent");
  const id = start.data.threads[0].id;
  expect((await call("reply", { doc, thread: id, body: "Reviewed" }, "", thread)).text).toBe(`Replied in thread ${id}.`);
  expect((await call("acknowledge", { doc }, "", thread)).text).toBe("ok");
  expect((await call("thread", { doc, thread: id }, "", thread)).data.messages.at(-1).author).toBe("Codex reviewer");
  expect(daemon.service.store.acknowledgement({ documentId: grant.documentId }, role)).toMatchObject({ bodyRevision: expect.any(String) });
});

test("an issued agent's name cannot be reclaimed by a new MCP conversation", async () => {
  const { doc, call } = await fixture();
  const first = (await call("review", { doc, name: "Plain reviewer" })).data;
  expect(first.agent).toStartWith("tether:");
  const taken = await call("review", { doc, name: "Plain reviewer" });
  expect(taken).toMatchObject({ isError: true, data: { error: { code: "agent_name_taken", message: 'Another agent is named "Plain reviewer". Pass a different name.' } } });
  expect(taken.data.error.message).not.toContain(first.agent);
  expect((await call("review", { doc, agent: first.agent })).isError).toBeUndefined();
});

test("a note on a diagram reads whole, with its image", async () => {
  const { daemon, doc, call, config } = await fixture();
  const source = "flowchart LR\n A --> B", body = "Before\n\n```mermaid\n" + source + "\n```\n\nAfter\n";
  await writeFile(doc, body);
  const revision = bodyRevision(body), projection = "Before\n" + source + "\nAfter";
  const png = encodePng({ width: 30, height: 20, data: new Uint8Array(30 * 20 * 4).fill(255) });
  const hash = "sha256:" + createHash("sha256").update(png).digest("hex");
  const targets = ["pele-node:A"], region = { x: .1, y: .1, width: .4, height: .5 };
  const anchor = { ...createAnchor(projection, 7, 7 + source.length, revision), visual: {
    version: 1 as const, kind: "mermaid" as const, source, occurrences: 1, layoutRevision: hash,
    evidence: hash, width: 30, height: 20, region, targets,
  } };
  const grant = await daemon.service.open(doc);
  const created = await daemon.service.appendEvent({ documentId: grant.documentId, type: "note", actor: "human", body: "Check node ".repeat(2000), anchor, expectedBodyRevision: revision, currentVisualRevision: hash, evidenceData: png.toString("base64") });
  const id = (created.annotations.threads[0] as import("../src/core/annotation-ledger").DerivedThread).id;
  const thread = (await call("thread", { doc, thread: id })).data;
  expect(thread).toMatchObject({ id, visual: "mermaid", quote: source, messages: [{ author: "you", body: "Check node ".repeat(2000) }] });
  expect(thread).not.toHaveProperty("orphaned");
  expect(await Bun.file(thread.image).exists()).toBe(true);
  expect(thread.image).toEndWith(".png");
  const viaCli = await runCli(["thread", doc, id], { config, env: {} });
  expect(JSON.parse(viaCli.output!)).toMatchObject({ id, visual: "mermaid", image: thread.image });
});
