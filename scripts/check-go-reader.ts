import "./no-system-browser";
/** Real browser check against a disposable authority; no host agent or model runs. */
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startDaemon } from "../src/server/server";

/** An agent verb, as the agent's session calls it over HTTP. */
const control = (daemon: { origin: string }, verb: string, body: Record<string, unknown>) => fetch(`${daemon.origin}/control/${verb}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async response => { const value = await response.json(); if (!response.ok) throw new Error(JSON.stringify(value)); return value; });
import { resolveConfig } from "../src/server/config";

const directory = await mkdtemp("/tmp/tether-go-reader-");
const path = join(directory, "document.md");
await writeFile(path, "# Go reader\n\nA disposable document.\n");
const daemon = await startDaemon({ config: resolveConfig({ profile: "go-reader", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") }), keepAlive: true });
const browser = await chromium.launch();
try {
  const grant = await daemon.service.open(path), documentId = grant.documentId!;
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const requests: string[] = [], errors: string[] = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  page.on("websocket", socket => requests.push(new URL(socket.url()).pathname));
  page.on("pageerror", error => errors.push(error.message));
  await page.goto((await daemon.launchView(grant.documentId)).url);
  const empty = page.locator('.wm-turn-agent[data-state="none"] .wm-turn-button');
  await empty.waitFor({ state: "attached" });
  if (!await empty.isVisible()) await page.locator("#note").click();
  await empty.click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes(" join "));
  const assignment = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(assignment.split("\n\n").length, 2);
  daemon.hostTurns.lease("local", "fixture-host", "reader-check");
  await control(daemon, "join", { handoff: /handoff:[a-f0-9-]{36}/.exec(assignment)![0], agent: "paseo:fixture", hostId: "fixture-host" });
  await control(daemon, "review", { doc: `id:${documentId}`, agent: "paseo:fixture", name: "Reader fixture" });
  const button = page.locator('.wm-turn-agent[data-state="ready"] .wm-turn-button');
  await button.waitFor({ state: "attached" });
  // The notes drawer contains Go on small screens.
  if (!await button.isVisible()) await page.locator("#note").click();
  await button.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy role takeover prompt" }).click();
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes("Take over this agent"));
  assert.equal(daemon.hostTurns.snapshot("local", "fixture-host").signals.length, 0);
  await page.locator(".wm-turn-caption").filter({ hasText: "Reader fixture" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename agent…" }).click();
  await page.getByRole("textbox", { name: "Agent name", exact: true }).fill("Renamed role");
  await page.getByRole("textbox", { name: "Agent name", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Take the next turn: Renamed role", exact: true }).waitFor();
  const takeover = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(takeover.split("\n\n").length, 2);
  await control(daemon, "join", { handoff: /handoff:[a-f0-9-]{36}/.exec(takeover)![0], agent: "paseo:replacement", hostId: "fixture-host" });
  await button.click();
  await page.locator('.wm-turn-agent[data-state="underway"]').waitFor();
  const signal = daemon.hostTurns.snapshot("local", "fixture-host").signals[0]!;
  assert.equal(signal.documentId, documentId); assert.equal(signal.agentId, "paseo:fixture");
  assert.equal(signal.recipientId, "paseo:replacement");
  await page.reload();
  await page.locator('.wm-turn-agent[data-state="underway"]').waitFor({ state: "attached" });
  const disconnectedLease = daemon.hostTurns.lease("local", "fixture-host", "reader-check");
  daemon.hostTurns.release("local", "fixture-host", disconnectedLease.token);
  // A Go waiting for its host stays underway while the host is away, and says so.
  await page.waitForFunction(() => document.querySelector('.wm-turn-agent[data-state="underway"] .wm-turn-button')?.getAttribute("aria-label")?.includes("The host turn adapter is disconnected") === true);
  const queuedButton = page.locator('.wm-turn-agent[data-state="underway"] .wm-turn-button');
  if (!await queuedButton.isVisible()) await page.locator("#note").click();
  await queuedButton.press("ContextMenu");
  await page.getByRole("menuitem", { name: "Cancel queued turn", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.reload();
  await page.locator('.wm-turn-agent[data-state="underway"]').waitFor({ state: "attached" });
  assert.equal(daemon.hostTurns.snapshot("local", "fixture-host").signals[0]?.signalId, signal.signalId);
  const lease = daemon.hostTurns.lease("local", "fixture-host", "reader-check");
  daemon.hostTurns.update("local", "fixture-host", lease.token, signal.signalId, "claim");
  daemon.hostTurns.update("local", "fixture-host", lease.token, signal.signalId, "accepted");
  await page.locator('.wm-turn-agent[data-state="underway"]').waitFor({ state: "attached" });
  // The host reports the agent running, then idle: the turn finished, and Go is ready again.
  daemon.hostTurns.activity("local", "fixture-host", lease.token, "paseo:replacement", true);
  await page.locator('.wm-turn-agent[data-state="underway"]').waitFor({ state: "attached" });
  daemon.hostTurns.activity("local", "fixture-host", lease.token, "paseo:replacement", false);
  assert.equal(daemon.hostTurns.signal(signal.signalId)?.state, "completed");
  await button.waitFor({ state: "attached" });
  if (!await button.isVisible()) await page.locator("#note").click();
  await button.click({ button: "right" });
  const signalCount = daemon.hostTurns.snapshot("local", "fixture-host").signals.length;
  await page.getByRole("menuitem", { name: "Add another agent", exact: true }).click();
  await page.getByRole("menuitem", { name: "Copy prompt", exact: true }).click();
  await page.getByText("New agent assignment prompt copied.", { exact: true }).waitFor();
  const additional = await page.evaluate(() => navigator.clipboard.readText());
  assert(additional.includes(" join "));
  assert(additional.includes("another agent"));
  await control(daemon, "join", { handoff: /handoff:[a-f0-9-]{36}/.exec(additional)![0], agent: "paseo:additional", hostId: "fixture-host" });
  await page.waitForFunction(() => document.querySelectorAll('.wm-turn-agent[data-state="ready"]').length === 2);
  assert.equal(daemon.hostTurns.subscriptions().length, 2);
  assert.equal(daemon.hostTurns.snapshot("local", "fixture-host").signals.length, signalCount);
  // Losing the adapter must withdraw ready Go in an already-open reader.
  daemon.hostTurns.release("local", "fixture-host", lease.token);
  await page.waitForFunction(() => document.querySelectorAll('.wm-turn-agent[data-state="unavailable"]').length === 2);
  const unavailable = page.locator('.wm-turn-agent[data-state="unavailable"] .wm-turn-button').first();
  assert.equal(await unavailable.getAttribute("aria-disabled"), "false", "a press is never refused");
  assert.match(await unavailable.getAttribute("aria-label") ?? "", /disconnected/);
  assert.equal(await unavailable.getAttribute("title"), null, "Go reasons use the shared caption, without native tooltips");
  if (!await unavailable.isVisible()) await page.locator("#note").click();
  await unavailable.hover();
  await page.locator('.wm-turn-hint:visible').filter({ hasText: 'The host turn adapter is disconnected' }).waitFor();
  await unavailable.press("ContextMenu");
  await page.locator('.wm-agent-menu .tether-menu-heading').filter({ hasText: 'The host turn adapter is disconnected' }).waitFor();
  await page.keyboard.press("Escape");
  // Pressed while the host is away: kept for the host, which delivers it when it returns.
  await unavailable.dispatchEvent("click");
  await page.locator('.wm-turn-agent[data-state="underway"]').waitFor({ state: "attached" });
  await page.waitForFunction(() => document.querySelector('.wm-turn-agent[data-state="underway"] .wm-turn-button')?.getAttribute("aria-label")?.includes("The host turn adapter is disconnected") === true);
  const held = daemon.hostTurns.snapshot("local", "fixture-host").signals;
  assert.equal(held.length, signalCount + 1);
  const back = daemon.hostTurns.lease("local", "fixture-host", "reader-check");
  daemon.hostTurns.update("local", "fixture-host", back.token, held[0]!.signalId, "claim");
  daemon.hostTurns.update("local", "fixture-host", back.token, held[0]!.signalId, "failed", { reason: "Paseo didn't deliver the Go." });
  // A failed Go and a finished one look different.
  await page.locator('.wm-turn-agent[data-state="failed"]').waitFor({ state: "attached" });
  assert.equal(await page.locator('.wm-turn-agent[data-state="failed"] .wm-turn-button').getAttribute("aria-label"), "Renamed role: Go failed: Paseo didn't deliver the Go.");
  await page.waitForFunction(() => document.querySelectorAll('.wm-turn-agent[data-state="ready"]').length === 1);
  assert(requests.some(path => path.endsWith("/api/events")), "Go status arrives on the reader's event socket");
  assert(!requests.some(path => path.endsWith("/api/turns")), "Go status must use events, not polling");
  assert.deepEqual(errors, []);
  console.log("Go reader passed: empty-slot clipboard, role takeover clipboard, caption rename, replacement recipient, press, reload recovery, completion when the host reports idle, a press while the host is away, a failure that looks different from completion, and no Go polling.");
} finally { await browser.close(); await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
