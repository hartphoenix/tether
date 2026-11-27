/** A Go with a request, in a real reader in Chromium and WebKit, against a disposable authority; no host agent or model runs. */
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium, webkit, type Page } from "playwright";
import { startDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { carriedReview } from "../src/server/host-turns";

const control = (daemon: { origin: string }, verb: string, body: Record<string, unknown>) => fetch(`${daemon.origin}/control/${verb}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(async response => { const value = await response.json(); if (!response.ok) throw new Error(JSON.stringify(value)); return value; });
const screenshots = process.env.TETHER_GO_REQUEST_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

const directory = await mkdtemp("/tmp/tether-go-request-");
const path = join(directory, "document.md");
await writeFile(path, "# Go request\n\nA disposable document.\n");
const daemon = await startDaemon({ config: resolveConfig({ profile: "go-request", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") }), keepAlive: true });
const REQUEST = "This study is ready to become a build spec. Clean up conversational residue.";
try {
  const grant = await daemon.service.open(path);
  daemon.hostTurns.lease("local", "fixture-host", "go-request-check");
  await control(daemon, "add", { doc: path, agent: "paseo:fixture", hostId: "fixture-host", name: "Builder" });
  const signals = () => daemon.hostTurns.snapshot("local", "fixture-host").signals;
  /** Settle every Go so the next press stands alone. */
  const settle = () => {
    const lease = daemon.hostTurns.lease("local", "fixture-host", "go-request-check");
    for (const signal of signals()) daemon.hostTurns.cancel(grant.documentId, signal.agentId, signal.signalId);
    return lease;
  };
  for (const [name, engine] of Object.entries({ chromium, webkit })) {
    const browser = await engine.launch();
    try {
      for (const scheme of ["light", "dark"] as const) {
        const page = await browser.newPage({ viewport: { width: 1100, height: 760 }, colorScheme: scheme });
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto((await daemon.launchView(grant.documentId)).url);
        const theme = scheme === "light" ? "tether" : "tether-dark";
        await page.evaluate(async theme => { await fetch("api/preferences", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) }); }, theme);
        await page.waitForFunction(theme => document.documentElement.dataset.wmTheme === theme, theme);
        const go = page.locator('.wm-turn-button[aria-label="Take the next turn: Builder"]');
        await go.waitFor({ state: "attached" });
        if (!await go.isVisible()) await page.locator("#comment").click();
        const plus = page.getByRole("button", { name: "Add note: Builder", exact: true });
        await plus.waitFor();
        await page.waitForTimeout(500); // The drawer's opening motion.
        // The «+» sits at the Go button's bottom right.
        const [g, p] = [await go.boundingBox(), await plus.boundingBox()];
        assert(g && p && p.x + p.width > g.x + g.width - 2 && p.y + p.height > g.y + g.height - 2 && p.x > g.x + g.width / 2 && p.y > g.y + g.height / 2, "the «+» is at the Go button's bottom right");
        if (screenshots && name === "chromium") await page.screenshot({ path: join(screenshots, `plus-${scheme}.png`), clip: { x: g!.x - 200, y: g!.y - 40, width: 260, height: g!.height + 70 } });
        // On hover the «+» grows slightly, and its tooltip reads «Add note».
        await plus.hover();
        await page.locator(".wm-turn-hint:visible").filter({ hasText: /^Add note$/ }).waitFor();
        await page.waitForTimeout(200);
        const hovered = await plus.boundingBox();
        assert(hovered!.width > p!.width * 1.05 && hovered!.width < p!.width * 1.25, "the «+» grows slightly on hover");
        if (screenshots && name === "chromium") await page.screenshot({ path: join(screenshots, `plus-hover-${scheme}.png`), clip: { x: g!.x - 200, y: g!.y - 70, width: 260, height: g!.height + 100 } });
        await page.mouse.move(10, 10);
        if (scheme === "dark") {
          if (screenshots && name === "chromium") {
            await plus.click();
            await page.getByRole("dialog", { name: "Comment + Go: Builder" }).getByRole("textbox", { name: "Comment" }).fill(REQUEST);
            await page.waitForTimeout(400); // The window's opening motion.
            await page.screenshot({ path: join(screenshots, `window-dark.png`) });
          }
          assert.deepEqual(errors, []); await page.close(); continue;
        }

        settle();
        await plus.click();
        const dialog = page.getByRole("dialog", { name: "Comment + Go: Builder" });
        const submit = dialog.getByRole("button", { name: "Comment + Go", exact: true });
        await dialog.getByRole("textbox", { name: "Comment" }).press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        // With no text, it says so, as every comment window does, and sends nothing.
        await dialog.getByText("A comment cannot be empty.", { exact: true }).waitFor();
        assert.equal(signals().length, 0, "⌘↩ with no text sends nothing");
        await dialog.getByRole("textbox", { name: "Comment" }).fill(REQUEST);
        if (screenshots) await page.waitForTimeout(400);
        if (screenshots) await page.screenshot({ path: join(screenshots, name === "chromium" ? "window-light.png" : `window-light-${name}.png`) });
        // ⌘↩ sends the press with the text as its request.
        await dialog.getByRole("textbox", { name: "Comment" }).press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        await dialog.waitFor({ state: "detached" });
        const shortcut = signals();
        assert.equal(shortcut.length, 1);
        const viaShortcut = carriedReview(shortcut[0]!.text) as Record<string, unknown>;
        assert.equal(Object.keys(viaShortcut)[0], "request");
        assert.equal(viaShortcut.request, REQUEST);
        // The button sends the same press.
        settle();
        await plus.click();
        await dialog.getByRole("textbox", { name: "Comment" }).fill(REQUEST);
        await submit.click();
        await dialog.waitFor({ state: "detached" });
        const clicked = signals();
        assert.equal(clicked.length, 1);
        assert.deepEqual(carriedReview(clicked[0]!.text), viaShortcut, "⌘↩ and the button send the same press");
        // The plain Go button presses as before, with no request.
        settle();
        await go.click();
        await page.waitForFunction(() => document.querySelector('.wm-turn-agent[data-state="underway"]'));
        const plain = signals();
        assert.equal(plain.length, 1);
        assert.equal((carriedReview(plain[0]!.text) as Record<string, unknown>).request, undefined);
        settle();
        // Escape closes the window without a press.
        await plus.click();
        await dialog.getByRole("textbox", { name: "Comment" }).fill("Never sent");
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.equal(signals().length, 0);
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally { await browser.close(); }
  }
  console.log("Go request passed in Chromium and WebKit: the «+» at the Go button's bottom right, growing on hover with its «Add note» tooltip, «Comment + Go» refuses blank text as every comment window does, ⌘↩ and the button send the same press with the request first, a plain press carries none, and Escape sends nothing.");
} finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
