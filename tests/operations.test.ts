import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { readControlToken, resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { operationArguments, operationCommand, operations } from "../src/shared/operations";

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("the table defines the eight agent operations and only names arguments it defines", () => {
  expect(operations.map(operation => operation.name)).toEqual(["review_start", "thread", "reply", "set_status", "comment", "read", "acknowledge", "folio_add"]);
  expect(operations.filter(operation => operation.readOnly).map(operation => operation.name)).toEqual(["review_start", "thread", "read"]);
  for (const name of ["review_start", "reply", "set_status", "comment", "acknowledge"]) expect(operations.find(operation => operation.name === name)!.arguments).toEqual(expect.arrayContaining(["actor", "agent_id"]));
  for (const operation of operations) {
    expect(operation.description.length).toBeLessThan(100);
    for (const name of operation.arguments) expect(operationArguments[name]?.schema).toBeDefined();
    for (const name of operation.required) expect(operation.arguments).toContain(name);
    for (const command of operation.commands) {
      for (const name of [...command.arguments, ...Object.keys(command.select ?? {})]) expect(operationArguments[name]).toBeDefined();
      for (const name of command.required) expect(command.arguments).toContain(name);
    }
  }
});

test("each table command returns the same result through CLI, HTTP and MCP", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-operations-")); roots.push(root);
  const path = join(root, "review.md");
  await writeFile(path, "# Review\n\nA unique passage to discuss.\n\n## Later\n\nMore text.\n");
  const config = resolveConfig({ profile: "operations-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const token = await readControlToken(config);
  const http = async (route: string, body: Record<string, unknown>) => {
    const response = await fetch(`${daemon.origin}${route}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json() as any;
    if (!response.ok) throw new Error(JSON.stringify(payload));
    return payload;
  };
  const cli = async (args: string[], text = "") => {
    const result = await runCli(args, { config, env: {}, readBody: async () => text });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.response.data as any;
  };
  const mcp = async (commandName: string, body: Record<string, unknown>) => {
    const operation = operations.find(operation => operation.commands.some(command => command.name === commandName))!;
    const command = operationCommand(commandName)!;
    const args: Record<string, unknown> = { ...command.select };
    for (const key of operation.arguments) {
      const field = operationArguments[key]!.field;
      if (key === "doc") args.doc = body.documentId ? `id:${body.documentId}` : body.path;
      else if (field && body[field] !== undefined) args[key] = body[field];
    }
    const response = await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: operation.name, arguments: args } }) });
    const rpc = await response.json() as any;
    if (rpc.result.isError) throw new Error(JSON.stringify(rpc.result));
    return JSON.parse(rpc.result.content[0].text);
  };
  const covered = new Set<string>();
  // Reads compare directly. Mutations go through HTTP first; the CLI's identical request must then replay that receipt.
  // The table's present() is the CLI's rendering where it differs from the route's. Cursors and continuations are issued per call.
  const read = async (command: string, args: string[], route: string, body: Record<string, unknown>) => {
    covered.add(command);
    const direct = await http(route, body);
    const present = operationCommand(command)!.present;
    const expected = present ? present(structuredClone(direct), {}) : { ...direct };
    for (const key of ["cursor", "continuation"]) if (typeof expected[key] === "string") expected[key] = expect.any(String);
    expect(await cli(args)).toEqual(expected);
    if (command !== "quote-candidates") {
      const actual = await mcp(command, body);
      const { review, ...bodyResult } = direct;
      expect(present ? present(actual, {}) : actual).toEqual(present ? expected : { ...(command === "document.read" ? bodyResult : direct), ...(direct.cursor ? { cursor: expect.any(String) } : {}) });
    }
    return direct;
  };
  const mutate = async (command: string, args: string[], route: string, body: Record<string, unknown>, text = "") => {
    covered.add(command);
    const direct = await http(route, body);
    expect(direct.mutation.replayed).toBe(false);
    expect(await cli(args, text)).toEqual({ ...direct, mutation: { ...direct.mutation, replayed: true } });
    // acknowledge has no public operation_id argument; a repeated acknowledgement has a fresh receipt.
    const actual = await mcp(command, body);
    expect(actual).toEqual(command === "acknowledge"
      ? { ...direct, mutation: { ...direct.mutation, operationId: expect.any(String), replayed: false } }
      : { ...direct, mutation: { ...direct.mutation, replayed: true } });
    return direct;
  };
  const agent = ["--actor", "assistant", "--agent-id", "assistant"], signature = { actor: "assistant", agentId: "assistant" };

  // The first addition reports more than a repeat, so compare two repeats.
  await http("/control/folio/add", { paths: [path] });
  await read("recents.add", ["recents", "add", path], "/control/folio/add", { paths: [path] });
  const { documentId } = await http("/control/document/read", { path });

  const comment = await mutate("comment", ["comment", path, "--actor", "hart", "--agent-id", "hart", "--quote", "unique passage", "--body-file", "-", "--operation-id", "c1"],
    "/control/review/comment", { path, actor: "hart", agentId: "hart", quote: "unique passage", body: "A question", operationId: "c1" }, "A question");
  const thread = comment.mutation.appliedEventId as string;
  await mutate("reply", ["reply", `id:${documentId}`, thread, ...agent, "--body-file", "-", "--operation-id", "r1", "--expected-thread-sequence", "1"],
    "/control/review/reply", { documentId, threadId: thread, ...signature, body: "An answer", operationId: "r1", expectedThreadSequence: 1 }, "An answer");
  await mutate("resolve", ["resolve", path, thread, ...agent, "--operation-id", "s1"], "/control/review/resolve", { path, threadId: thread, ...signature, operationId: "s1" });
  await mutate("reopen", ["reopen", path, thread, ...agent, "--operation-id", "s2"], "/control/review/reopen", { path, threadId: thread, ...signature, operationId: "s2" });

  // The agent's reply acknowledged the thread; the human's next message makes it new again.
  await http("/control/review/reply", { path, threadId: thread, actor: "hart", agentId: "hart", body: "One more", operationId: "h2" });
  const pending = await read("pending", ["pending", path, ...agent, "--limit", "10", "--max-bytes", "8192"], "/control/review/pending", { path, ...signature, limit: 10, maxBytes: 8192 });
  expect(pending.threads).toEqual([expect.objectContaining({ id: thread, status: "open" })]);
  await read("thread", ["thread", path, thread], "/control/review/thread", { path, threadId: thread });
  await read("event", ["event", path, thread], "/control/review/event", { path, eventId: thread });
  await read("quote-candidates", ["quote-candidates", path, "--quote", "passage"], "/control/review/quote-candidates", { path, quote: "passage" });
  const document = await read("document.read", ["document", "read", path], "/control/document/read", { path });
  await read("document.outline", ["document", "outline", path, "--offset", "1"], "/control/document/outline", { path, offset: 1 });
  await read("document.context", ["document", "context", path, thread], "/control/document/context", { path, threadId: thread });
  await read("document.diff", ["document", "diff", path, "--from-revision", document.bodyRevision], "/control/document/diff", { path, fromRevision: document.bodyRevision });
  await mutate("acknowledge", ["acknowledge", path, ...agent, "--cursor", pending.cursor, "--operation-id", "a1"], "/control/review/acknowledge", { path, ...signature, cursor: pending.cursor, operationId: "a1" });

  expect([...covered].sort()).toEqual(operations.flatMap(operation => operation.commands.map(command => command.name)).sort());
});

test("an HTTP route rejects a body missing a field its command requires", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-operations-")); roots.push(root);
  const path = join(root, "review.md"); await writeFile(path, "# Review\n");
  const config = resolveConfig({ profile: "operations-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const token = await readControlToken(config);
  const response = await fetch(`${daemon.origin}/control/review/reply`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ path, threadId: "t", actor: "assistant", operationId: "x" }) });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "invalid_request", message: "reply requires body." } });
});

test("removed document edit command and route reject requests without changing the file", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-no-edit-")); roots.push(root);
  const path = join(root, "review.md"), source = "# Review\r\n";
  await writeFile(path, source);
  const config = resolveConfig({ profile: "no-edit-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const cli = await runCli(["document", "edit", path, "--old", "Review", "--new", "Changed"], { config, env: {} });
  expect(cli.response.ok).toBe(false);
  expect(cli.exitCode).not.toBe(0);
  const response = await fetch(`${daemon.origin}/control/document/edit`, { method: "POST", body: JSON.stringify({ path, old: "Review", new: "Changed" }) });
  expect(response.ok).toBe(false);
  expect(await response.json()).toMatchObject({ error: { message: "Control endpoint not found." } });
  expect(await readFile(path, "utf8")).toBe(source);
});
