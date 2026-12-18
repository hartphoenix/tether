import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { readControlToken, resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { verbs, words } from "../src/shared/operations";
import { macAccountCheck } from "./mac-account";

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("the table defines the ten verbs, each taking only words it defines", () => {
  expect(verbs.map(verb => verb.name)).toEqual(["review", "thread", "reply", "note", "acknowledge", "add", "moved", "leave", "join", "wait"]);
  expect(verbs.filter(verb => verb.readOnly).map(verb => verb.name)).toEqual(["review", "thread", "wait"]);
  for (const verb of verbs) {
    expect(verb.arguments.at(-1)).toBe("agent");
    for (const name of verb.arguments) expect(words[name]?.schema).toBeDefined();
    for (const name of verb.required) expect(verb.arguments).toContain(name);
    expect(verb.usage).toStartWith(`tether ${verb.name} `);
  }
});

test("a verb returns the same through its route, the CLI and the agent tools", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-operations-")); roots.push(root);
  const path = join(root, "review.md");
  await writeFile(path, "# Review\n\nA unique passage to discuss.\n\n## Later\n\nMore text.\n");
  const config = resolveConfig({ profile: "operations-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const token = await readControlToken(config);
  const http = async (verb: string, body: Record<string, unknown>) => {
    const response = await fetch(`${daemon.origin}/control/${verb}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json() as any;
    if (!response.ok) throw new Error(JSON.stringify(payload));
    return payload;
  };
  const cli = async (args: string[]) => {
    const result = await runCli(args, { config, env: { CODEX_THREAD_ID: "reader" } });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.output!;
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { threadId: "reader" } } }) });
    const rpc = await response.json() as any;
    if (rpc.result.isError) throw new Error(JSON.stringify(rpc.result));
    return rpc.result.content[0].text as string;
  };
  const { thread } = await http("note", { doc: path, quote: "unique passage", body: "A question", name: "human" });
  // Reads: the route's data is what the CLI prints and what the tool returns.
  const review = await http("review", { doc: path, all: true, agent: "codex:reader", name: "Reader" });
  expect(JSON.parse(await cli(["review", path, "--all"]))).toEqual(review);
  expect(JSON.parse(await mcp("review", { doc: path, all: true }))).toEqual(review);
  const read = await http("thread", { doc: path, thread, agent: "codex:reader" });
  expect(JSON.parse(await cli(["thread", path, thread]))).toEqual(read);
  expect(JSON.parse(await mcp("thread", { doc: path, thread }))).toEqual(read);
  // A change: the route gives details with its news; the CLI and the tool print the news.
  expect(await http("reply", { doc: path, thread, body: "One", agent: "codex:reader" })).toEqual({ news: `Replied in thread ${thread}.`, thread });
  expect(await cli(["reply", path, thread, "--body", "Two"])).toBe(`Replied in thread ${thread}.`);
  expect(await mcp("reply", { doc: path, thread, body: "Three" })).toBe(`Replied in thread ${thread}.`);
});

test("a route refuses a body without a word its verb needs, naming what the verb takes", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-operations-")); roots.push(root);
  const path = join(root, "review.md"); await writeFile(path, "# Review\n");
  const config = resolveConfig({ profile: "operations-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const token = await readControlToken(config);
  const post = (body: object) => fetch(`${daemon.origin}/control/reply`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const missing = await post({ doc: path, body: "Hi" });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: { code: "invalid_request", message: "reply needs thread. It takes doc, thread, body, resolve, reopen, name, agent." } });
  const old = await post({ path, threadId: "t", actor: "assistant", operationId: "x" });
  expect(((await old.json()) as any).error.message).toBe("reply takes only doc, thread, body, resolve, reopen, name, agent.");
  // A missing thread keeps the route's status and says, in agent terms, what lists the threads.
  const unknown = await post({ doc: path, thread: "nope", body: "Hi", agent: "codex:reader" });
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toMatchObject({ error: { code: "thread_not_found", message: "This document has no such thread. `review` with `all` lists its threads." } });
});

test("removed document edit command and route reject requests without changing the file", async () => {
  const root = await realpath(await mkdtemp("/tmp/tether-no-edit-")); roots.push(root);
  const path = join(root, "review.md"), source = "# Review\r\n";
  await writeFile(path, source);
  const config = resolveConfig({ profile: "no-edit-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const cli = await runCli(["document", "edit", path, "--old", "Review", "--new", "Changed"], { config, env: {} });
  expect(cli.response.ok).toBe(false);
  expect(cli.exitCode).not.toBe(0);
  const response = await fetch(`${daemon.origin}/control/document/edit`, { method: "POST", body: JSON.stringify({ path, old: "Review", new: "Changed" }) });
  expect(response.ok).toBe(false);
  expect(await response.json()).toMatchObject({ error: { message: "Control endpoint not found." } });
  expect(await readFile(path, "utf8")).toBe(source);
});
