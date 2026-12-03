import "./no-system-browser";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

// Run the same script with a baseline checkout and the working tree. Measurements
// are the bytes the CLI prints for an agent, never provider token/billing attribution.
const root = resolve(process.argv[2] ?? ".");
const { runCli } = await import(join(root, "src/cli/main.ts"));
const { startDaemon } = await import(join(root, "src/server/server.ts"));
const { resolveConfig } = await import(join(root, "src/server/config.ts"));
const dir = await mkdtemp("/tmp/tether-cost-replay-");
const config = resolveConfig({ profile: "replay", configDir: join(dir, "config"), runtimeDir: join(dir, "runtime") });
let daemon = await startDaemon({ config, web: () => new Response("fixture") });
const path = join(dir, "doc.md"), bodyFile = join(dir, "reply.txt");
const rows: { scenario: string; requests: string[][]; exchanges: number; inputBytes: number; responseBytes: number; completed: boolean }[] = [];
let row!: typeof rows[number];
const begin = (scenario: string) => { row = { scenario, requests: [], exchanges: 0, inputBytes: 0, responseBytes: 0, completed: false }; rows.push(row); };
async function call(args: string[], expected = true) {
  const result = await runCli(args, { config, env: { CODEX_THREAD_ID: "replay-agent" }, open: async () => {} });
  row.requests.push(args.map(a => a.replaceAll(dir, "$FIXTURE")));
  // What an agent reads: the command's printed output.
  const printed = result.output ?? JSON.stringify(result.response);
  row.exchanges++; row.inputBytes += Buffer.byteLength(JSON.stringify(args));
  row.responseBytes += Buffer.byteLength(printed ? `${printed}\n` : "");
  if (result.response.ok !== expected) throw new Error(`Unexpected outcome: ${JSON.stringify(result.response)}`);
  return result.response;
}
try {
  await writeFile(path, "# Fixture\n\nReview this paragraph.\n"); await writeFile(bodyFile, "Answered.");
  const seeded = await runCli(["note", path, "--name", "human", "--quote", "Review this paragraph.", "--body-file", bodyFile, "--json"], { config, env: {} });
  if (!seeded.response.ok) throw new Error("Fixture failed");
  const threadId = seeded.response.data.thread;
  begin("registration"); await call(["add", path, "--name", "Replay"]); row.completed = true;
  begin("review");
  await call(["review", path]);
  await call(["thread", path, threadId]);
  await call(["reply", path, threadId, "--body-file", bodyFile]);
  await call(["acknowledge", path]);
  const after = await call(["review", path]);
  if (after.data.threads.length) throw new Error("Acknowledged events repeated"); row.completed = true;
  begin("invalid-argument-correction");
  const invalid = await call(["thread", path, threadId, "--start-line", "2"], false);
  if (!invalid.error.message.includes("takes only")) await call(["thread", "--help"]);
  await call(["thread", path, threadId]); row.completed = true;
  begin("daemon-loss"); await daemon.stop(); daemon = await startDaemon({ config, web: () => new Response("fixture") });
  await call(["thread", path, threadId]); row.completed = true;
  begin("large-document-cold-start");
  await writeFile(path, "# Fixture\n\nReview this paragraph.\n\n" + "## Section\n\n" + "Long document content.\n".repeat(10_000));
  // The lines another writer added arrive as changes; the agent reads the rest of the file itself.
  await call(["review", path]); row.completed = true;
  console.log(JSON.stringify({ measurement: "synthetic CLI output an agent reads; one sequential call per exchange; setup excluded; equal-length random fixture paths", scenarios: rows }, null, 2));
} finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
