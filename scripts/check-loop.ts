import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { readControlToken, resolveConfig } from "../src/server/config";
import { startDaemon, type TetherDaemon } from "../src/server/server";

for (const key of Object.keys(process.env)) {
  if (/^(PASEO_|CMUX_|TETHER_)/.test(key) || ["WAVETERM", "WAVETERM_JWT", "TERM_PROGRAM"].includes(key)) {
    delete process.env[key];
  }
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--config-dir" || !args[1] || args[1].startsWith("--"))) {
  throw new Error("Usage: check-loop [--config-dir <dir>]");
}

const directory = await mkdtemp("/tmp/tether-loop-");
const home = join(directory, "home");
const configDir = args[1] ? resolve(args[1]) : join(directory, "config");
const runtimeDir = join(directory, "runtime");
const path = join(directory, "document.md");
const profile = "loop-check";
const actor = "Loop agent";
const hostId = "loop-host";
const errors: string[] = [];
let daemon: TetherDaemon | undefined;
let browser: Browser | undefined;

type ReviewThread = {
  id: string;
  selection?: { text: string };
  messages?: { body: string }[];
};

type ToolResults = {
  review_start: { threads: ReviewThread[]; changes?: string };
  reply: { mutation: unknown };
  thread: { thread: { status: string } };
};

try {
  await mkdir(home);
  await writeFile(path, "# Loop\n\nThe first passage to discuss.\n\nA second line to edit.\n");
  const browserCache = process.platform === "darwin"
    ? join(homedir(), "Library", "Caches")
    : process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(browserCache, "ms-playwright");
  process.env.HOME = home;

  const config = resolveConfig({ profile, runtimeDir, configDir });
  const runningDaemon = await startDaemon({ config, keepAlive: true });
  daemon = runningDaemon;
  const controlToken = await readControlToken(config);

  async function tool<Name extends keyof ToolResults>(name: Name, args: Record<string, unknown>): Promise<ToolResults[Name]> {
    const response = await fetch(`${runningDaemon.origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(controlToken ? { authorization: `Bearer ${controlToken}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result, error } = await response.json() as {
      result?: { isError?: boolean; content: { text: string }[] };
      error?: unknown;
    };
    const content = result?.content[0]?.text;
    assert(response.ok && !result?.isError && typeof content === "string", `${name} failed: ${content ?? JSON.stringify(error)}`);
    return JSON.parse(content) as ToolResults[Name];
  }

  /** The public CLI against this service, as an agent or the human runs it; returns its `data`. */
  async function cli(...args: string[]): Promise<any> {
    const child = Bun.spawn([process.execPath, "src/cli/public.ts", ...args], {
      cwd: resolve(import.meta.dir, ".."),
      env: { PATH: process.env.PATH, HOME: home, TETHER_PROFILE: profile, TETHER_CONFIG_DIR: configDir, TETHER_RUNTIME_DIR: runtimeDir },
      stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    assert.equal(exitCode, 0, `tether ${args[0]}: ${stderr || stdout}`);
    return JSON.parse(stdout).data;
  }

  // Step 1. Open the document in Chromium.
  const grant = await runningDaemon.service.open(path);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  page.on("pageerror", error => errors.push(error.message));
  await page.goto((await runningDaemon.launchView(grant.documentId)).url);
  let navigations = 0;
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) navigations++;
  });
  const editor = page.locator(".ProseMirror");
  const passage = editor.getByText("The first passage to discuss.", { exact: true });
  await passage.waitFor();
  await page.waitForFunction(() => !document.querySelector<HTMLElement>("#editor")!.inert);

  // Step 2. Comment on a selection and verify the anchor through review_start.
  await editor.focus();
  await passage.evaluate(paragraph => {
    const text = paragraph.firstChild;
    if (!(text instanceof Text)) throw new Error("Expected the passage in a text node");
    const quote = "first passage";
    const start = text.data.indexOf(quote);
    if (start < 0) throw new Error("The passage to select is missing");
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + quote.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.locator('[data-toolbar-item="comment"]').click();
  const composer = page.locator(".wm-comment-popover");
  await composer.locator("textarea").fill("Loop comment");
  await composer.getByRole("button", { name: "Comment", exact: true }).click();
  await composer.waitFor({ state: "hidden" });
  const review = await tool("review_start", { doc: path, actor: "Loop observer" });
  const anchored = review.threads.find(({ selection, messages }) =>
    selection?.text.includes("first passage") && messages?.[0]?.body === "Loop comment");
  assert(anchored, "review_start did not return the comment on the selected passage");
  const threadId = anchored.id;

  // Step 3. Assign Go from the clipboard and accept its signal as the test host.
  const railToggle = page.locator("#comment");
  const empty = page.locator('.wm-turn-agent[data-state="none"] .wm-turn-button');
  await empty.waitFor({ state: "attached" });
  if (!await empty.isVisible()) await railToggle.click();
  await empty.click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes("turn assign"));
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  const handoff = /handoff:[a-f0-9-]{36}/.exec(prompt)?.[0];
  assert(handoff, "The clipboard assignment prompt did not contain a handoff");
  const lease = runningDaemon.hostTurns.lease("local", hostId, profile);
  const assignment = await runningDaemon.turnOperation("assign", {
    handoff, name: actor, agentId: "paseo:loop", hostId,
  }) as { recipientId?: unknown } | undefined;
  const agentId = assignment?.recipientId;
  assert(typeof agentId === "string", "Go assignment did not return a recipient ID");

  const ready = page.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button');
  await ready.waitFor({ state: "attached" });
  if (!await ready.isVisible()) await railToggle.click();
  await ready.click();
  const underway = page.locator('.wm-turn-agent[data-state="underway"]');
  await underway.waitFor({ state: "attached" });
  const [signal] = runningDaemon.hostTurns.snapshot("local", hostId).signals;
  assert(signal, "Go did not deliver a signal to the test host");
  assert.equal(signal.documentId, grant.documentId);
  assert.equal(signal.recipientId, agentId);
  runningDaemon.hostTurns.update("local", hostId, lease.token, signal.signalId, "claim");
  runningDaemon.hostTurns.update("local", hostId, lease.token, signal.signalId, "accepted");
  runningDaemon.hostTurns.activity("local", hostId, lease.token, agentId, true);

  // Step 4. The Go carries the review: the agent replies from it, through MCP and the public CLI, with no call first.
  const carried = /<tether-review>([\s\S]*)<\/tether-review>/.exec(signal.text)?.[1];
  assert(carried, "The Go did not carry the review");
  const turnReview = JSON.parse(carried) as ToolResults["review_start"];
  assert(turnReview.threads.some(({ id, messages }) =>
    id === threadId && messages?.[0]?.body === "Loop comment"), "The Go did not carry the comment");
  await tool("reply", {
    doc: path, actor, agent_id: agentId, id: threadId, text: "Reply through the tools", operation_id: crypto.randomUUID(),
  });
  const replyFile = join(directory, "reply.md");
  await writeFile(replyFile, "Reply through the CLI");
  await cli("reply", path, threadId, "--actor", actor, "--agent-id", agentId, "--body-file", replyFile, "--operation-id", crypto.randomUUID());

  // Step 5. See both replies in the same page.
  const card = page.locator(`.wm-thread-card[data-thread-id="${threadId}"]`);
  const replies = card.locator(".wm-thread-replies");
  const toolsReply = replies.getByText("Reply through the tools", { exact: true });
  const cliReply = replies.getByText("Reply through the CLI", { exact: true });
  if ((!await toolsReply.isVisible() || !await cliReply.isVisible())
    && await railToggle.getAttribute("aria-pressed") === "false") {
    await railToggle.click();
  }
  const summary = card.locator(".wm-thread-summary");
  if (await summary.getAttribute("aria-expanded") === "false") await summary.click();
  await toolsReply.waitFor({ timeout: 10_000 });
  await cliReply.waitFor({ timeout: 10_000 });
  assert.equal(navigations, 0, "The reader navigated after opening the document");

  // Step 6. Resolve in the reader and verify the thread through MCP.
  const resolveThread = card.getByRole("button", { name: "Resolve", exact: true });
  await resolveThread.click();
  await resolveThread.waitFor({ state: "hidden" });
  const resolved = await tool("thread", { doc: path, id: threadId });
  assert.equal(resolved.thread.status, "resolved");

  // Step 7. Save an edit during the agent's turn; its next review carries the edited line in `changes`.
  const line = editor.getByText("A second line to edit.", { exact: true });
  await line.click();
  const mac = process.platform === "darwin";
  await page.keyboard.press(mac ? "Meta+ArrowRight" : "End");
  await page.keyboard.type(" Edited.");
  await page.keyboard.press(mac ? "Meta+s" : "Control+s");
  const editedLine = "A second line to edit. Edited.";
  const deadline = performance.now() + 10_000;
  let savedBody = await readFile(path, "utf8");
  while (!savedBody.includes(editedLine) && performance.now() < deadline) {
    await Bun.sleep(50);
    savedBody = await readFile(path, "utf8");
  }
  assert(savedBody.includes(editedLine), "The edited line did not reach disk");

  // The Go stays underway through the agent's turn; it ends when the test host reports the agent idle.
  assert.equal(await underway.count(), 1, "The Go left underway before the host reported the turn finished");
  runningDaemon.hostTurns.activity("local", hostId, lease.token, agentId, false);
  assert.equal(runningDaemon.hostTurns.signal(signal.signalId)?.state, "completed");
  await ready.waitFor({ state: "attached" });
  // The turn's end acknowledged what the Go carried, so the next review holds only the user's edit.
  const next = await tool("review_start", { doc: path, actor, agent_id: agentId });
  const addedLines = (next.changes ?? "").split("\n").filter(line => line.startsWith("+"));
  assert.deepEqual(addedLines, [`+${editedLine}`], "The agent's next review did not show the single edited line in changes");

  /** Wait until a file holds a line, as a save reaches disk. */
  async function onDisk(file: string, text: string): Promise<string> {
    const until = performance.now() + 10_000;
    let body = await readFile(file, "utf8").catch(() => "");
    while (!body.includes(text) && performance.now() < until) { await Bun.sleep(50); body = await readFile(file, "utf8").catch(() => ""); }
    assert(body.includes(text), `${text} did not reach ${file}`);
    return body;
  }

  // Step 8. Save once from the CLI, naming the body revision and the location it read; the reader shows it.
  const read = await cli("document", "read", path);
  const cliBody = join(directory, "cli-body.md");
  await writeFile(cliBody, `${read.body.trimEnd()}\n\nA line saved from the CLI.\n`);
  await cli("document", "save", path, "--expected-body-revision", read.bodyRevision, "--expected-location-version", String(read.locationVersion), "--body-file", cliBody);
  await editor.getByText("A line saved from the CLI.", { exact: true }).waitFor({ timeout: 10_000 });
  // The reader holds edits until its user has seen an incoming change.
  await page.getByRole("button", { name: "Mark all as seen", exact: true }).click();

  // Step 9. Move the file with the CLI. The open view, its Go button and the conversation follow the
  // document's ID; the reader's next save lands at the new path with no repair step.
  const moved = join(directory, "moved", "document.md");
  await mkdir(join(directory, "moved"));
  assert.equal((await cli("document", "move", path, moved)).documentId, grant.documentId);
  await page.locator('.wm-turn-agent[data-state="ready"]').waitFor({ state: "attached" });
  assert(runningDaemon.hostTurns.agents(grant.documentId).some(agent => agent.agentId === agentId), "The Go registration did not survive the move");
  const afterMove = editor.getByText("A line saved from the CLI.", { exact: true });
  await afterMove.click();
  await page.keyboard.press(mac ? "Meta+ArrowRight" : "End");
  await page.keyboard.type(" Saved after the move.");
  await page.keyboard.press(mac ? "Meta+s" : "Control+s");
  await onDisk(moved, "A line saved from the CLI. Saved after the move.");
  assert.equal((await tool("thread", { doc: moved, id: threadId })).thread.status, "resolved", "The conversation did not follow the move");
  assert.equal(navigations, 0, "The reader navigated after the move");

  // Step 10. Archive once from the reader's Folio and once from the CLI.
  const archived = async () => (await cli("folio", "list", "--view", "archive")).files.some((file: { id: string }) => file.id === grant.documentId);
  const fromReader = await page.evaluate(async documentId => (await fetch("folio/api/action", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "archive", documentId }),
  })).status, grant.documentId);
  assert.equal(fromReader, 200, "The reader could not archive the document");
  assert(await archived(), "The reader's archive did not reach Folio");
  await cli("folio", "restore", moved);
  assert(!await archived(), "The restore did not reach Folio");
  await cli("folio", "archive", moved);
  assert(await archived(), "The CLI's archive did not reach Folio");

  // Chromium reported no page errors throughout.
  assert.deepEqual(errors, []);
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      await daemon?.stop();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

console.log("Loop check passed: open, comment, Go carrying the comment, replies through tools and CLI with no call first, Go ending when the host reports the turn finished, reader update, resolve, a reader edit in the agent's next changes, a CLI save, a move the view follows, and archives from the reader and the CLI.");
