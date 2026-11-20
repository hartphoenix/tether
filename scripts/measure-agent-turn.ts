import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// Bytes an agent receives over one whole review turn, through the MCP tools and through the CLI.
// Run it with a checkout root to measure that code: `bun scripts/measure-agent-turn.ts <root>`.
// The fixture follows the agent-cost report's case: resolved threads with history, one new human
// reply, a body edited in two distant places, and one agent reply. The turn starts with a Go press;
// the Go message counts as received, in both encodings, since a host delivers it. MCP bytes are the
// JSON-RPC `result` as delivered; CLI bytes are the printed envelope. A second case presses Go on a
// document with one comment and counts the calls the agent makes before its reply.
const root = resolve(process.argv[2] ?? ".");
const { runCli } = await import(join(root, "src/cli/main.ts"));
const { createDaemon } = await import(join(root, "src/server/server.ts"));
const { resolveConfig } = await import(join(root, "src/server/config.ts"));

const paragraphs = Array.from({ length: 30 }, (_, index) =>
  `Paragraph ${index} discusses topic ${index}: the design keeps each part small, and the reader sees what changed without reading everything again. Passage ${index} is quoted here.`);
const original = `# Fixture\n\n${paragraphs.join("\n\n")}\n`;
const edited = original.replace("Paragraph 2 discusses", "Paragraph 2 now discusses").replace("Paragraph 28 discusses", "Paragraph 28 now discusses");
const agentId = "paseo:measure", actor = "Measure reviewer";
const human = ["--actor", "human", "--agent-id", "human"], agent = ["--actor", actor, "--agent-id", agentId];

type Turn = { calls: string[]; bytes: number; textBytes: number; results: unknown[] };

/** Register the agent on a test host and press Go as the human; return the message the agent receives. */
async function pressGo(daemon: any, path: string, operationId: string): Promise<{ text: string; review?: any }> {
  const { documentId, machineId } = await daemon.service.open(path);
  const lease = daemon.hostTurns.lease("local", "measure-host", "measure");
  if (!daemon.hostTurns.subscriptions().some((s: any) => s.documentId === documentId)) {
    daemon.hostTurns.register({ documentId, machineId, path, agentId, recipientId: agentId, hostId: "measure-host", owner: "local", behavior: "steer" });
  }
  await daemon.turnOperation("send", { documentId, agentId, operationId }, true);
  const signal = daemon.hostTurns.snapshot("local", "measure-host").signals.find((s: any) => s.operationId === operationId);
  // The host sends it; the agent's first call on the document proves it arrived.
  daemon.hostTurns.update("local", "measure-host", lease.token, signal.signalId, "claim");
  daemon.hostTurns.update("local", "measure-host", lease.token, signal.signalId, "sent");
  const carried = /<tether-review>([\s\S]*)<\/tether-review>/.exec(signal.text)?.[1];
  return { text: signal.text, ...(carried ? { review: JSON.parse(carried) } : {}) };
}

async function run(encoding: "mcp" | "cli") {
  const dir = await mkdtemp("/tmp/tether-turn-measure-");
  const config = resolveConfig({ profile: "turn-measure", configDir: join(dir, "config"), runtimeDir: join(dir, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 });
  await daemon.ready;
  const path = join(dir, "doc.md"), input = join(dir, "input.txt");
  const cli = async (args: string[], body?: string) => {
    if (body !== undefined) await writeFile(input, body);
    const result = await runCli(body === undefined ? args : [...args, "--body-file", input], { config, env: {} });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.response;
  };
  try {
    await writeFile(path, original);
    // Before the turn: four threads, each a comment, the agent's answer and a follow-up; then acknowledged.
    const threads: string[] = [];
    for (const index of [5, 10, 15, 20]) {
      const comment = await cli(["comment", path, ...human, "--quote", `Passage ${index} is quoted here.`, "--operation-id", `c${index}`], `Question about paragraph ${index}: ${"why this way? ".repeat(12)}`);
      const id = comment.data.mutation.appliedEventId;
      threads.push(id);
      await cli(["reply", path, id, ...agent, "--operation-id", `a${index}`], `Answer for paragraph ${index}. ${"Here is the reasoning in some detail. ".repeat(10)}`);
      await cli(["reply", path, id, ...human, "--operation-id", `f${index}`], `Thanks; one more note on ${index}. ${"Consider this too. ".repeat(6)}`);
    }
    const seen = await cli(["pending", path, ...agent]);
    // Code before the agent-surface build acknowledges a cursor; later code, the last review shown.
    await cli(["acknowledge", path, ...agent, ...(seen.data.cursor ? ["--cursor", seen.data.cursor] : []), "--operation-id", "baseline"]);
    // The human's work since: three threads resolved, a new reply in the fourth, two distant edits.
    for (const [index, id] of threads.slice(0, 3).entries()) await cli(["resolve", path, id, ...human, "--operation-id", `r${index}`]);
    const open = threads[3]!;
    await cli(["reply", path, open, ...human, "--operation-id", "new"], "Please also say how this affects paragraph 28.");
    const read = await cli(["document", "read", path]);
    await cli(["document", "save", path, "--expected-body-revision", read.data.bodyRevision], edited);

    const turn: Turn = { calls: [], bytes: 0, textBytes: 0, results: [] };
    const count = (name: string, delivered: unknown, data: unknown) => {
      turn.calls.push(name); turn.results.push(data);
      turn.bytes += Buffer.byteLength(JSON.stringify(delivered) + "\n");
      turn.textBytes += Buffer.byteLength(JSON.stringify(data));
    };
    // The Go message, as the agent's session receives it: text, not a call.
    const go = await pressGo(daemon, path, `go-${encoding}`);
    turn.calls.push("(Go message)"); turn.results.push(go.text);
    turn.bytes += Buffer.byteLength(go.text); turn.textBytes += Buffer.byteLength(go.text);
    if (encoding === "mcp") {
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await fetch(`${daemon.origin}/mcp?callerAgentId=measure`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
        const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
        const data = JSON.parse(result.content[0]!.text);
        if (result.isError) throw new Error(JSON.stringify(data));
        count(name, result, data);
        return data;
      };
      const review = go.review ?? await call("review_start", { doc: path, actor });
      // Today's instructions: make each `next` call before acknowledging.
      const queue = [...(review.next ?? [])];
      while (queue.length) { const next = queue.shift(); queue.push(...((await call(next.tool, next.arguments)).next ?? [])); }
      // Later code carries the changed lines in the review as `changes`, with no revision to diff from.
      const from = review.acknowledgedBodyRevision ?? review.pending?.acknowledgedBodyRevision;
      if (from) await call("read", { doc: path, mode: "diff", from });
      await call("reply", { doc: path, actor, id: open, text: "Answered: paragraph 28 now matches.", operation_id: "turn-reply" });
      await call("acknowledge", { doc: path, actor, ...(review.cursor ? { cursor: review.cursor } : {}) });
    } else {
      const call = async (args: string[], body?: string) => { const response = await cli(args, body); count(args[0] === "document" ? `document ${args[1]}` : args[0]!, response, response.data); return response.data; };
      const review = go.review ?? await call(["pending", path, ...agent]);
      // Today's index carries no message text: read each thread with a new message once.
      if (review.events) for (const id of new Set<string>(review.events.filter((event: any) => ["comment", "reply", "edit"].includes(event.type)).map((event: any) => event.threadId))) await call(["thread", path, id]);
      if (review.acknowledgedBodyRevision) await call(["document", "diff", path, "--from-revision", review.acknowledgedBodyRevision]);
      await call(["reply", path, open, ...agent, "--operation-id", "turn-reply"], "Answered: paragraph 28 now matches.");
      await call(["acknowledge", path, ...agent, ...(review.cursor ? ["--cursor", review.cursor] : []), "--operation-id", "turn-ack"]);
    }
    if ((await cli(["pending", path, ...agent])).data[seen.data.events ? "events" : "threads"].length) throw new Error("The turn left work unacknowledged.");
    return { encoding, calls: turn.calls, bytes: turn.bytes, dataBytes: turn.textBytes, checks: checks(turn.results, threads.slice(0, 3)) };
  } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
}

/** A Go on a document with one comment: the calls the agent makes before it can reply, and whether the reply leaves the thread new. */
async function oneComment() {
  const dir = await mkdtemp("/tmp/tether-turn-measure-");
  const config = resolveConfig({ profile: "turn-measure", configDir: join(dir, "config"), runtimeDir: join(dir, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 });
  await daemon.ready;
  const path = join(dir, "doc.md"), input = join(dir, "input.txt");
  const cli = async (args: string[], body?: string) => {
    if (body !== undefined) await writeFile(input, body);
    const result = await runCli(body === undefined ? args : [...args, "--body-file", input], { config, env: {} });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result.response;
  };
  try {
    await writeFile(path, original);
    const thread = (await cli(["comment", path, ...human, "--quote", "Passage 7 is quoted here.", "--operation-id", "only"], "Is paragraph 7 still right?")).data.mutation.appliedEventId;
    const go = await pressGo(daemon, path, "go-one");
    const before: string[] = [];
    if (!go.review?.threads?.some((t: any) => t.id === thread && t.messages?.some((m: any) => m.body === "Is paragraph 7 still right?"))) { await cli(["pending", path, ...agent]); before.push("pending"); }
    await cli(["reply", path, thread, ...agent, "--operation-id", "only-reply"], "Yes; it still holds.");
    const after = await cli(["pending", path, ...agent]);
    return { goBytes: Buffer.byteLength(go.text), callsBeforeReply: before, threadNewAfterReply: after.data.threads?.some((t: any) => t.id === thread) ?? null };
  } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
}

/** Requirement change 2's exclusions, checked on every result of the turn. */
function checks(results: unknown[], resolved: string[]) {
  const text = results.map(result => JSON.stringify(result));
  const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;
  return {
    resolvedThreadMessages: text.some(result => [5, 10, 15].some(index => result.includes(`Question about paragraph ${index}`) || result.includes(`Answer for paragraph ${index}`))),
    followUpList: text.some(result => /"next":\[/.test(result)),
    duplicatePassage: text.some(result => [5, 10, 15, 20].some(index => occurrences(result, `Passage ${index} is quoted here.`) > 1)),
    duplicateRevision: text.some(result => [...new Set(result.match(/sha256:[0-9a-f]{64}/g) ?? [])].some(revision => occurrences(result, revision) > 1)),
    unchangedTextBetweenEdits: text.some(result => result.includes("Paragraph 15 discusses")),
    resolvedIds: resolved.length,
  };
}

console.log(JSON.stringify({ root, turns: [await run("mcp"), await run("cli")], oneCommentGo: await oneComment() }, null, 2));
