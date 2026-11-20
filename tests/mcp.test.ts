import { createHash } from "node:crypto";
import { bodyRevision, createAnchor } from "../src/core/annotation-ledger";
import { encodePng } from "../src/documents/visual-png";
import { runCli } from "../src/cli/main";
import { wholeItem } from "../src/documents/agent-reads";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { handleMcp } from "../src/server/mcp";
const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp("/tmp/tether-mcp-")); roots.push(root);
  const doc = join(root, "review.md"); await writeFile(doc, "# Review\n\nA unique passage. Repeat here. Repeat there.\n");
  const config = resolveConfig({ profile: "mcp-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 });
  daemons.push(daemon); await daemon.ready;
  const rpc = async (method: string, params: any = {}, query = "", headers = {}) => {
    const response = await fetch(`${daemon.origin}/mcp${query}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { response, value: await response.json() as any };
  };
  const call = async (name: string, args: any, query = "", meta?: Record<string, unknown>) => {
    const { value } = await rpc("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, query);
    // One representation: the text block alone.
    expect(value.result.data).toBeUndefined(); expect(value.result.content).toHaveLength(1);
    return { isError: value.result.isError, data: JSON.parse(value.result.content[0].text) };
  };
  return { daemon, doc, rpc, call, config };
}
test("stateless MCP negotiates all client revisions and exposes only eight tools", async () => {
  const { daemon, rpc } = await fixture();
  for (const protocolVersion of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const { response, value } = await rpc("initialize", { protocolVersion });
    expect(value.result.protocolVersion).toBe(protocolVersion); expect(response.headers.has("mcp-session-id")).toBe(false);
  }
  expect((await rpc("server/discover")).value.result.protocolVersion).toBe("2026-07-28");
  const tools = (await rpc("tools/list")).value.result.tools;
  expect(tools).toHaveLength(8);
  expect(tools.filter((tool: any) => tool.annotations.readOnlyHint).map((tool: any) => tool.name)).toEqual(["review_start", "thread", "read"]);
  expect((await rpc("ping")).value.result).toEqual({});
  expect((await fetch(`${daemon.origin}/mcp`)).status).toBe(405);
  expect((await fetch(`${daemon.origin}/mcp`, { method: "DELETE" })).status).toBe(200);
  expect((await fetch(`${daemon.origin}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status).toBe(202);
  expect((await rpc("resources/list")).value.error.code).toBe(-32601);
});
test("review loop returns identities, resolves, acknowledges and rejects foreign Origins", async () => {
  const { doc, rpc, call } = await fixture();
  const { value } = await rpc("tools/call", { name: "comment", arguments: { doc, actor: "hart", quote: "unique passage", text: "Question" } });
  expect(Object.keys(value.result).sort()).toEqual(["content"]);
  expect(value.result.content).toEqual([{ type: "text", text: expect.any(String) }]);
  const comment = JSON.parse(value.result.content[0].text);
  expect(comment.selection.status).toBe("located");
  expect(comment.selection.projectionStart).toBeNumber();
  const id = comment.mutation.appliedEventId;
  const start = (await call("review_start", { doc, actor: "Reviewer" }, "?callerAgentId=")).data;
  expect(start.agent.issued).toBe(true); expect(start.agent.next).toBe(`Tether issued you this agent ID. Pass agent_id ${start.agent.id} on every later Tether tool call.`); expect(start.threads[0].messages[0].body).toBe("Question");
  const reply = await call("reply", { doc, actor: "Paseo reviewer", id, text: "Answer", resolve: true, operation_id: "answer" }, "?callerAgentId=test-agent");
  expect(reply.isError).toBeUndefined(); expect(reply.data.mutation.operationId).toBeString();
  const replay = (await call("reply", { doc, actor: "Paseo reviewer", id, text: "Answer", resolve: true, operation_id: "answer" }, "?callerAgentId=test-agent")).data;
  expect(replay.mutation.replayed).toBe(true); expect(replay.status.mutation.replayed).toBe(true);
  const thread = (await call("thread", { doc, id })).data;
  expect(thread.thread.status).toBe("resolved"); expect(thread.messages[1].actor).toBe("paseo:test-agent");
  const ack = await call("acknowledge", { doc, actor: "Reviewer", agent_id: start.agent.id, cursor: start.cursor });
  expect(ack.isError).toBeUndefined();
  const foreign = await rpc("tools/call", { name: "reply", arguments: { doc, actor: "Bad", id, text: "No" } }, "", { origin: "https://foreign.example" });
  expect(foreign.response.status).toBe(403); expect(foreign.value.error.code).toBe("origin_mismatch"); expect(foreign.response.headers.has("access-control-allow-origin")).toBe(false);
  expect((await call("thread", { doc, id })).data.messages).toHaveLength(2);
});
test("repeated quotes use context", async () => {
  const { doc, rpc, call } = await fixture();
  const { value } = await rpc("tools/call", { name: "comment", arguments: { doc, actor: "hart", quote: "Repeat", text: "Which?" } });
  expect(Object.keys(value.result).sort()).toEqual(["content", "isError"]);
  expect(value.result.isError).toBe(true);
  expect(value.result.content).toEqual([{ type: "text", text: expect.any(String) }]);
  const ambiguous = JSON.parse(value.result.content[0].text);
  expect(ambiguous.error.code).toBe("quote_ambiguous");
  expect(ambiguous.error.details.candidates[0].prefix).toBeString();
  expect((await call("comment", { doc, actor: "hart", quote: "Repeat", suffix: " there.", text: "Here" })).isError).toBeUndefined();
});
test("oversized messages are whole objects with event offsets, and pages can be followed", async () => {
  const { doc, call } = await fixture();
  const text = "🐚".repeat(12000);
  const first = (await call("comment", { doc, actor: "hart", quote: "unique", text }, "?callerAgentId=large")).data;
  const id = first.mutation.appliedEventId;
  expect((await call("reply", { doc, actor: "hart", id, text: "Second" }, "?callerAgentId=large")).isError).toBeUndefined();
  const thread = (await call("thread", { doc, id })).data;
  expect(thread.messages[0].fragment).toBeUndefined(); expect(thread.messages[0].truncated).toBe(true);
  let body = thread.messages[0].body, offset = thread.messages[0].offset;
  while (typeof offset === "number") {
    const event = (await call("read", { doc, mode: "event", event: id, offset })).data.event;
    body += event.body; offset = event.offset;
  }
  expect(body).toBe(text);
  expect(thread.messages[1].body).toBe("Second"); expect(thread.continuation).toBeUndefined();
});

test("MCP rejects invalid arguments and exposes no turn-sending operation", async () => {
  const { daemon, doc, call } = await fixture();
  for (const [name, args] of [["turn_send", {}], ["thread", { doc }], ["read", { doc, mode: "unknown" }], ["thread", { doc, id: "x", before: 0 }], ["read", { doc, mode: "body", arbitrary: true }]]) {
    expect((await call(name as string, args)).isError).toBe(true);
  }
  expect(await call("edit", { doc, old: "unique", new: "changed" })).toMatchObject({ isError: true, data: { error: { code: "invalid_request", message: "Unknown tool." } } });
  expect((await call("read", { doc, mode: "body" })).data.body).toContain("unique");
  expect((await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { host: "foreign.example" }, body: "{}" })).status).toBe(403);
  const invalid = await fetch(`${daemon.origin}/mcp`, { method: "POST", body: "[" });
  expect(invalid.status).toBe(400);
  expect((await invalid.json() as any).error.code).toBe(-32700);
});

test("MCP read names the required argument for each mode", async () => {
  const { doc, call } = await fixture();
  for (const [mode, argument] of [["context", "thread"], ["diff", "from"], ["event", "event"]]) {
    const result = await call("read", { doc, mode });
    expect(result.isError).toBe(true);
    expect(result.data.error).toEqual({ code: "invalid_request", message: `read with mode "${mode}" requires ${argument}.`, details: { outcome: "not_applied", retrySafe: true } });
  }
});

test("MCP returns JSON-RPC errors for non-Error throws", async () => {
  const read = { outcome: "not_applied", retrySafe: true };
  const cases = [
    [null, { code: "internal_error", message: "null", details: read }],
    [undefined, { code: "internal_error", message: "undefined", details: read }],
    ["Failed --actor", { code: "internal_error", message: "Failed actor", details: read }],
    [42, { code: "internal_error", message: "42", details: read }],
    [{ message: 17 }, { code: "internal_error", message: "17", details: read }],
    [{ message: "Pass --agent-id", code: "invalid_request", details: { retry: true } }, { code: "invalid_request", message: "Pass agent_id", details: { retry: true, ...read } }],
  ];
  for (const [cause, error] of cases) {
    const request = new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: "throw-test", method: "tools/call", params: { name: "read", arguments: { doc: "/tmp/review.md", mode: "body" } } }) });
    const response = await handleMcp(request, async () => { throw cause; }, "test");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: "throw-test", result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error }) }] } });
  }
});

test("an MCP change that failed without an answer is safe to retry only with its operation ID", async () => {
  const failed = async (args: Record<string, unknown>) => {
    const request = new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "reply", arguments: { doc: "/tmp/review.md", actor: "a", id: "t", text: "b", ...args } } }) });
    return JSON.parse((await (await handleMcp(request, async () => { throw new Error("lost"); }, "test")).json() as any).result.content[0].text).error.details;
  };
  expect(await failed({ operation_id: "op-1" })).toEqual({ outcome: "outcome_unknown", retrySafe: true });
  expect(await failed({})).toEqual({ outcome: "outcome_unknown", retrySafe: false });
});

test("body pages exclude the review index and retain useful body capacity", async () => {
  const { doc, call } = await fixture();
  const body = "# Review\n\n" + "A long body. ".repeat(5000);
  await writeFile(doc, body);
  for (let i = 0; i < 40; i++) {
    const result = await call("comment", { doc, actor: "Reviewer", quote: "Review", text: "Question ".repeat(50) }, "?callerAgentId=body-test");
    expect(result.isError).toBeUndefined();
  }
  let review = (await call("review_start", { doc, actor: "Body reader" })).data;
  const threads = new Set<string>();
  for (;;) {
    for (const thread of review.threads) threads.add(thread.id);
    expect(review).not.toHaveProperty("next");
    if (!review.continuation) break;
    review = (await call("review_start", { doc, actor: "Body reader", agent_id: review.agent?.id ?? undefined, continuation: review.continuation })).data;
  }
  expect(threads.size).toBe(40);
  let result = (await call("read", { doc, mode: "body" })).data;
  expect(result.review).toBeUndefined();
  expect(result.body.length).toBeGreaterThan(10000);
  let recovered = result.body;
  while (typeof result.offset === "number") {
    expect(result).not.toHaveProperty("next");
    result = (await call("read", { doc, mode: "body", offset: result.offset })).data;
    expect(result.review).toBeUndefined();
    recovered += result.body;
  }
  expect(recovered).toBe(body);
});

test("items without resumable bodies terminate and long reply IDs can resolve", async () => {
  expect(wholeItem({ selectedText: "x".repeat(10000) }, 2048)).toMatchObject({ truncated: true, offset: null });
  const { doc, call } = await fixture();
  const comment = (await call("comment", { doc, actor: "Reviewer", quote: "unique", text: "Question" }, "?callerAgentId=long-id")).data;
  const reply = await call("reply", { doc, actor: "Reviewer", id: comment.mutation.appliedEventId, text: "Answer", resolve: true, operation_id: "r".repeat(8192) }, "?callerAgentId=long-id");
  expect(reply.isError).toBeUndefined();
  expect(reply.data.status.mutation.operationId.length).toBeLessThan(256);
});

test("a Codex Go role is known by its call's threadId, on every call, without agent_id", async () => {
  const { daemon, doc, call } = await fixture();
  const grant = await daemon.service.open(doc), role = "codex:review-thread", thread = { threadId: "review-thread" };
  daemon.service.store.identities.claim(role, "Codex reviewer");
  daemon.hostTurns.register({ documentId: grant.documentId, machineId: grant.machineId, path: grant.path, agentId: role, recipientId: role, hostId: "test-host", owner: "local" });
  const comment = await call("comment", { doc, actor: "Human", agent_id: "human-note", quote: "unique", text: "Review" });
  const id = comment.data.mutation.appliedEventId;
  // Another conversation can't take the name, and isn't told whose it is.
  const other = await call("review_start", { doc, actor: "Codex reviewer" });
  expect(other.data.error).toEqual({ code: "agent_name_taken", message: 'Another agent is named "Codex reviewer". Choose a different name and pass it as actor.', details: expect.anything() });
  expect(other.data.error.message).not.toContain(role);
  const signature = { doc, actor: "Codex reviewer" };
  const start = await call("review_start", signature, "", thread);
  expect(start.isError).toBeUndefined();
  expect(start.data.agent).toBeUndefined();
  expect((await call("reply", { ...signature, id, text: "Reviewed" }, "", thread)).isError).toBeUndefined();
  expect((await call("acknowledge", { ...signature, cursor: start.data.cursor }, "", thread)).isError).toBeUndefined();
  expect((await call("thread", { doc, id })).data.messages.at(-1).actor).toBe(role);
  expect(daemon.service.store.acknowledgement({ documentId: grant.documentId }, role)).toMatchObject({ bodyRevision: expect.any(String) });
});

test("an issued actor name cannot be reclaimed by a new MCP conversation", async () => {
  const { doc, call } = await fixture();
  const first = (await call("review_start", { doc, actor: "Plain reviewer" })).data;
  expect(first.agent.issued).toBe(true);
  const taken = await call("review_start", { doc, actor: "Plain reviewer" });
  expect(taken).toMatchObject({ isError: true, data: { error: { code: "agent_name_taken", message: 'Another agent is named "Plain reviewer". Choose a different name and pass it as actor.' } } });
  expect(taken.data.error.message).not.toContain(first.agent.id);
  expect((await call("review_start", { doc, actor: "Plain reviewer", agent_id: first.agent.id })).isError).toBeUndefined();
});


test("diagram targets survive MCP and CLI reads with whole-message paging", async () => {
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
  const created = await daemon.service.appendEvent({ documentId: grant.documentId, type: "comment", actor: "human", body: "Check node ".repeat(2000), anchor, expectedBodyRevision: revision, currentVisualRevision: hash, evidenceData: png.toString("base64") });
  const id = (created.annotations.threads[0] as import("../src/core/annotation-ledger").DerivedThread).id;
  const thread = (await call("thread", { doc, id })).data;
  expect(thread.thread).toMatchObject({ anchorKind: "mermaid", retrieval: "visual", selection: { status: "located" } });
  expect(thread.messages[0].fragment).toBeUndefined();
  expect(thread.messages[0].truncated).toBe(true);
  let text = thread.messages[0].body, offset = thread.messages[0].offset;
  while (typeof offset === "number") {
    const event = (await call("read", { doc, mode: "event", event: id, offset })).data.event;
    text += event.body; offset = event.offset;
  }
  expect(text).toBe("Check node ".repeat(2000));
  expect((await call("read", { doc, mode: "context", thread: id })).data).toMatchObject({ retrieval: "visual", targets, region });
  expect((await runCli(["document", "context", doc, id], { config })).response).toMatchObject({ ok: true, data: { retrieval: "visual", targets, region } });
  expect((await runCli(["thread", doc, id], { config })).response).toMatchObject({ ok: true, data: { thread: { anchorKind: "mermaid", retrieval: "visual" } } });
});

test("folio_add returns only the added paths without host synchronization details", async () => {
  const { doc, call } = await fixture();
  const { data, isError } = await call("folio_add", { paths: [doc] });
  expect(isError).toBeUndefined();
  for (const key of ["entries", "hostSynchronized", "hostSyncStatus", "hostSequence"]) {
    expect(data).not.toHaveProperty(key);
  }
  expect(data.added).toEqual([{ path: doc }]);
});
