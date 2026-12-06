import "./no-system-browser";
/**
 * Real browser check (requirement change 37): a Go held by unsent text in the agent's prompt. A click on Go opens a
 * popover that says so, with Cancel and Go to agent chat; a double-click presses again, which sends the Go with the
 * text. The service's held state is written into the reader's event stream; the requests the popover makes are
 * caught and recorded. Route behavior is tested in tests/host-delivery.test.ts.
 * Usage: bun scripts/check-go-draft.ts [--screenshots <directory>]
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, webkit, type Page } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { controlRequest } from "../src/server/lifecycle";
import { GO_DRAFT_STATUS } from "../src/web/turn-button";

const screenshots = process.argv.includes("--screenshots") ? process.argv[process.argv.indexOf("--screenshots") + 1] : undefined;
if (screenshots) await mkdir(screenshots, { recursive: true });
const directory = await mkdtemp("/tmp/tether-go-draft-");
const path = join(directory, "plan.md");
await writeFile(path, "# Plan\n\nA document with an agent whose prompt holds unsent text.\n");
const config = resolveConfig({ profile: "go-draft", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
const daemon = await startDaemon({ config, keepAlive: true });
const control = (verb: string, body: Record<string, unknown>) => controlRequest(config, `/control/${verb}`, body, { start: false });
try {
  const grant = await daemon.service.open(path);
  daemon.hostTurns.lease("local", "fixture-host", "go-draft");
  let registered = false;
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const scheme of engine === chromium ? ["light", "dark"] as const : ["light"] as const) {
        const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
        const posts: { path: string; body: any }[] = [];
        // The service's view of the agent, as the cmux route reports a Go held by unsent text.
        await page.routeWebSocket("**/api/events", socket => {
          const server = socket.connectToServer();
          server.onMessage(message => {
            const event = JSON.parse(String(message));
            if (event.type === "turns") event.agents = event.agents.map((agent: Record<string, unknown>) => ({ ...agent, state: "underway", delivery: "cmux", signalId: "held-go", cancellable: true, wait: { input: "draft" } }));
            socket.send(JSON.stringify(event));
          });
        });
        for (const route of ["turn", "turn-cancel", "agent-chat"]) {
          await page.route(url => url.pathname.endsWith(`/api/${route}`), async request => {
            if (request.request().method() === "GET") return request.fulfill({ json: { available: true } });
            posts.push({ path: route, body: request.request().postDataJSON() });
            return request.fulfill({ json: route === "turn" ? { signalId: "with-draft", agentId: "paseo:sol", state: "underway" } : { ok: true } });
          });
        }
        await page.goto((await daemon.launchView(grant.documentId)).url);
        await page.locator(".ProseMirror").waitFor();
        await page.evaluate(async theme => { await fetch("api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) }); }, scheme === "dark" ? "tether-dark" : "tether");
        if (!await page.locator(".wm-turn-agent").first().isVisible()) await page.locator("#note").click();
        if (!registered) {
          // An agent on the document, joined as an agent session does with the copied prompt.
          const prompt = await page.evaluate(async () => (await (await fetch("api/turn-prompt")).json()).prompt as string);
          await control("join", { handoff: /handoff:[a-f0-9-]{36}/.exec(prompt)![0], agent: "paseo:sol", hostId: "fixture-host" });
          await control("review", { doc: path, agent: "paseo:sol", name: "Sol" });
          registered = true;
        }
        const go = page.locator('.wm-turn-agent[data-state="underway"] .wm-turn-button');
        await go.waitFor();
        // A click opens the alert, apart from the Go menu; it presses nothing.
        await go.click();
        const alert = page.locator(".wm-go-alert");
        await alert.locator("p", { hasText: GO_DRAFT_STATUS }).waitFor();
        await alert.getByRole("button", { name: "Go to agent chat" }).waitFor();
        assert.deepEqual(await alert.getByRole("button").allTextContents(), ["Cancel", "Go to agent chat"]);
        assert.equal(await page.locator(".wm-agent-menu").count(), 0, "The alert is not the Go menu");
        assert.equal(posts.filter(post => post.path === "turn").length, 0, "A click on a held Go does not press");
        if (screenshots && engine === chromium) await page.screenshot({ path: join(screenshots, `go-draft-${scheme}.png`) });
        await alert.getByRole("button", { name: "Go to agent chat" }).click();
        await alert.waitFor({ state: "detached" });
        assert.deepEqual(posts.at(-1), { path: "agent-chat", body: { roleId: "paseo:sol" } });
        await go.click();
        await alert.getByRole("button", { name: "Cancel" }).click();
        for (let n = 0; n < 50 && posts.at(-1)?.path !== "turn-cancel"; n++) await page.waitForTimeout(20);
        assert.deepEqual(posts.at(-1), { path: "turn-cancel", body: { agentId: "paseo:sol", signalId: "held-go" } });
        // The Go menu opens as it did before, by right-click, with its own items.
        await go.click({ button: "right" });
        const menu = page.locator(".wm-agent-menu");
        await menu.getByRole("menuitem", { name: "Cancel queued turn" }).waitFor();
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
        // A double-click presses again, which sends the Go with the unsent text.
        await go.dblclick();
        for (let n = 0; n < 50 && posts.at(-1)?.path !== "turn"; n++) await page.waitForTimeout(20);
        assert.equal(posts.filter(post => post.path === "turn").length, 1, "A double-click presses once");
        await page.close();
        console.log(`${engine.name()}: ${scheme}: a held Go's alert says why, its buttons act, the Go menu is unchanged, and a double-click presses`);
      }
    } finally { await browser.close(); }
  }
  console.log("PASS: a Go held by unsent text");
} finally {
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
}
