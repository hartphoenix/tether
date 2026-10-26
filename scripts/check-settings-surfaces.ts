import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, webkit, type Page } from "playwright";
import { startSettingsStage } from "./settings-stage";

// Bun 1.3.9 can terminate WebKit during GC after Chromium has closed, even on
// a trivial page. Give each engine its own runtime.
const engineName = process.argv.find(arg => arg.startsWith("--engine="))?.slice(9);
if (!engineName) {
  for (const name of ["chromium", "webkit"]) {
    const child = Bun.spawn([process.execPath, import.meta.path, `--engine=${name}`], {
      stdout: "inherit", stderr: "inherit", timeout: 120_000, killSignal: "SIGKILL",
    });
    assert.equal(await child.exited, 0, `${name}: settings surfaces failed (120s process deadline; signal ${child.signalCode ?? "none"})`);
  }
  process.exit(0);
}
assert(["chromium", "webkit"].includes(engineName), `Unknown settings surface engine: ${engineName}`);

// Playwright's action timeout does not cover all protocol calls or browser.close().
// Keep a host-side deadline too, including the active fixture in its error.
async function bounded<T>(label: () => string, action: () => Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([action(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label()}: timed out after ${timeout}ms`)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

const directory = await mkdtemp(join(tmpdir(), "tether-settings-surfaces-"));
const stage = await bounded(() => `${engineName}: stage startup`, () => startSettingsStage({ port: 0, feedbackFile: join(directory, "feedback.json") }), 30_000);
const output = process.env.TETHER_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
async function field(page: Page, selector: string) {
  const values = await page.locator(selector).evaluate(node => {
    const style = getComputedStyle(node);
    const sample = document.createElement("span"); sample.style.background = "var(--tether-bg)"; document.body.append(sample);
    const ground = getComputedStyle(sample).backgroundColor; sample.remove();
    return { background: style.backgroundColor, ground, radius: style.borderRadius, arrowSpace: node.tagName !== "SELECT" || parseFloat(style.paddingRight) >= 30 * Number(style.getPropertyValue("--wm-ui-scale") || 1) - .1 };
  });
  assert.equal(values.background, values.ground, `${selector}: field ground`);
  assert.equal(values.radius, "7px", `${selector}: shared field radius`);
  assert(values.arrowSpace, `${selector}: reserve space for the dropdown arrow`);
}
const engine = engineName === "chromium" ? chromium : webkit;
try {
  const browser = await engine.launch({ timeout: 10_000 });
  let failure: unknown;
  try {
    for (const theme of ["tether", "tether-dark", "paseo-midnight", "custom"]) {
      let surface = "page startup";
      await bounded(() => `${engineName}/${theme}/${surface}`, async () => {
        // Each palette is an independent fixture; no prior page's unload requests overlap it.
        const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
        page.setDefaultTimeout(10_000);
        page.setDefaultNavigationTimeout(15_000);
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(`${stage.url}/fresh/settings/?theme=${theme}`);
        // Exercise collection while browser pipes are live; this exposed the mixed-engine failure.
        Bun.gc(true);
        await page.getByRole("button", { name: "Set up Tether Fly", exact: true }).waitFor();
        surface = "settings";
        await field(page, "#retention-mode"); await field(page, "#retention-days");
        const capture = async (name: string) => { if (output && engine === chromium) await page.screenshot({ path: join(output, `${theme}-${name}.png`), fullPage: name === "settings" }); };
        await capture("settings");
        const show = async (name: string) => { surface = name; await page.getByLabel("Stage surface", { exact: true }).selectOption(name); };
        await show("theme-maker");
        await field(page, '.wm-theme-maker input[aria-label="Theme name"]');
        await field(page, '.wm-theme-maker select[aria-label="Based on"]');
        assert.equal(await page.getByLabel("Based on", { exact: true }).inputValue(), theme === "custom" ? "custom-stage" : theme);
        await capture("theme-maker");
        await page.getByRole("textbox", { name: "Theme name", exact: true }).fill("Changed theme");
        await page.locator(".wm-theme-maker").getByRole("button", { name: "Cancel", exact: true }).click();
        await page.getByRole("dialog", { name: "Discard changes?" }).waitFor();
        await page.getByRole("button", { name: "Keep editing", exact: true }).click();
        assert(await page.locator(".wm-theme-maker").isVisible());
        await page.locator(".wm-theme-maker").getByRole("button", { name: "Cancel", exact: true }).click();
        await page.getByRole("button", { name: "Discard", exact: true }).click();
        for (const [surface, text] of [["update", "Tether update available"], ["installing", "Installing Tether update"], ["failed", "The last Tether update failed"], ["reconnect", "Disconnected:"], ["draft", "Recovered unsaved draft."], ["conflict", "This file changed elsewhere"], ["draft-conflict", "Recovered draft: the file changed"]]) {
          await show(surface!);
          await page.locator("#stage-preview").getByText(text!, { exact: false }).waitFor();
          await capture(surface!);
          if (surface === "draft") {
            await page.waitForFunction(() => document.querySelector("#stage-preview #notice")?.textContent === "", {}, { timeout: 5500 });
          }
          if (surface === "reconnect" && theme === "tether") {
            await page.waitForTimeout(4100);
            assert.match(await page.locator("#stage-preview #notice").textContent() ?? "", /^Disconnected:/, "Reconnect notice must persist beyond the default notice deadline");
          }
          if (surface === "update") {
            await page.getByRole("button", { name: "Dismiss", exact: true }).click();
            await page.waitForFunction(() => document.querySelector("#stage-preview > aside:last-child")?.hasAttribute("hidden"));
            await page.getByRole("button", { name: "Show surface", exact: true }).click();
            await page.getByRole("button", { name: "Install", exact: true }).click();
            await page.getByText("Installing Tether update…", { exact: true }).waitFor();
          }
          if (surface!.includes("conflict")) {
            assert.equal(await page.locator("#conflict.is-review").count(), 0);
            assert.equal(await page.locator("#conflict .wm-review-actions").isVisible(), false);
            await page.getByRole("button", { name: "Reload disk", exact: true }).click();
            assert.equal(await page.locator("#conflict").isVisible(), false);
            await page.getByText("Simulated disk reload.", { exact: true }).waitFor();
          }
        }
        await show("relaunch");
        const relaunch = page.getByRole("dialog", { name: "Reconnect Tether to cmux" });
        await relaunch.waitFor(); await capture("relaunch");
        await relaunch.getByRole("button", { name: "Close", exact: true }).click();
        await show("move");
        await page.getByLabel("Destination path", { exact: true }).waitFor();
        await field(page, '.wm-move-dialog input'); await capture("move-dialog");
        await page.getByLabel("Destination path", { exact: true }).fill("/notes/new-name.md");
        await page.getByRole("button", { name: "Move", exact: true }).click();
        await page.getByText("Simulated move to /notes/new-name.md", { exact: true }).waitFor();
        await show("settings");
        surface = "Fly setup";
        await page.getByRole("button", { name: "Set up Tether Fly", exact: true }).click();
        await field(page, '#fly-settings select'); await capture("fly-settings");
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        assert.deepEqual(errors, []);
        surface = "page cleanup";
        await page.close();
      }, 45_000).catch(error => { throw new Error(`${engineName}/${theme}/${surface}: surface check failed`, { cause: error }); });
    }
    console.log(`${engine.name()}: four themes, shared fields, theme discard confirmation, update states, relaunch, reconnect/draft/conflict banners, move dialog and Fly setup passed.`);
  } catch (error) { failure = error; throw error; }
  finally {
    try { await bounded(() => `${engineName}: browser cleanup`, () => browser.close(), 5_000); }
    catch (error) {
      if (failure) throw new AggregateError([failure, error], `${engineName}: surface check and browser cleanup failed`);
      throw error;
    }
  }
} finally { await stage.close(); await rm(directory, { recursive: true, force: true }); }
