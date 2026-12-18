import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";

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
  const run = (args: string[], body = "A question") => runCli(args, { config, env: { CODEX_THREAD_ID: "assistant" }, readBody: async () => body });
  const call = async (args: string[], body?: string) => {
    const result = await run(args, body);
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.response.data as any;
  };
  /** A human note; returns its thread ID. */
  const note = async (body = "A question") => (await call(["note", path, "--name", "human", "--quote", "unique passage", "--body", body, "--json"])).thread as string;
  return { root, path, config, run, call, note };
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test("ordinary help is focused and invalid arguments cause no body read", async () => {
  const help = await runCli(["--help"]);
  expect(help.response).toMatchObject({ protocol: 1, ok: true, data: { commands: expect.arrayContaining(["review", "thread", "reply", "note", "acknowledge", "add", "moved", "leave", "join", "wait", "paseo", "cmux", "wave"]) } });
  expect(JSON.stringify(help.response)).not.toContain('"pending"');
  expect(bytes(help.response)).toBeLessThan(1500);
  const focused = await runCli(["reply", "--help"]);
  expect(focused.response).toMatchObject({ data: { command: "reply", usage: "tether reply <doc> <thread> [--body <text> | --body-file <f>] [--resolve | --reopen]", description: expect.stringContaining("resolve") } });
  expect((await runCli(["setup", "--help"])).response).toHaveProperty("data.agentSetup");
  expect((await runCli(["folio", "--help"])).response).toHaveProperty("data.commands");
  let reads = 0;
  for (const args of [["reply", "--help", "--unexpected"], ["--compact", "--help"], ["review", "file", "--compact"]]) {
    const result = await runCli(args, { readBody: async () => { reads++; return ""; } });
    expect(result).toMatchObject({ exitCode: 2, response: { ok: false, error: { code: "usage" } } });
    // An agent verb's refusal carries no error facts; an unknown command's does, as every other command's.
    if (args[0] === "--compact") expect(result.response).toMatchObject({ error: { details: { outcome: "not_applied", retrySafe: true } } });
    else expect(JSON.stringify(result.response)).not.toMatch(/outcome|retrySafe/);
  }
  expect(reads).toBe(0);
});

test("ordinary changes print what they did, and never touch the file", async () => {
  const f = await fixture(), original = await readFile(f.path, "utf8");
  const id = await f.note();
  const review = JSON.parse((await f.run(["review", f.path, "--name", "Assistant"])).output!);
  expect(review).toEqual({ threads: [{ id, quote: "unique passage", messages: [{ author: "you", body: "A question" }] }] });
  expect(JSON.parse((await f.run(["thread", f.path, id])).output!)).toEqual({ id, quote: "unique passage", messages: [{ author: "you", body: "A question" }] });
  expect((await f.run(["reply", f.path, id, "--body", "An answer"])).output).toBe(`Replied in thread ${id}.`);
  expect((await f.run(["reply", f.path, id, "--body", "An answer"])).output).toBe("Your earlier identical reply landed; this one wasn't applied.");
  expect((await f.run(["reply", f.path, id, "--resolve"])).output).toBe(`Resolved thread ${id}.`);
  expect(JSON.parse((await f.run(["thread", f.path, id])).output!)).toMatchObject({ id, status: "resolved", messages: [{ body: "A question" }, { author: "Assistant", body: "An answer" }] });
  expect(await readFile(f.path, "utf8")).toBe(original);
  // The agent's reply acknowledged its own thread; its resolve is its own event.
  expect((await f.call(["review", f.path])).threads).toEqual([]);
});

test("an oversized reply body file is refused before anything applies", async () => {
  const f = await fixture();
  const threadId = await f.note();
  const replyFile = join(f.root, "reply.txt");
  await writeFile(replyFile, "r".repeat(300_000));
  // Use the actual file reader, which the fixture's body injection bypasses.
  const reply = await runCli(["reply", f.path, threadId, "--body-file", replyFile], { config: f.config });
  expect(reply).toMatchObject({ exitCode: 1, response: { ok: false, error: { code: "input_too_large" } } });
  expect((await f.call(["thread", f.path, threadId])).messages).toHaveLength(1);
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
  await f.call(["add", original]);
  const { thread: threadId } = await f.call(["note", original, "--name", "human", "--quote", "unique passage", "--body", "A question"]);
  await writeFile(destination, body);
  await rm(original);
  expect(await f.call(["folio", "locate", join(alias, "doc.md"), "--new-path", destination])).toMatchObject({ path: destination });
  expect((await f.call(["thread", destination, threadId])).messages[0].body).toBe("A question");
});

test("agent commands accept the document ID delivered by a Go press", async () => {
  const f = await fixture();
  const threadId = await f.note();
  const reference = `id:${(await f.call(["folio", "list"])).files[0].id}`;
  expect((await f.call(["review", reference])).threads).toMatchObject([{ id: threadId }]);
  expect((await f.call(["thread", reference, threadId])).id).toBe(threadId);
  await f.call(["reply", reference, threadId, "--body", "Handled through ID."]);
  await f.call(["acknowledge", reference]);
  expect((await f.call(["review", reference])).threads).toEqual([]);
});

async function reviewCycle(count: number) {
  const f = await fixture();
  await f.call(["review", f.path]);
  await f.call(["acknowledge", f.path]);
  for (let i = 0; i < count; i++) await f.note(`Question ${i}. ` + "Please consider this detail. ".repeat(20));
  let total = 0, calls = 0;
  const measured = async (args: string[]) => {
    const result = await f.run(args);
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    total += Buffer.byteLength(result.output ?? ""); calls++;
    return result.output?.startsWith("{") ? JSON.parse(result.output) : result.output;
  };
  const review = await measured(["review", f.path]);
  // The review carries each new message, so no thread read precedes a reply.
  for (const thread of review.threads) await measured(["reply", f.path, thread.id, "--body", "Handled; ready for your review."]);
  await measured(["acknowledge", f.path]);
  expect((await f.call(["review", f.path])).threads).toEqual([]);
  expect(await readFile(f.path, "utf8")).toBe("# Review\n\nA unique passage to discuss.\n");
  return { bytes: total, calls };
}

test("ordinary review cycles stay below recorded verbose baselines", async () => {
  // Baselines from the same fixtures before lean defaults, not a second runtime mode.
  for (const [name, count, baselineBytes] of [["ordinary-eight", 8, 23369], ["short-one", 1, 3762], ["empty", 0, 965]] as const) {
    const result = await reviewCycle(count);
    expect(result.bytes).toBeLessThan(baselineBytes * 0.7);
    // A review, one reply per thread, and an acknowledgement.
    expect(result.calls).toBe(count + 2);
    console.log(JSON.stringify({ scenario: name, baselineBytes, ...result, reductionPercent: Math.round(100 * (1 - result.bytes / baselineBytes)) }));
  }
});

test("a long message is cut in a review and whole in thread", async () => {
  const f = await fixture();
  const text = '😀 \\"\n'.repeat(3000);
  const id = await f.note(text);
  const review = await f.call(["review", f.path]);
  expect(review.threads[0].messages[0]).toMatchObject({ author: "you", truncated: true });
  expect((await f.call(["thread", f.path, id])).messages[0]).toEqual({ author: "you", body: text });
});
