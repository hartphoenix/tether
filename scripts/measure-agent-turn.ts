import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// Bytes an agent receives over one whole review turn, through the agent tools and through the CLI.
// Run it with a checkout root to measure that code: `bun scripts/measure-agent-turn.ts <root>`.
// The fixture follows the agent-cost report's case: resolved threads with history, one new human
// reply, a body edited in two distant places, and one agent reply. The turn starts with a Go press;
// the Go message counts as received, in both encodings, since a host delivers it. Tool bytes are the
// JSON-RPC `result` as delivered; CLI bytes are what the command prints. A second case presses Go on
// a document with one comment and counts the calls the agent makes before its reply.
const root = resolve(process.argv[2] ?? ".");
const { runCli } = await import(join(root, "src/cli/main.ts"));
const { createDaemon } = await import(join(root, "src/server/server.ts"));
const { resolveConfig } = await import(join(root, "src/server/config.ts"));

const paragraphs = Array.from({ length: 30 }, (_, index) =>
  `Paragraph ${index} discusses topic ${index}: the design keeps each part small, and the reader sees what changed without reading everything again. Passage ${index} is quoted here.`);
const original = `# Fixture\n\n${paragraphs.join("\n\n")}\n`;
const edited = original.replace("Paragraph 2 discusses", "Paragraph 2 now discusses").replace("Paragraph 28 discusses", "Paragraph 28 now discusses");
const session = "measure", agentId = `paseo:${session}`, hostId = "measure-host";

type Turn = { calls: string[]; bytes: number; textBytes: number; results: unknown[] };

/** Register the agent on a test host and press Go as the human; return the message the agent receives. */
async function pressGo(daemon: any, path: string): Promise<{ text: string; review?: any }> {
  const { documentId, machineId } = await daemon.service.open(path);
  const lease = daemon.hostTurns.lease("local", hostId, "measure");
  if (!daemon.hostTurns.subscriptions().some((s: any) => s.documentId === documentId)) {
    daemon.hostTurns.register({ documentId, machineId, path, agentId, recipientId: agentId, hostId, owner: "local", behavior: "steer" });
  }
  const { signalId } = await daemon.turnOperation("send", { documentId, agentId }, true) as { signalId: string };
  const signal = daemon.hostTurns.signal(signalId);
  // The host sends it; the agent's first call on the document proves it arrived.
  daemon.hostTurns.update("local", hostId, lease.token, signalId, "claim");
  daemon.hostTurns.update("local", hostId, lease.token, signalId, "sent");
  const carried = /<tether-review>([\s\S]*)<\/tether-review>/.exec(signal.text)?.[1];
  return { text: signal.text, ...(carried ? { review: JSON.parse(carried) } : {}) };
}

/** A service on a fixture, with the CLI as the human (`agent` false) or as the agent's session. */
async function fixture() {
  const dir = await mkdtemp("/tmp/tether-turn-measure-");
  const config = resolveConfig({ profile: "turn-measure", configDir: join(dir, "config"), runtimeDir: join(dir, "runtime") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600000 });
  await daemon.ready;
  const path = join(dir, "doc.md");
  await writeFile(path, original);
  const cli = async (args: string[], agent = false) => {
    const result = await runCli(agent ? args : [...args, "--name", "human"], { config, env: agent ? { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: hostId } : {} });
    if (!result.response.ok) throw new Error(JSON.stringify(result.response));
    return result;
  };
  return { dir, daemon, path, cli, close: async () => { await daemon.stop(); await rm(dir, { recursive: true, force: true }); } };
}

async function run(encoding: "mcp" | "cli") {
  const { daemon, path, cli, close } = await fixture();
  try {
    // Before the turn: four threads, each a comment, the agent's answer and a follow-up; then acknowledged.
    const threads: string[] = [];
    for (const index of [5, 10, 15, 20]) {
      const id = (await cli(["comment", path, "--quote", `Passage ${index} is quoted here.`, "--body", `Question about paragraph ${index}: ${"why this way? ".repeat(12)}`, "--json"])).response.data.thread;
      threads.push(id);
      await cli(["review", path, "--name", "Measure reviewer"], true);
      await cli(["reply", path, id, "--body", `Answer for paragraph ${index}. ${"Here is the reasoning in some detail. ".repeat(10)}`], true);
      await cli(["reply", path, id, "--body", `Thanks; one more note on ${index}. ${"Consider this too. ".repeat(6)}`]);
    }
    await cli(["review", path], true);
    await cli(["acknowledge", path], true);
    // The human's work since: three threads resolved, a new reply in the fourth, two distant edits.
    for (const id of threads.slice(0, 3)) await cli(["reply", path, id, "--resolve"]);
    const open = threads[3]!;
    await cli(["reply", path, open, "--body", "Please also say how this affects paragraph 28."]);
    await writeFile(path, edited);

    const turn: Turn = { calls: [], bytes: 0, textBytes: 0, results: [] };
    const count = (name: string, delivered: string, data: unknown) => {
      turn.calls.push(name); turn.results.push(data);
      turn.bytes += Buffer.byteLength(delivered);
      turn.textBytes += Buffer.byteLength(typeof data === "string" ? data : JSON.stringify(data));
    };
    // The Go message, as the agent's session receives it: text, not a call.
    const go = await pressGo(daemon, path);
    turn.calls.push("(Go message)"); turn.results.push(go.text);
    turn.bytes += Buffer.byteLength(go.text); turn.textBytes += Buffer.byteLength(go.text);
    if (encoding === "mcp") {
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await fetch(`${daemon.origin}/mcp?callerAgentId=${session}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
        const { result } = await response.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
        const text = result.content[0]!.text;
        if (result.isError) throw new Error(text);
        count(name, JSON.stringify(result) + "\n", text);
        return text.startsWith("{") ? JSON.parse(text) : text;
      };
      if (!go.review) await call("review", { doc: path });
      await call("reply", { doc: path, thread: open, body: "Answered: paragraph 28 now matches." });
    } else {
      const call = async (args: string[]) => { const { output } = await cli(args, true); count(args[0]!, output ? `${output}\n` : "", output); return output; };
      if (!go.review) await call(["review", path]);
      await call(["reply", path, open, "--body", "Answered: paragraph 28 now matches."]);
    }
    // The Go's turn ends; Tether acknowledges what it carried.
    const lease = daemon.hostTurns.lease("local", hostId, "measure");
    daemon.hostTurns.activity("local", hostId, lease.token, agentId, false);
    if (JSON.parse((await cli(["review", path], true)).output).threads.length) throw new Error("The turn left work unacknowledged.");
    return { encoding, calls: turn.calls, bytes: turn.bytes, dataBytes: turn.textBytes, checks: checks(turn.results, threads.slice(0, 3)) };
  } finally { await close(); }
}

/** A Go on a document with one comment: the calls the agent makes before it can reply, and whether the reply leaves the thread new. */
async function oneComment() {
  const { daemon, path, cli, close } = await fixture();
  try {
    const thread = (await cli(["comment", path, "--quote", "Passage 7 is quoted here.", "--body", "Is paragraph 7 still right?", "--json"])).response.data.thread;
    const go = await pressGo(daemon, path);
    const before: string[] = [];
    if (!go.review?.threads?.some((t: any) => t.id === thread && t.messages?.some((m: any) => m.body === "Is paragraph 7 still right?"))) { await cli(["review", path], true); before.push("review"); }
    await cli(["reply", path, thread, "--body", "Yes; it still holds."], true);
    const after = JSON.parse((await cli(["review", path], true)).output);
    return { goBytes: Buffer.byteLength(go.text), callsBeforeReply: before, threadNewAfterReply: after.threads.some((t: any) => t.id === thread) };
  } finally { await close(); }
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
