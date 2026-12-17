import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { mcpTools } from "../src/server/mcp";
import { verbs } from "../src/shared/operations";
import { macAccountCheck } from "./mac-account";

/**
 * The agent surface: ten verbs, one vocabulary, results that carry only news, refusals that name
 * their fix, no operation IDs, and no file written for an agent.
 */
const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(text = "# Plan\n\nA unique passage. Repeat here. Repeat there.\n") {
  const root = await realpath(await mkdtemp("/tmp/tether-surface-")); roots.push(root);
  const path = join(root, "plan.md");
  await writeFile(path, text);
  const config = resolveConfig({ profile: "surface-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  /** The CLI as a Codex session outside Paseo, or a human's terminal when `session` is null. */
  const run = (args: string[], session: string | null = "codex-1", body?: string) =>
    runCli(args, { config, env: session ? { CODEX_THREAD_ID: session } : {}, ...(body === undefined ? {} : { readBody: async () => body }) });
  const cli = async (args: string[], session: string | null = "codex-1", body?: string) => {
    const result = await run(args, session, body);
    if (result.exitCode !== 0) throw new Error(JSON.stringify(result.response));
    return result;
  };
  /** An agent tool call, as a Codex session (its thread ID in `_meta`) or, with `session` null, an unknown caller. */
  const tool = async (name: string, args: unknown, session: string | null = "codex-2") => {
    const response = await fetch(`${daemon.origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(session ? { _meta: { threadId: session } } : {}) } }) });
    const { result } = await response.json() as any;
    expect(result.content).toHaveLength(1);
    return { isError: result.isError === true, text: result.content[0].text as string };
  };
  const data = (text: string) => JSON.parse(text);
  const store = () => daemon.service.store;
  return { root, path, config, daemon, run, cli, tool, data, store };
}

/** A human note, returning its thread ID. */
async function humanNote(f: Awaited<ReturnType<typeof fixture>>, quote: string, body: string): Promise<string> {
  const result = await f.run(["note", f.path, "--quote", quote, "--body", body, "--name", "human", "--json"], null);
  expect(result.exitCode).toBe(0);
  return (result.response as any).data.thread;
}

test("the ten verbs are the CLI's agent commands, and eight of them are the tools", () => {
  expect(verbs.map(verb => verb.name)).toEqual(["review", "thread", "reply", "note", "acknowledge", "add", "moved", "leave", "join", "wait"]);
  expect(mcpTools.map(tool => tool.name)).toEqual(["review", "thread", "reply", "note", "acknowledge", "add", "moved", "leave"]);
  for (const tool of mcpTools) {
    expect(tool.inputSchema.properties).toHaveProperty("agent");
    for (const name of Object.keys(tool.inputSchema.properties as object)) expect(name).toMatch(/^[a-z]+$/);
  }
});

test("every removed command, tool and argument is refused with what fixes it", async () => {
  const f = await fixture();
  const removedCommands = [
    ["pending", f.path], ["threads", f.path], ["event", f.path, "e"], ["resolve", f.path, "t"], ["reopen", f.path, "t"],
    ["edit", f.path, "t", "m"], ["delete", f.path, "t", "m"], ["quote-candidates", f.path], ["operation", f.path], ["visual", f.path, "t"],
    ["recents", "add", f.path], ["folio", "add", f.path], ["folio", "restore", f.path],
    ["document", "save", f.path], ["document", "create", f.path], ["document", "read", f.path], ["document", "outline", f.path],
    ["document", "context", f.path, "t"], ["document", "diff", f.path], ["document", "move", f.path, f.path],
    ["turn", "register", f.path], ["turn", "unregister", f.path], ["turn", "assign", "handoff:x"], ["turn", "takeover", "handoff:x"],
    ["turn", "resume", "handoff:x"], ["turn", "wait", f.path],
    ["comment", f.path, "--quote", "q", "--body", "b"],
  ];
  for (const args of removedCommands) {
    const result = await f.run(args);
    expect(result.exitCode).toBe(2);
    expect((result.response as any).error.code).toBe("usage");
    expect((result.response as any).error.message).toMatch(/^tether [a-z -]+ was removed\. /);
  }
  const removedFlags: Array<[string[], string]> = [
    [["review", f.path, "--actor", "A"], "--actor"], [["review", f.path, "--agent-id", "x"], "--agent-id"], [["review", f.path, "--consumer", "c"], "--consumer"],
    [["review", f.path, "--limit", "1"], "--limit"], [["review", f.path, "--max-bytes", "4096"], "--max-bytes"], [["thread", f.path, "t", "--before-sequence", "1"], "--before-sequence"],
    [["reply", f.path, "t", "--body", "x", "--operation-id", "o"], "--operation-id"], [["review", f.path, "--restore"], "--restore"],
    [["acknowledge", f.path, "--cursor", "c"], "--cursor"], [["note", f.path, "--quote", "q", "--body", "b", "--candidate-id", "c"], "--candidate-id"],
  ];
  for (const [args, flag] of removedFlags) {
    const result = await f.run(args);
    expect(result.exitCode).toBe(2);
    expect((result.response as any).error.message).toMatch(/^[a-z]+ takes only doc, /);
    expect((result.response as any).error.message).not.toContain(flag);
  }
  for (const name of ["review_start", "set_status", "read", "folio_add", "comment"]) {
    const result = await f.tool(name, { doc: f.path });
    expect(result.isError).toBe(true);
    expect(f.data(result.text).error.message).toStartWith(`${name} was removed. `);
  }
  for (const name of ["join", "wait"]) {
    expect(f.data((await f.tool(name, { doc: f.path })).text).error.message).toContain("Its tools are review, thread, reply, note, acknowledge, add, moved, leave.");
  }
  for (const [name, args] of [["review", { doc: f.path, actor: "A" }], ["review", { doc: f.path, agent_id: "x" }], ["reply", { doc: f.path, id: "t", text: "x" }],
    ["reply", { doc: f.path, thread: "t", body: "x", operation_id: "o" }], ["reply", { doc: f.path, thread: "t", body: "x", expected_sequence: 1 }],
    ["acknowledge", { doc: f.path, cursor: "c" }], ["thread", { doc: f.path, thread: "t", before: 1 }]] as const) {
    const result = await f.tool(name, args);
    expect(result.isError).toBe(true);
    expect(f.data(result.text).error.message).toStartWith(`${name} takes only doc, `);
  }
});

test("no refusal carries outcome, retry advice, diagnostics or an HTTP status", async () => {
  const f = await fixture();
  const refusals = [
    f.data((await f.tool("reply", { doc: f.path, thread: "a-missing", body: "Hi" })).text),
    f.data((await f.tool("note", { doc: f.path, quote: "Repeat", body: "Which?" })).text),
    f.data((await f.tool("note", { doc: f.path, quote: "absent passage", body: "Hm" })).text),
    f.data((await f.tool("thread", { doc: f.path, thread: "a-missing" })).text),
    f.data((await f.run(["reply", f.path, "a-missing", "--body", "Hi"])).output!),
    { error: ((await f.run(["reply", f.path, "a-missing", "--body", "Hi", "--json"])).response as any).error },
    f.data((await f.run(["review", f.path, "--actor", "A"])).output!),
  ];
  for (const refusal of refusals) {
    expect(refusal.error.code).toBeString();
    expect(JSON.stringify(refusal)).not.toMatch(/outcome|retrySafe|diagnostic|httpStatus/);
  }
  // The ambiguous quote's refusal keeps the candidates it names.
  expect(refusals[1].error.details.candidates.length).toBe(2);
});

test("a CLI change prints what it did, --json prints its details, and a read prints its data without an envelope", async () => {
  const f = await fixture();
  const thread = await humanNote(f, "unique passage", "Question?");
  await f.cli(["review", f.path, "--name", "Builder"]);
  const reply = await f.cli(["reply", f.path, thread, "--body", "Answer."]);
  expect(reply.output).toBe(`Replied in thread ${thread}.`);
  const detailed = await f.cli(["reply", f.path, thread, "--body", "More.", "--json"]);
  expect(detailed.output).toBeUndefined();
  expect(detailed.response).toMatchObject({ protocol: 1, ok: true, command: "reply", data: { thread } });
  const read = await f.cli(["thread", f.path, thread]);
  const shown = f.data(read.output!);
  expect(shown).not.toHaveProperty("protocol");
  expect(shown).toMatchObject({ id: thread, quote: "unique passage", messages: [{ author: "you", body: "Question?" }, { author: "Builder", body: "Answer." }, { author: "Builder", body: "More." }] });
  expect(JSON.stringify(shown)).not.toMatch(/sequence|revision|projection|actor|sha256/);
  expect(f.data((await f.cli(["thread", f.path, thread, "--json"])).output ?? "null")).toBeNull();
});

test("reply with resolve is one call and one result", async () => {
  const f = await fixture();
  const thread = await humanNote(f, "unique passage", "Done?");
  await f.tool("review", { doc: f.path, name: "Closer" });
  const result = await f.tool("reply", { doc: f.path, thread, body: "Yes, done.", resolve: true });
  expect(result).toEqual({ isError: false, text: `Replied in thread ${thread} and resolved it.` });
  const read = f.data((await f.tool("thread", { doc: f.path, thread })).text);
  expect(read.status).toBe("resolved");
  expect(read.messages.at(-1)).toEqual({ author: "Closer", body: "Yes, done." });
  // reopen without a body, then resolve without one.
  expect((await f.tool("reply", { doc: f.path, thread, reopen: true })).text).toBe(`Reopened thread ${thread}.`);
  expect(f.data((await f.tool("thread", { doc: f.path, thread })).text)).not.toHaveProperty("status");
  expect(f.data((await f.tool("reply", { doc: f.path, thread })).text).error.message).toBe("reply needs body, resolve or reopen.");
});

test("a repeated reply and note apply once and say so; after ten minutes a repeat applies", async () => {
  const f = await fixture();
  const thread = await humanNote(f, "unique passage", "Question?");
  await f.tool("review", { doc: f.path, name: "Repeater" });
  expect((await f.tool("reply", { doc: f.path, thread, body: "Same words." })).text).toBe(`Replied in thread ${thread}.`);
  expect((await f.tool("reply", { doc: f.path, thread, body: "Same words." })).text).toBe("Your earlier identical reply landed; this one wasn't applied.");
  expect((await f.cli(["reply", f.path, thread, "--body", "Same words."], "codex-2")).output).toBe("Your earlier identical reply landed; this one wasn't applied.");
  const replies = () => (f.store().db.query("SELECT COUNT(*) AS n FROM annotation_events WHERE type='reply' AND body='Same words.'").get() as { n: number }).n;
  expect(replies()).toBe(1);
  // Another agent's identical reply is its own.
  expect((await f.tool("reply", { doc: f.path, thread, body: "Same words." }, "codex-3")).text).not.toContain("wasn't applied");
  expect(replies()).toBe(2);

  const noted = (await f.tool("note", { doc: f.path, quote: "Repeat", suffix: " there.", body: "Why twice?" })).text;
  const first = noted.match(/^Started thread (\S+)\.$/)![1];
  expect((await f.tool("note", { doc: f.path, quote: "Repeat", suffix: " there.", body: "Why twice?" })).text).toBe(`Your earlier identical note landed as thread ${first}; this one wasn't applied.`);
  // The same text on another passage is a new note.
  expect((await f.tool("note", { doc: f.path, quote: "Repeat", suffix: " here.", body: "Why twice?" })).text).toMatch(/^Started thread /);
  const notes = () => (f.store().db.query("SELECT COUNT(*) AS n FROM annotation_events WHERE type='note' AND body='Why twice?'").get() as { n: number }).n;
  expect(notes()).toBe(2);

  const earlier = new Date(Date.now() - 11 * 60 * 1000).toISOString();
  f.store().db.query("UPDATE annotation_events SET created_at=? WHERE body IN ('Same words.', 'Why twice?')").run(earlier);
  // The other agent's reply comes back as unseen news; this one applies.
  expect((await f.tool("reply", { doc: f.path, thread, body: "Same words." })).text).not.toContain("wasn't applied");
  expect((await f.tool("note", { doc: f.path, quote: "Repeat", suffix: " there.", body: "Why twice?" })).text).toMatch(/^Started thread /);
  expect(replies()).toBe(3);
  expect(notes()).toBe(3);
});

test("a message first read through thread and then replied to is acknowledged; one it didn't return stays new", async () => {
  const f = await fixture();
  const thread = await humanNote(f, "unique passage", "First.");
  const other = await humanNote(f, "Repeat here", "Elsewhere.");
  await f.tool("review", { doc: f.path, name: "Reader" });
  await f.tool("acknowledge", { doc: f.path });
  await f.cli(["reply", f.path, thread, "--body", "Second, from you.", "--name", "human"], null);
  await f.cli(["reply", f.path, other, "--body", "Also elsewhere.", "--name", "human"], null);
  // Read whole through thread, then replied to: acknowledged up to what thread returned.
  const read = f.data((await f.tool("thread", { doc: f.path, thread })).text);
  expect(read.messages.map((message: { body: string }) => message.body)).toEqual(["First.", "Second, from you."]);
  await f.cli(["reply", f.path, thread, "--body", "Third, after the read.", "--name", "human"], null);
  const reply = await f.tool("reply", { doc: f.path, thread, body: "Answering what I read." });
  // The message thread didn't return comes back with the reply, and stays new.
  expect(f.data(reply.text)).toEqual({ news: `Replied in thread ${thread}. The thread had messages you hadn't seen; they're in \`messages\`.`, messages: [{ author: "you", body: "Third, after the read." }] });
  const review = f.data((await f.tool("review", { doc: f.path })).text);
  expect(review.threads.map((item: { id: string }) => item.id).sort()).toEqual([thread, other].sort());
  const again = review.threads.find((item: { id: string }) => item.id === thread);
  expect(again.messages.map((message: { body: string }) => message.body)).toEqual(["Second, from you.", "Third, after the read.", "Answering what I read."]);
  // acknowledge covers a thread read whole: a new message read there, then acknowledged, isn't new.
  await f.cli(["reply", f.path, other, "--body", "Later still.", "--name", "human"], null);
  await f.tool("thread", { doc: f.path, thread: other });
  await f.tool("acknowledge", { doc: f.path });
  const after = f.data((await f.tool("review", { doc: f.path })).text);
  expect(after.threads.map((item: { id: string }) => item.id)).not.toContain(other);
});

test("moved follows a file with the same text, refuses a different one, and never touches the disk", async () => {
  const f = await fixture();
  const thread = await humanNote(f, "unique passage", "Keep me.");
  await f.tool("review", { doc: f.path, name: "Mover" });
  const before = f.store().documentForPath(f.path)!;
  const to = join(f.root, "renamed.md");
  await rename(f.path, to);
  expect((await f.tool("moved", { doc: f.path, to })).text).toBe("ok");
  expect(await readFile(to, "utf8")).toContain("A unique passage.");
  expect(await Bun.file(f.path).exists()).toBe(false);
  const record = f.store().documentForPath(to)!;
  // A recorded move keeps the record and its locator generation (requirement change 15).
  expect(record.id).toBe(before.id);
  expect(record.location_version).toBe(before.location_version);
  expect(f.data((await f.tool("thread", { doc: to, thread })).text).messages[0].body).toBe("Keep me.");
  // A different text is refused, and nothing moves or changes.
  const different = join(f.root, "different.md");
  await writeFile(different, "# Something else\n");
  const refused = await f.run(["moved", to, different]);
  expect(refused.exitCode).toBe(1);
  expect(f.data(refused.output!).error.message).toContain("doesn't hold the text Tether last read");
  expect(f.data(refused.output!).error.message).toContain(`add ${different}`);
  expect(f.store().documentForPath(to)?.id).toBe(record.id);
  expect(f.store().documentById(record.id)!.location_version).toBe(record.location_version);
  expect(await readFile(different, "utf8")).toBe("# Something else\n");
  expect(await readFile(to, "utf8")).toContain("A unique passage.");
});

test("an agent with an issued ID hears once that Tether keeps nothing inside the file, and that its Go button comes with a wait", async () => {
  const f = await fixture();
  const agent = f.data((await f.tool("review", { doc: f.path }, null)).text).agent as string;
  expect(agent).toBeString();
  const first = await f.tool("add", { doc: f.path, agent }, null);
  expect(first.text).toBe(`Tether keeps nothing inside the file; edit it with your own tools. Go reaches you through \`tether wait ${f.path} --agent ${agent}\`: keep it running in the background. When it returns a turn, take it, then run it again with --after and the returned cursor.`);
  const other = join(f.root, "other.md");
  await writeFile(other, "# Other\n");
  const second = await f.tool("add", { doc: other, agent }, null);
  expect(second.text).not.toContain("keeps nothing inside the file");
  expect(second.text).toContain(`tether wait ${other} --agent ${agent}`);
  // add registers nothing; the wait it names does, as the agent itself.
  const document = f.store().documentForPath(f.path)!;
  expect(f.daemon.hostTurns.agents(document.id)).toEqual([]);
  expect((await f.run(["wait", f.path, "--agent", agent, "--timeout", "0"])).exitCode).toBe(0);
  expect(f.daemon.hostTurns.agents(document.id).map(item => item.agentId)).toEqual([agent]);
});

test("add through the agent tools registers the caller's Go, says once to edit the file directly, and restores an archived document", async () => {
  const f = await fixture();
  const added = await f.tool("add", { doc: [f.path], name: "Planner" });
  expect(added.isError).toBe(false);
  expect(added.text).toContain("Tether keeps nothing inside the file; edit it with your own tools.");
  expect(added.text).toContain(`tether wait ${f.path}`);
  const document = f.store().documentForPath(f.path)!;
  const agents = f.daemon.hostTurns.agents(document.id);
  expect(agents).toHaveLength(1);
  expect(f.store().identities.find(agents[0]!.agentId)!.name).toBe("Planner");
  // A second add of the same document says nothing new.
  expect((await f.tool("add", { doc: f.path })).text).toBe("ok");
  // An archived document is restored by adding it.
  await f.cli(["folio", "archive", f.path, "--confirm"], null);
  expect(f.store().documentById(document.id)!.active).toBe(0);
  expect((await f.run(["add", f.path])).exitCode).toBe(0);
  expect(f.store().documentById(document.id)!.active).toBe(1);
});
