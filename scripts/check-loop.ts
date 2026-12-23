import "./no-system-browser";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { chromium, type Browser } from "playwright";
import { readControlToken, resolveConfig } from "../src/server/config";
import { controlRequest, discoverDaemon } from "../src/server/lifecycle";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { waitForDaemonStop } from "./wait-for-daemon-stop";
import { PASEO_PLUGIN_VERSION } from "../integrations/paseo/shared/plugin-version";

for (const key of Object.keys(process.env)) {
  if (/^(PASEO_|CMUX_|TETHER_(?!SUPPRESS_BROWSER$))/.test(key) || ["WAVETERM", "WAVETERM_JWT", "TERM_PROGRAM"].includes(key)) {
    delete process.env[key];
  }
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || !["--config-dir", "--cli"].includes(args[0]) || !args[1] || args[1].startsWith("--"))) {
  throw new Error("Usage: check-loop [--config-dir <dir> | --cli <installed-tether>]");
}

const installed = args[0] === "--cli" ? resolve(args[1]!) : undefined;
const command = installed ? [installed] : [process.execPath, "src/cli/public.ts"];
const directory = await mkdtemp(join(tmpdir(), "tether-loop-"));
const home = join(directory, "home");
const configDir = args[0] === "--config-dir" ? resolve(args[1]!) : join(directory, "config");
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
  quote?: string;
  status?: string;
  messages?: { author: string; body: string }[];
};
type Review = { threads: ReviewThread[]; changes?: string };

const cliEnv = {
  PATH: process.env.PATH, HOME: home, TMPDIR: directory, TETHER_PROFILE: profile,
  TETHER_CONFIG_DIR: configDir, TETHER_RUNTIME_DIR: runtimeDir, TETHER_SUPPRESS_BROWSER: "1",
};
const config = resolveConfig({ profile, runtimeDir, configDir });

/** The public CLI against this service, as the agent session `session` or the human, when none. */
async function cli(args: string[], session?: string): Promise<string> {
  const child = Bun.spawn([...command, ...args], {
    cwd: installed ? directory : resolve(import.meta.dir, ".."),
    env: { ...cliEnv, ...(session ? { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: hostId } : {}) },
    stdout: "pipe", stderr: "pipe", timeout: 30_000,
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(exitCode, 0, `tether ${args[0]}: ${stderr || stdout}`);
  return stdout.trim();
}

try {
  await mkdir(home);
  await writeFile(path, "# Loop\n\nThe first passage to discuss.\n\nA second line to edit.\n");
  const browserCache = process.platform === "darwin"
    ? join(homedir(), "Library", "Caches")
    : process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(browserCache, "ms-playwright");
  process.env.HOME = home;

  if (installed) await cli(["folio", "--url"]);
  else daemon = await startDaemon({ config, keepAlive: true });
  const discovery = await discoverDaemon(config);
  assert(discovery, "The test service did not start");
  const { origin } = discovery;
  const controlToken = await readControlToken(config);
  const authorization: Record<string, string> = controlToken ? { authorization: `Bearer ${controlToken}` } : {};
  const control = <T>(route: string, body: Record<string, unknown>) =>
    controlRequest<T>(config, route, body, { start: false });
  const adapter = <T>(action: string, body: Record<string, unknown>) =>
    control<T>("/control/turn/adapter", { action, hostId, ...body });

  /** An agent tool call, as the Paseo agent `session` (Paseo's plugin names it in the URL), or an unknown caller. Returns its text. */
  async function tool(name: string, args: Record<string, unknown>, session?: string): Promise<string> {
    const response = await fetch(`${origin}/mcp${session ? `?callerAgentId=${session}` : ""}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authorization,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const { result, error } = await response.json() as {
      result?: { isError?: boolean; content: { text: string }[] };
      error?: unknown;
    };
    const content = result?.content[0]?.text;
    assert(response.ok && !result?.isError && typeof content === "string", `${name} failed: ${content ?? JSON.stringify(error)}`);
    return content;
  }
  const data = <T>(text: string) => JSON.parse(text) as T;

  // Step 1. Open the document in Chromium.
  const { url, documentId } = await control<{ url: string; documentId: string }>("/control/launch", { path });
  assert(documentId, "Opening did not return a document ID");
  const agents = async (path: string) => (await control<{ agents: { agentId: string; state: string }[] }>("/control/turn/status", { path })).agents;
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url);
  let navigations = 0;
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) navigations++;
  });
  const editor = page.locator(".ProseMirror");
  const passage = editor.getByText("The first passage to discuss.", { exact: true });
  await passage.waitFor();
  await page.waitForFunction(() => !document.querySelector<HTMLElement>("#editor")!.inert);

  // Step 2. Add a note to a selection and verify the anchor through review.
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
  await page.locator('[data-toolbar-item="note"]').click();
  const composer = page.locator(".wm-note-popover");
  await composer.locator("textarea").fill("Loop note");
  await composer.getByRole("button", { name: "Add note", exact: true }).click();
  await composer.waitFor({ state: "hidden" });
  const review = data<Review>(await tool("review", { doc: path, name: "Loop observer" }));
  const anchored = review.threads.find(({ quote, messages }) => quote === "first passage" && messages?.[0]?.body === "Loop note");
  assert(anchored, "review did not return the note on the selected passage");
  const threadId = anchored.id;

  // Step 3. Assign Go from the clipboard and accept its signal as the test host.
  const railToggle = page.locator("#note");
  const empty = page.locator('.wm-turn-agent[data-state="none"] .wm-turn-button');
  await empty.waitFor({ state: "attached" });
  if (!await empty.isVisible()) await railToggle.click();
  await empty.click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes(" join "));
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  const handoff = /handoff:[a-f0-9-]{36}/.exec(prompt)?.[0];
  assert(handoff, "The clipboard prompt did not contain a handoff");
  const { token } = await adapter<{ token: string }>("lease", { instance: profile });
  const joined = data<{ review?: Review }>(await cli(["join", handoff], "loop"));
  assert(joined.review?.threads.some(({ id }) => id === threadId), "join did not carry the agent's review");
  const agentId = "paseo:loop";
  assert((await agents(path)).some(agent => agent.agentId === agentId), "join did not give the session its Go button");

  const ready = page.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button');
  await ready.waitFor({ state: "attached" });
  if (!await ready.isVisible()) await railToggle.click();
  await ready.click();
  const underway = page.locator('.wm-turn-agent[data-state="underway"]');
  await underway.waitFor({ state: "attached" });
  const stream = await fetch(`${origin}/control/hosts/paseo/events?hostId=${hostId}&plugin=${PASEO_PLUGIN_VERSION}&instance=${crypto.randomUUID()}`, { headers: authorization, signal: AbortSignal.timeout(10_000) });
  assert(stream.ok && stream.body, "The test host could not read its turn stream");
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let frame = "";
  try {
    while (!/event: turns\ndata: [^\n]*\n\n/.test(frame)) {
      const { value, done } = await reader.read();
      assert(!done, "The turn stream ended before its initial snapshot");
      frame += value;
    }
  } finally { await reader.cancel(); }
  const payload = frame.match(/event: turns\ndata: ([^\n]*)\n\n/)?.[1];
  assert(payload, "The turn stream did not contain a snapshot");
  const [signal] = data<{ signals: { signalId: string; documentId: string; recipientId: string; text: string }[] }>(payload).signals;
  assert(signal, "Go did not deliver a signal to the test host");
  assert.equal(signal.documentId, documentId);
  assert.equal(signal.recipientId, agentId);
  const receipt = { token, signalId: signal.signalId };
  await adapter("claim", receipt);
  await adapter("accepted", receipt);
  await adapter("availability", { token, agentId, running: true });

  // Step 4. The Go carries the review: the agent replies from it, through MCP and the public CLI, with no call first.
  const carried = /<tether-review>([\s\S]*)<\/tether-review>/.exec(signal.text)?.[1];
  assert(carried, "The Go did not carry the review");
  const turnReview = JSON.parse(carried) as Review;
  assert(turnReview.threads.some(({ id, messages }) =>
    id === threadId && messages?.[0]?.body === "Loop note"), "The Go did not carry the note");
  assert.equal(await tool("reply", { doc: path, thread: threadId, body: "Reply through the tools", name: actor }, "loop"), `Replied in thread ${threadId}.`);
  const replyFile = join(directory, "reply.md");
  await writeFile(replyFile, "Reply through the CLI");
  assert.equal(await cli(["reply", path, threadId, "--body-file", replyFile], "loop"), `Replied in thread ${threadId}.`);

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

  // Step 6. Resolve in the reader and verify the thread through the tools and the CLI.
  const resolveThread = card.getByRole("button", { name: "Resolve", exact: true });
  await resolveThread.click();
  await resolveThread.waitFor({ state: "hidden" });
  assert.equal(data<ReviewThread>(await tool("thread", { doc: path, thread: threadId }, "loop")).status, "resolved");
  assert.equal(data<ReviewThread>(await cli(["thread", path, threadId], "loop")).status, "resolved");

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
  await adapter("availability", { token, agentId, running: false });
  // The host stream only includes unsettled signals. Read the fixture's settled state directly.
  const db = new Database(join(configDir, "tether.sqlite"), { readonly: true });
  try {
    const settled = db.query<{ state: string }, [string]>(
      "SELECT json_extract(payload, '$.state') AS state FROM host_turn_signals WHERE id = ?",
    ).get(signal.signalId);
    assert.equal(settled?.state, "completed", "The idle report did not complete the Go signal");
  } finally { db.close(); }
  assert.equal((await agents(path)).find(agent => agent.agentId === agentId)?.state, "ready");
  await ready.waitFor({ state: "attached" });
  // The turn's end acknowledged what the Go carried, so the next review holds only the user's edit.
  for (const next of [data<Review>(await tool("review", { doc: path }, "loop")), data<Review>(await cli(["review", path], "loop"))]) {
    const addedLines = (next.changes ?? "").split("\n").filter(line => line.startsWith("+"));
    assert.deepEqual(addedLines, [`+${editedLine}`], "The agent's next review did not show the single edited line in changes");
  }
  // Acknowledged, through the tools; the CLI's acknowledge after it has no news.
  assert.equal(await tool("acknowledge", { doc: path }, "loop"), "ok");
  assert.equal(await cli(["acknowledge", path], "loop"), "ok");
  assert.equal(data<Review>(await cli(["review", path], "loop")).changes, undefined, "Acknowledged changes came back");

  /** Wait until a file holds a line, as a save reaches disk. */
  async function onDisk(file: string, text: string): Promise<string> {
    const until = performance.now() + 10_000;
    let body = await readFile(file, "utf8").catch(() => "");
    while (!body.includes(text) && performance.now() < until) { await Bun.sleep(50); body = await readFile(file, "utf8").catch(() => ""); }
    assert(body.includes(text), `${text} did not reach ${file}`);
    return body;
  }

  // Step 8. The agent edits the file with its own tools; the reader shows the edit.
  await writeFile(path, `${(await readFile(path, "utf8")).trimEnd()}\n\nA line the agent wrote.\n`);
  await editor.getByText("A line the agent wrote.", { exact: true }).waitFor({ timeout: 10_000 });
  // The reader holds edits until its user has seen an incoming change.
  await page.getByRole("button", { name: "Mark all as seen", exact: true }).click();

  // Step 9. The agent moves the file itself and records the move, once through the CLI and once
  // through the tools. The open view, its Go button and the conversation follow the document's ID;
  // the reader's next save lands at the new path with no repair step.
  await mkdir(join(directory, "moved"));
  let current = path;
  for (const [index, via] of (["cli", "tools"] as const).entries()) {
    const to = join(directory, "moved", `document-${index}.md`);
    await rename(current, to);
    if (via === "cli") assert.equal(await cli(["moved", current, to], "loop"), "ok");
    else assert.equal(await tool("moved", { doc: current, to }, "loop"), "ok");
    current = to;
  }
  const moved = current;
  await page.locator('.wm-turn-agent[data-state="ready"]').waitFor({ state: "attached" });
  assert((await agents(moved)).some(agent => agent.agentId === agentId), "The Go registration did not survive the move");
  const afterMove = editor.getByText("A line the agent wrote.", { exact: true });
  await afterMove.click();
  await page.keyboard.press(mac ? "Meta+ArrowRight" : "End");
  await page.keyboard.type(" Saved after the move.");
  await page.keyboard.press(mac ? "Meta+s" : "Control+s");
  await onDisk(moved, "A line the agent wrote. Saved after the move.");
  assert.equal(data<ReviewThread>(await tool("thread", { doc: moved, thread: threadId }, "loop")).status, "resolved", "The conversation did not follow the move");
  assert.equal(navigations, 0, "The reader navigated after the move");

  // Step 10. Archive once from the reader's Folio and once from the CLI; adding the document again,
  // through the tools and through the CLI, restores it.
  const archived = async () => data<{ data: { files: { id: string }[] } }>(await cli(["folio", "list", "--view", "archive"])).data.files.some(file => file.id === documentId);
  const fromReader = await page.evaluate(async documentId => (await fetch("folio/api/action", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "archive", documentId }),
  })).status, documentId);
  assert.equal(fromReader, 200, "The reader could not archive the document");
  assert(await archived(), "The reader's archive did not reach Folio");
  await tool("add", { doc: moved }, "loop");
  assert(!await archived(), "Adding through the tools did not restore the document");
  await cli(["folio", "archive", moved]);
  assert(await archived(), "The CLI's archive did not reach Folio");
  await cli(["add", moved], "loop");
  assert(!await archived(), "Adding through the CLI did not restore the document");

  // The agent leaves through the tools, comes back with add, and leaves through the CLI; each time its Go button goes.
  const hasButton = async () => (await agents(moved)).some(agent => agent.agentId === agentId);
  assert.equal(await tool("leave", { doc: moved }, "loop"), "ok");
  assert(!await hasButton(), "leave through the tools did not remove the Go button");
  // The CLI names the session's Paseo host; this fixture's host reports no inventory for the tools to find it by.
  await cli(["add", moved], "loop");
  assert(await hasButton(), "add did not give the Go button back");
  assert.equal(await cli(["leave", moved], "loop"), "ok");
  assert(!await hasButton(), "leave through the CLI did not remove the Go button");

  // Chromium reported no page errors throughout.
  assert.deepEqual(errors, []);
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      if (installed) {
        await cli(["daemon", "stop"]);
        await waitForDaemonStop(command, { env: cliEnv });
      } else await daemon?.stop();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

console.log("Loop check passed: open, note, join from the copied prompt, Go carrying the note, replies through tools and CLI with no call first, Go ending when the host reports the turn finished, reader update, resolve, a reader edit in the agent's next changes, acknowledge, the agent's own edit in the reader, recorded moves the view follows, archives restored by add, and leave.");
