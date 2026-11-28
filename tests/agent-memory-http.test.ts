import { openReader } from "./reader-launch";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { readControlToken, resolveConfig } from "../src/server/config";
import { runCli } from "../src/cli/main";
import { carriedReview } from "../src/server/host-turns";
import { checkToolArguments } from "../src/shared/operations";

/**
 * Tether does the comparing and remembering: a Go carries what others changed, the end of its
 * turn acknowledges what it carried, and a reply acknowledges only what the agent was shown.
 */
async function fixture(text: string) {
  const directory = await mkdtemp("/tmp/tether-memory-http-"), path = join(directory, "doc.md");
  await writeFile(path, text);
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  let daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  /** Stop the service, run `meanwhile`, and start it again on the same store. */
  const restart = async (meanwhile: () => Promise<void>) => {
    await daemon.stop(); await meanwhile();
    daemon = createDaemon({ config, startupGraceMs: 600_000 }); await daemon.ready;
  };
  const run = (args: string[], session: string, body?: string) =>
    runCli(args, { config, env: { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: "host" }, ...(body === undefined ? {} : { readBody: async () => body }) });
  const cli = async (args: string[], session: string, body?: string) => {
    const result = await run(args, session, body);
    if (result.exitCode !== 0) throw new Error(JSON.stringify(result.response));
    return (result.response as any).data;
  };
  const control = async (input: object) => {
    const token = await readControlToken(config);
    const response = await fetch(`${daemon.origin}/control/turn/adapter`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(input) });
    const value = await response.json() as any;
    expect(response.ok).toBe(true);
    return value.data ?? value;
  };
  const { cookie, base } = await openReader(daemon, (await daemon.service.open(path)).documentId);
  const api = async (route: string, body?: unknown, method = body ? "POST" : "GET") => {
    const response = await fetch(new URL(route, base), { method, headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(response.ok).toBe(true);
    return await response.json() as any;
  };
  const lease = await control({ action: "lease", hostId: "host", instance: "adapter" });
  let presses = 0;
  /** Press Go for an agent; returns the review the Go carries and a way to report its delivery. */
  const go = async (agentId: string) => {
    const { signalId } = await api("api/turn", { agentId, operationId: `press-${++presses}` });
    const receipt = (action: string) => control({ action, hostId: "host", token: lease.token, signalId });
    return { signalId, review: carriedReview(daemon.hostTurns.signal(signalId)!.text) as any, receipt };
  };
  const comment = async (quote: string, text: string) =>
    (await cli(["comment", path, "--name", "human", "--quote", quote, "--body", text], "human")).thread as string;
  const reply = (session: string, name: string, thread: string, text: string) =>
    cli(["reply", path, thread, "--name", name, "--body-file", "-"], session, text);
  const pending = (session: string, name: string) => cli(["review", path, "--name", name], session);
  /** An agent session adds the document, which gives it a Go button; its role is its session. */
  const register = async (session: string, name: string) => { await cli(["add", path, "--name", name], session); return `paseo:${session}`; };
  const close = async () => { await daemon.stop(); await rm(directory, { recursive: true, force: true }); };
  return { get daemon() { return daemon; }, path, cli, run, control, lease, api, go, comment, reply, pending, register, restart, close };
}
const changed = (changes: string | undefined) => (changes ?? "").split("\n").filter(line => /^[-+]/.test(line));
const ids = (review: { threads: Array<{ id: string }> }) => review.threads.map(thread => thread.id);

test("a Go carries the user's edit and not the agent's own; its turn's end acknowledges what it carried", async () => {
  const f = await fixture("# Plan\n\nFirst line.\n\nSecond line.\n");
  try {
    const identity = { id: await f.register("alice", "Alice") };
    const first = await f.comment("First line", "Please expand.");
    // A registered document counts as reviewed by its agent: the first Go has no changes.
    const press = await f.go(identity.id);
    expect(press.review).not.toHaveProperty("changes");
    expect(ids(press.review)).toEqual([first]);
    expect(JSON.stringify(press.review)).not.toMatch(/bodyRevision|reviewState|sequence|cursor|sha256/);
    await press.receipt("claim");
    await press.receipt("accepted");
    const later = await f.comment("Second line", "Arrived after the Go.");
    // The agent's own write during its turn.
    await writeFile(f.path, (await readFile(f.path, "utf8")) + "\nThe agent's paragraph.\n");
    await press.receipt("completed");
    // The turn's end acknowledged the Go: only the comment that arrived after it is new, and the
    // agent's own write is no change.
    const review = await f.pending("alice", "Alice");
    expect(ids(review)).toEqual([later]);
    expect(review).not.toHaveProperty("changes");
    // The user edits one line in the reader.
    const current = await readFile(f.path, "utf8");
    const saved = await f.api("api/file", { content: current.replace("Second line.", "Second line, edited."), baseline: current, expectedBodyRevision: (await f.api("api/bootstrap")).document.bodyRevision, expectedLocationVersion: 1 }, "PUT");
    expect(saved.bodyRevision).toBeString();
    const next = await f.go(identity.id);
    expect(changed(next.review.changes)).toEqual(["-Second line.", "+Second line, edited."]);
    expect((await f.pending("alice", "Alice")).changes).toBe(next.review.changes);
  } finally { await f.close(); }
});

test("a failed Go acknowledges nothing; acknowledge takes the last review shown", async () => {
  const f = await fixture("# Plan\n\nA line.\n");
  try {
    const identity = { id: await f.register("alice", "Alice") };
    const first = await f.comment("A line", "One.");
    const press = await f.go(identity.id);
    await press.receipt("claim");
    await press.receipt("accepted");
    // The host reports the turn ended in an error.
    await f.control({ action: "availability", hostId: "host", token: f.lease.token, agentId: "paseo:alice", running: false, error: "The model request failed." });
    expect(f.daemon.hostTurns.signal(press.signalId)?.state).toBe("failed");
    expect(ids(await f.pending("alice", "Alice"))).toEqual([first]);
    // A comment after the last review stays new when the agent acknowledges.
    const after = await f.comment("A line", "Two.");
    await f.cli(["acknowledge", f.path], "alice");
    expect(ids(await f.pending("alice", "Alice"))).toEqual([after]);
    // The old spellings are refused like any unknown argument.
    expect((await f.run(["acknowledge", f.path, "--cursor", "r-old"], "alice")).response).toMatchObject({ ok: false, error: { code: "usage" } });
    expect((await f.run(["reply", f.path, after, "--body", "x", "--expected-thread-sequence", "2"], "alice")).response).toMatchObject({ ok: false, error: { code: "usage" } });
    expect(() => checkToolArguments("acknowledge", { doc: f.path, cursor: "r-old" })).toThrow("acknowledge takes only doc, agent.");
    expect(() => checkToolArguments("reply", { doc: f.path, thread: after, body: "x", expected_sequence: 2 })).toThrow("reply takes only doc, thread, body, resolve, reopen, name, agent.");
  } finally { await f.close(); }
});

test("a message that lands between the Go and the reply stays new and comes back with the reply", async () => {
  const f = await fixture("# Plan\n\nA line.\n");
  try {
    const identity = { id: await f.register("alice", "Alice") };
    const thread = await f.comment("A line", "Question.");
    const press = await f.go(identity.id);
    await press.receipt("claim");
    // Sent, not yet seen to arrive: the agent's reply is what proves it did.
    await press.receipt("sent");
    await f.reply("human", "human", thread, "One more thing.");
    const answer = await f.reply("alice", "Alice", thread, "Answered.");
    expect(answer.messages).toEqual([{ author: "you", body: "One more thing." }]);
    expect(f.daemon.hostTurns.signal(press.signalId)?.state).toBe("accepted");
    const review = await f.pending("alice", "Alice");
    // Only the late message is new; the question before it comes as context.
    expect(ids(review)).toEqual([thread]);
    expect(review.threads[0].messages.map((message: { body: string }) => message.body)).toContain("One more thing.");
    expect(review.threads[0]).not.toHaveProperty("earlier");
    // Returned once, it counts as shown: the next reply acknowledges it and returns nothing.
    const second = await f.reply("alice", "Alice", thread, "And that too.");
    expect(second).not.toHaveProperty("messages");
    expect((await f.pending("alice", "Alice")).threads).toEqual([]);
  } finally { await f.close(); }
});

test("a change found on disk while two turns run counts as neither agent's", async () => {
  const f = await fixture("# Plan\n\nA line.\n");
  try {
    const alice = await f.register("alice", "Alice");
    const bob = await f.register("bob", "Bob");
    const presses = [await f.go(alice), await f.go(bob)];
    for (const press of presses) { await press.receipt("claim"); await press.receipt("accepted"); }
    await writeFile(f.path, "# Plan\n\nA line.\n\nWritten while both ran.\n");
    for (const press of presses) await press.receipt("completed");
    for (const [session, actor] of [["alice", "Alice"], ["bob", "Bob"]] as const) {
      expect(changed((await f.pending(session, actor)).changes).sort()).toEqual(["+", "+Written while both ran."]);
    }
  } finally { await f.close(); }
});

test("stored versions survive a restart: the next review still has its base", async () => {
  const f = await fixture("# Plan\n\nA line.\n");
  try {
    await f.register("alice", "Alice");
    await f.restart(() => writeFile(f.path, "# Plan\n\nA line, changed while Tether was down.\n"));
    expect(changed((await f.pending("alice", "Alice")).changes)).toEqual(["-A line.", "+A line, changed while Tether was down."]);
  } finally { await f.close(); }
});

test("a Go pressed before the human's next saves keeps its version while queued and while delivered, until its turn ends", async () => {
  const f = await fixture("# Plan\n\nOne.\n");
  try {
    const agent = await f.register("alice", "Alice");
    let revision = (await f.api("api/bootstrap")).document.bodyRevision as string;
    const save = async (body: string, baseline: string) => {
      revision = (await f.api("api/file", { content: body, baseline, expectedBodyRevision: revision, expectedLocationVersion: 1 }, "PUT")).bodyRevision;
    };
    await save("# Plan\n\nOne.\n\nH1.\n", "# Plan\n\nOne.\n");
    const press = await f.go(agent);
    // He keeps typing before the Go reaches the agent; each save is his last read.
    await save("# Plan\n\nOne.\n\nH1.\n\nH2.\n", "# Plan\n\nOne.\n\nH1.\n");
    await save("# Plan\n\nOne.\n\nH1.\n\nH2.\n\nH3.\n", "# Plan\n\nOne.\n\nH1.\n\nH2.\n");
    await press.receipt("claim");
    // And once more while it's being delivered.
    expect(f.daemon.hostTurns.signal(press.signalId)!.state).toBe("dispatching");
    await save("# Plan\n\nOne.\n\nH1.\n\nH2.\n\nH3.\n\nH4.\n", "# Plan\n\nOne.\n\nH1.\n\nH2.\n\nH3.\n");
    await press.receipt("accepted");
    await press.receipt("completed");
    const next = await f.go(agent);
    expect(changed(next.review.changes)).toEqual(["+H2.", "+", "+H3.", "+", "+H4.", "+"]);
  } finally { await f.close(); }
});
