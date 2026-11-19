import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { installAgentSkill } from "../src/cli/agent-skills";

const roots: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp("/tmp/tether-default-")); roots.push(root);
  const path = join(root, "review.md"); await writeFile(path, "# Review\n\nA unique passage to discuss.\n");
  const config = resolveConfig({ profile: "default-test", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ config, startupGraceMs: 600000 }); daemons.push(daemon); await daemon.ready;
  const run = (args: string[], body = "A question") => runCli(args, { config, readBody: async () => body });
  const call = async (args: string[], body?: string) => {
    const result = await run(args, body);
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.response.data as any;
  };
  const comment = (id: string, body?: string) => call(["comment", path, "--actor", "hart", "--agent-id", "hart", "--quote", "unique passage", "--body-file", "-", "--operation-id", id], body);
  return { root, path, config, run, call, comment };
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test("ordinary help is focused and invalid arguments cause no body read", async () => {
  const help = await runCli(["--help"]);
  expect(help.response).toMatchObject({ protocol: 1, ok: true, data: { commands: expect.arrayContaining(["pending", "document", "paseo", "cmux", "wave"]) } });
  expect(bytes(help.response)).toBeLessThan(1500);
  const focused = await runCli(["reply", "--help"]);
  expect(focused.response).toMatchObject({ data: { command: "reply", usage: expect.stringContaining("--operation-id") } });
  expect(focused.response).not.toHaveProperty("data.reporting");
  expect((await runCli(["setup", "--help"])).response).toHaveProperty("data.agentSetup");
  expect((await runCli(["document", "--help"])).response).toHaveProperty("data.commands");
  let reads = 0;
  for (const args of [["reply", "--help", "--unexpected"], ["--compact", "--help"], ["pending", "file", "--compact", "--actor", "assistant"]]) {
    expect(await runCli(args, { readBody: async () => { reads++; return ""; } })).toMatchObject({
      exitCode: 2, response: { ok: false, error: { code: "usage", details: { outcome: "not_applied", retrySafe: true } } },
    });
  }
  expect(reads).toBe(0);
});

test("ordinary writes retain safe receipts, replay, conflicts, and file safety", async () => {
  const f = await fixture(), original = await readFile(f.path, "utf8");
  const seeded = await f.comment("seed"); const id = seeded.mutation.appliedEventId;
  const pending = await f.call(["pending", f.path, "--actor", "assistant", "--agent-id", "assistant"]);
  expect(pending).toMatchObject({ reviewState: "never_reviewed", threads: [{ id, status: "open", sequence: 1, messages: [{ id, body: "A question" }] }] });
  expect(pending).not.toHaveProperty("documentId"); expect(pending).not.toHaveProperty("acknowledgedBodyRevision");
  const thread = await f.call(["thread", f.path, id]);
  expect(thread.thread).toMatchObject({ id, status: "open", sequence: 1 });
  expect(thread.messages[0].body).toBe("A question");
  const args = ["reply", f.path, id, "--actor", "assistant", "--agent-id", "assistant", "--body-file", "-", "--operation-id", "reply", "--expected-thread-sequence", "1"];
  const reply = await f.call(args, "An answer");
  expect(Object.keys(reply)).toEqual(["mutation"]);
  expect(reply.mutation).toEqual({ operationId: "reply", appliedEventId: expect.any(String), appliedSequence: 2, replayed: false });
  expect(await f.call(args, "An answer")).toMatchObject({ mutation: { appliedSequence: 2, replayed: true } });
  expect(await f.call(["operation", f.path, "--operation-id", "reply"])).toEqual({ operationId: "reply", outcome: "applied", receipt: reply.mutation });
  expect(await f.call(["operation", f.path, "--operation-id", "missing"])).toEqual({ operationId: "missing", outcome: "outcome_unknown", receipt: null });
  const stale = ["resolve", f.path, id, "--actor", "assistant", "--agent-id", "assistant", "--operation-id", "stale", "--expected-thread-sequence", "1"];
  expect((await f.run(stale)).response).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect((await f.call(["thread", f.path, id])).thread.status).toBe("open");
  await f.call(["resolve", f.path, id, "--actor", "assistant", "--agent-id", "assistant", "--operation-id", "resolve", "--expected-thread-sequence", "2"]);
  expect(await f.call(args, "An answer")).toEqual({ mutation: { ...reply.mutation, replayed: true } });
  expect((await f.call(["thread", f.path, id])).thread).toMatchObject({ id, status: "resolved", sequence: 3 });
  expect(await readFile(f.path, "utf8")).toBe(original);
  const read = await f.call(["document", "read", f.path]);
  const saved = await f.call(["document", "save", f.path, "--expected-body-revision", read.bodyRevision, "--body-file", "-"], "New body\n");
  expect(Object.keys(saved).sort()).toEqual(["bodyRevision", "documentId", "locationVersion", "machineId", "path"]);
  expect((await f.run(["document", "save", f.path, "--expected-body-revision", read.bodyRevision, "--body-file", "-"], "Stale overwrite")).response).toMatchObject({ ok: false, error: { code: "conflict" } });
  expect(await readFile(f.path, "utf8")).toBe("New body\n");
  // The agent's reply acknowledged its own thread, up to the reply; its resolve is its own event.
  expect((await f.call(["pending", f.path, "--actor", "assistant", "--agent-id", "assistant"])).threads).toEqual([]);
});

test("oversized reply and save body files are refused before applying changes", async () => {
  const f = await fixture();
  const original = await readFile(f.path, "utf8");
  const { bodyRevision } = await f.call(["document", "read", f.path]);
  const { mutation: { appliedEventId: threadId } } = await f.comment("oversize-seed");
  const replyFile = join(f.root, "reply.txt");
  const saveFile = join(f.root, "save.txt");
  await writeFile(replyFile, "r".repeat(300_000));
  await writeFile(saveFile, "s".repeat(17 * 1024 * 1024));
  const refused = {
    exitCode: 1,
    response: { ok: false, error: { code: "input_too_large", details: { outcome: "not_applied", retrySafe: true } } },
  };
  // Use the actual file reader, which the fixture's body injection bypasses.
  const run = (args: string[]) => runCli(args, { config: f.config });
  const save = await run(["document", "save", f.path, "--expected-body-revision", bodyRevision, "--body-file", saveFile]);
  const reply = await run(["reply", f.path, threadId, "--actor", "assistant", "--agent-id", "assistant", "--body-file", replyFile, "--operation-id", "oversize-reply", "--expected-thread-sequence", "1"]);
  expect(await readFile(f.path, "utf8")).toBe(original);
  expect((await f.call(["thread", f.path, threadId])).thread.sequence).toBe(1);
  expect([save, reply]).toMatchObject([refused, refused]);
});

test("folio locate follows a symlinked parent to a missing document's conversation", async () => {
  const f = await fixture();
  const real = join(f.root, "real");
  const alias = join(f.root, "alias");
  await mkdir(real);
  await symlink(real, alias, "dir");
  const original = join(real, "doc.md");
  const destination = join(real, "other.md");
  const body = "A unique passage to discuss.\n";
  await writeFile(original, body);
  await f.call(["folio", "add", original]);
  const { documentId } = await f.call(["document", "read", original]);
  const { mutation: { appliedEventId: threadId } } = await f.call(
    ["comment", original, "--actor", "hart", "--agent-id", "hart", "--quote", "unique passage", "--body-file", "-", "--operation-id", "locate-seed"],
  );
  await writeFile(destination, body);
  await rm(original);
  expect(await f.call(["folio", "locate", join(alias, "doc.md"), "--new-path", destination])).toMatchObject({
    id: documentId, path: destination,
  });
  expect((await f.call(["thread", destination, threadId])).messages[0].body).toBe("A question");
});

test("review commands accept the document ID delivered by a Go press", async () => {
  const f = await fixture();
  const documentId = (await f.call(["document", "read", f.path])).documentId;
  const reference = `id:${documentId}`;
  const comment = await f.comment("id-seed");
  const threadId = comment.mutation.appliedEventId;
  const pending = await f.call(["pending", reference, "--actor", "assistant", "--agent-id", "assistant"]);
  expect(pending.threads).toMatchObject([{ id: threadId }]);
  expect((await f.call(["document", "read", reference])).path).toBe(f.path);
  expect((await f.call(["thread", reference, threadId])).thread.id).toBe(threadId);
  await f.call(["reply", reference, threadId, "--actor", "assistant", "--agent-id", "assistant", "--body-file", "-", "--operation-id", "id-reply", "--expected-thread-sequence", "1"], "Handled through ID.");
  await f.call(["acknowledge", reference, "--actor", "assistant", "--agent-id", "assistant", "--cursor", pending.cursor, "--operation-id", "id-ack"]);
  expect((await f.call(["pending", reference, "--actor", "assistant", "--agent-id", "assistant"])).threads).toEqual([]);
});

test("the distributed single-file skill installs without extra resources", async () => {
  const f = await fixture();
  const result = await installAgentSkill(join(f.root, "skills"), f.config);
  expect(await readFile(result.path, "utf8")).toBe(await readFile("integrations/agents/tether-review/SKILL.md", "utf8"));
});

async function reviewCycle(passage: boolean, count: number) {
  const f = await fixture();
  const initial = await f.call(["pending", f.path, "--actor", "assistant", "--agent-id", "assistant"]);
  await f.call(["document", "read", f.path]);
  await f.call(["acknowledge", f.path, "--actor", "assistant", "--agent-id", "assistant", "--cursor", initial.cursor, "--operation-id", "baseline"]);
  for (let i = 0; i < count; i++) await f.comment(`seed-${i}`, `Question ${i}. ` + "Please consider this detail. ".repeat(20));
  let total = 0, calls = 0;
  const measured = async (args: string[], text?: string) => {
    const result = await f.run(args, text);
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    total += bytes(result.response); calls++;
    return result.response.data as any;
  };
  const pending = await measured(["pending", f.path, "--actor", "assistant", "--agent-id", "assistant"]);
  // The review carries each new message, so no thread read precedes a reply.
  for (const thread of pending.threads) {
    // Include surrounding passage context in workflows that need more than the selected text.
    if (passage) await measured(["document", "context", f.path, thread.id]);
    await measured(["reply", f.path, thread.id, "--actor", "assistant", "--agent-id", "assistant", "--operation-id", `answer-${thread.id}`, "--expected-thread-sequence", String(thread.sequence), "--body-file", "-"], "Handled; ready for your review.");
  }
  await measured(["acknowledge", f.path, "--actor", "assistant", "--agent-id", "assistant", "--cursor", pending.cursor, "--operation-id", "reviewed"]);
  expect((await f.call(["pending", f.path, "--actor", "assistant", "--agent-id", "assistant"])).threads).toEqual([]);
  expect(await readFile(f.path, "utf8")).toBe("# Review\n\nA unique passage to discuss.\n");
  return { bytes: total, calls };
}

test("ordinary review cycles stay below recorded verbose baselines including context-call costs", async () => {
  // Baselines from the same fixtures before lean defaults, not a second runtime mode.
  for (const [name, passage, count, baselineBytes, baselineCalls] of [
    ["ordinary-eight", false, 8, 23369, 18], ["passage-eight", true, 8, 23369, 18],
    ["short-one", false, 1, 3762, 4], ["empty", false, 0, 965, 2],
  ] as const) {
    const result = await reviewCycle(passage, count);
    expect(result.bytes).toBeLessThan(baselineBytes * 0.7);
    // The baseline read each thread before replying; the review now carries its messages.
    expect(result.calls).toBe(baselineCalls - count + (passage ? count : 0));
    console.log(JSON.stringify({ scenario: name, baselineBytes, ...result, reductionPercent: Math.round(100 * (1 - result.bytes / baselineBytes)) }));
  }
});

test("a long edited message is cut on its page and read whole from its edit event", async () => {
  const f = await fixture();
  const seeded = await f.comment("long-seed", "Original"); const id = seeded.mutation.appliedEventId;
  const text = '😀 \\"\n'.repeat(3000);
  await f.call(["edit", f.path, id, id, "--actor", "hart", "--agent-id", "hart", "--operation-id", "long-edit", "--expected-thread-sequence", "1", "--body-file", "-"], text);
  const page = await f.call(["thread", f.path, id, "--max-bytes", "2048"]);
  expect(bytes(page)).toBeLessThanOrEqual(2048);
  expect(page.thread).toMatchObject({ id, status: "open", sequence: 2 });
  const message = page.messages[0];
  expect(message).toMatchObject({ id, edited: true, truncated: true }); expect(message.event).toStartWith("a-");
  let joined = message.body, offset: number | null = message.offset, pages = 0;
  while (offset !== null) {
    const { event } = await f.call(["event", f.path, message.event, "--offset", String(offset), "--max-bytes", "2048"]);
    joined += event.body; offset = event.truncated ? event.offset : null;
    expect(++pages).toBeLessThan(200);
  }
  expect(joined).toBe(text);
});

test("an offset event read marks the remainder truncated only when it is cut", async () => {
  const f = await fixture();
  const { mutation: { appliedEventId: threadId } } = await f.comment("offset-seed");
  const body = "a".repeat(10_000) + "z";
  const { mutation: { appliedEventId: eventId } } = await f.call(
    ["reply", f.path, threadId, "--actor", "assistant", "--agent-id", "assistant", "--body-file", "-", "--operation-id", "offset-reply", "--expected-thread-sequence", "1"],
    body,
  );
  const args = ["event", f.path, eventId, "--offset", "4094"];
  const { event: cut } = await f.call([...args, "--max-bytes", "2048"]);
  expect(cut).toMatchObject({ truncated: true, offset: expect.any(Number) });
  const { event: complete } = await f.call(args);
  expect(complete.body).toBe(body.slice(4094));
  expect(complete).not.toHaveProperty("truncated");
  expect(complete).not.toHaveProperty("offset");
});
