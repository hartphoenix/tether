import "./no-system-browser";
// The reader's connection panel, in real Chromium against a throwaway service in a fake home.
// Default: stand-in agent hosts (tests/fake-agent-hosts.ts). `--real`: the claude and codex on PATH, in the fake home.
// `--screenshots <dir>`: each panel state in Tether Light and Tether Dark.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { resolveConfig } from "../src/server/config";
import { startDaemon, type TetherDaemon } from "../src/server/server";
import { bundleDoctor, type BundleOptions } from "../src/cli/bundle";
import { writeGuide } from "../src/onboarding";
import { fakeAgentHosts } from "../tests/fake-agent-hosts";
import { macAccountCheck } from "../tests/mac-account";

for (const key of Object.keys(process.env)) if (/^(PASEO_|CMUX_|TETHER_|CLAUDE_|CODEX_)/.test(key)) delete process.env[key];
const real = process.argv.includes("--real");
const shots = process.argv.includes("--screenshots") ? process.argv[process.argv.indexOf("--screenshots") + 1]! : null;
const directory = await mkdtemp("/tmp/tether-agent-hosts-");
const home = join(directory, "home");
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), "Library", "Caches", "ms-playwright");
const config = resolveConfig({ profile: "agent-hosts-check", configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
const fake = real ? undefined : fakeAgentHosts(join(home, ".codex"));
const options: BundleOptions = { home, installRoot: null, hosts: async () => [], ...(fake ? { which: name => name, run: fake.run } : {}) };
let daemon: TetherDaemon | undefined;
let browser: Browser | undefined;
const errors: string[] = [];

try {
  await mkdir(home);
  process.env.HOME = home;
  daemon = await startDaemon({ ...macAccountCheck, config, keepAlive: true, agentHosts: options });
  const running = daemon;
  // An install from before the bundle: the guide is there, no agent host was connected.
  await writeGuide(config, join(import.meta.dir, ".."));
  const doctor = () => bundleDoctor(config, { ...options, port: running.port });
  const path = join(directory, "notes.md");
  await writeFile(path, "# Notes\n\nA paragraph.\n");
  const view = await running.launchView((await running.service.open(path)).documentId);
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(view.url);
  await page.locator(".ProseMirror").waitFor();
  await page.locator("#note").click();
  const trigger = page.getByRole("button", { name: "Agent connections" });
  const panel = page.getByRole("dialog", { name: "Agent connections" });
  const row = (host: string) => panel.locator(`[data-host="${host}"]`);
  const open = async () => {
    if (await panel.isVisible()) await trigger.click();
    await trigger.click();
    await panel.locator(".wm-agent-host, .wm-agent-hosts-note:not(:has-text('Checking'))").first().waitFor();
  };
  const theme = (page: Page, value: string) => page.evaluate(async theme => {
    const response = await fetch(new URL("api/preferences", location.href), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }) });
    if (!response.ok) throw new Error(await response.text());
  }, value);
  const shoot = async (name: string) => {
    if (!shots) return;
    await mkdir(shots, { recursive: true });
    for (const [suffix, value] of [["light", "tether"], ["dark", "tether-dark"]] as const) {
      await theme(page, value);
      await page.waitForFunction(value => document.documentElement.dataset.wmTheme === value, value);
      await page.waitForTimeout(300);
      await open();
      const box = (await panel.boundingBox())!;
      await page.screenshot({ path: join(shots, `${name}-${suffix}.png`), clip: { x: box.x - 330, y: 0, width: box.width + 346, height: box.y + box.height + 16 } });
    }
  };

  // Both hosts found, neither installed: the plug carries a dot, and each host offers one control.
  await open();
  assert.equal(await row("claude").getAttribute("data-state"), "available");
  assert.equal(await row("codex").getAttribute("data-state"), "available");
  assert(await page.locator(".wm-agent-hosts.needs-attention").count(), "the plug shows no attention dot");
  await shoot("available");

  // A request from another origin is refused, and changes nothing.
  const foreign = await fetch(new URL("api/agent-hosts", view.url), { method: "POST", headers: { origin: "https://elsewhere.example", "content-type": "application/json" }, body: '{"host":"claude"}' });
  assert.equal(foreign.status, 403);
  assert.equal(await Bun.file(join(config.configDir, "harness-plugins.json")).exists(), false, "a foreign request changed the receipt");

  // One click: Claude Code is set up and waits for a new session; Codex is untouched.
  await open();
  await row("claude").getByRole("button", { name: "Connect" }).click();
  await row("claude").and(panel.locator('[data-state="set_up"]')).waitFor({ timeout: 120_000 });
  assert.equal(await row("codex").getAttribute("data-state"), "available");
  assert((await row("claude").textContent())!.includes("A session that was already open, including one that ran this setup, doesn't have them: start a new one."));
  assert.deepEqual((await doctor()).differences.filter(item => !item.part.startsWith("codex_")), [], "doctor reports a difference in Claude Code");
  if (fake) assert.equal(fake.state.codex.installed, false);
  await shoot("waiting");

  // One MCP initialize from Claude Code moves it to connected.
  const initialize = await fetch(`${running.origin}/mcp?host=claude`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  assert(initialize.ok);
  await Bun.sleep(200);
  await open();
  await row("claude").and(panel.locator('[data-state="connected"]')).waitFor();
  assert.match((await row("claude").textContent())!, /Reached Tether just now/);

  await row("codex").getByRole("button", { name: "Connect" }).click();
  await row("codex").and(panel.locator('[data-state="set_up"]')).waitFor({ timeout: 120_000 });
  assert.deepEqual((await doctor()).differences, [], "doctor reports a difference after both hosts were connected");
  assert.equal(await page.locator(".wm-agent-hosts.needs-attention").count(), 0, "the dot stayed after both hosts were connected");
  await shoot("connected");

  // A host Tether was installed into, whose plugin the user turned off: doctor's words, and no control.
  if (fake) {
    fake.state.codex.enabled = false;
    await open();
    await row("codex").and(panel.locator('[data-state="differs"]')).waitFor();
    assert.equal(await row("codex").getByRole("button").count(), 0);
    // Under its own heading, the host's line drops doctor's «Codex:» prefix.
    assert.match((await row("codex").textContent())!, /CodexThe Tether plugin is turned off\. Run tether setup to fix it\./);
    await shoot("differs");
  }
  assert.deepEqual(errors, []);
  console.log(`Connection panel check passed${real ? " with the real claude and codex" : ""}: available, refused from another origin, set up and waiting, connected after one initialize, doctor with no difference${fake ? ", a turned-off plugin named without a control" : ""}.`);
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
