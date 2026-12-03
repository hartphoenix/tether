import "./no-system-browser";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { controlRecentsLaunch } from "../src/server/lifecycle";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { createWebBundleResponder } from "../src/web/bundle";
import { LOST_FILE_LABEL } from "../src/web/folio-row";
import { openReader } from "../tests/reader-launch";
import { macAccountCheck } from "../tests/mac-account";

// A file renamed outside Tether shows the lost-file mark in the Folio as soon as the Folio is opened or
// reloaded. One click on the row lists
// candidates, best first; one click on a candidate relinks. Until that click nothing relinks. After it
// the document's view, Go registration and conversation follow, and a save aimed before the relink is
// refused. Set TETHER_RELINK_SCREENSHOTS to a folder to keep light and dark screenshots.
for (const key of Object.keys(process.env)) if (/^(PASEO_|CMUX_|TETHER_(?!SUPPRESS_BROWSER$))/.test(key) && key !== "TETHER_RELINK_SCREENSHOTS") delete process.env[key];
process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");
const screenshots = process.env.TETHER_RELINK_SCREENSHOTS;

const directory = await realpath(await mkdtemp("/tmp/tether-folio-relink-"));
const body = "# Launch plan\n\nShip the reader first.\nThen the Folio.\nKeep the store converted once.\nAsk Hart before publishing.\n";
let daemon: TetherDaemon | undefined, browser: Browser | undefined;
try {
  const config = resolveConfig({ profile: "folio-relink", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  daemon = createDaemon({ ...macAccountCheck, config, web: await createWebBundleResponder(), startupGraceMs: 600_000, opener: async () => {} });
  await daemon.ready;
  const notes = join(directory, "notes"), original = join(notes, "plan.md"), renamed = join(notes, "launch-plan.md");
  await mkdir(join(notes, "old"), { recursive: true });
  await writeFile(original, body);
  // Same name, partly the same text; and an unrelated file, which is not offered.
  await writeFile(join(notes, "old", "plan.md"), "# Launch plan\n\nShip the reader first.\nThen the phone.\n");
  await writeFile(join(notes, "groceries.md"), "# Groceries\n\nApples.\nBread.\n");

  const opened = await daemon.service.open(original);
  await daemon.service.read(opened.documentId);
  const noteBody = join(directory, "note.txt");
  await writeFile(noteBody, "Which reader?\n");
  assert.equal((await runCli(["note", original, "--name", "human", "--quote", "Ship the reader first.", "--body-file", noteBody], { config, env: {} })).exitCode, 0);
  daemon.hostTurns.lease("local", "host", "relink-check");
  assert.equal((await runCli(["add", original, "--name", "Reviewer"], { config, env: { PASEO_AGENT_ID: "agent-relink", TETHER_PASEO_HOST_ID: "host" } })).exitCode, 0);
  const view = await openReader(daemon, opened.documentId);
  const api = (path: string, init: RequestInit = {}) => fetch(new URL(path, view.base), { ...init, headers: { cookie: view.cookie, origin: daemon!.origin, "content-type": "application/json", ...init.headers } });
  const before = await (await api("api/file")).json() as { bodyRevision: string; locationVersion: number };
  const agents = async () => (await (await api("api/turns")).json() as { agents: Array<{ agentId: string }> }).agents.map(agent => agent.agentId);
  const registered = await agents();
  assert.equal(registered.length, 1);

  // As a user meets it: the Folio was open before the rename, and nothing else lists the Folio before
  // the page is reloaded. The reload shows the mark at once, not at the next 30 s refresh.
  browser = await chromium.launch();
  const folioUrl = (await controlRecentsLaunch(config)).url;
  const earlier = await browser.newPage();
  await earlier.goto(folioUrl);
  await earlier.locator(".file", { hasText: "Launch plan" }).waitFor();
  await rename(original, renamed);
  await earlier.reload();
  await earlier.locator(".file.lost").waitFor({ timeout: 5_000 });
  await earlier.close();

  const record = async () => {
    const listed = await runCli(["folio", "list", "--view", "all"], { config });
    const files = (listed.response as { data: { files: Array<{ id: string; path: string; locationVersion: number; missing: boolean }> } }).data.files;
    return files.find(file => file.id === opened.documentId)!;
  };
  for (const theme of ["tether", "tether-dark"] as const) {
    const page = await (await browser.newContext({ viewport: { width: 560, height: 460 } })).newPage();
    page.setDefaultTimeout(15_000);
    assert((await api("api/preferences", { method: "PUT", body: JSON.stringify({ theme }) })).ok, "Theme save failed");
    await page.goto(folioUrl);
    const row = page.locator(".file.lost");
    await row.waitFor();
    assert.equal(await row.getByRole("img", { name: LOST_FILE_LABEL }).count(), 1, "The lost row carries its mark");
    if (screenshots) await page.screenshot({ path: join(screenshots, `mark-${theme}.png`) });
    await row.click();
    const candidates = page.locator("#relink-candidates .relink-candidate");
    await candidates.first().waitFor();
    assert.deepEqual(await candidates.locator(".name").allTextContents(), ["launch-plan.md", "plan.md"], "Candidates, best first; the unrelated file is not offered");
    assert.equal(await candidates.first().getByRole("img").getAttribute("aria-label"), "Same content");
    assert.match(await candidates.nth(1).getByRole("img").getAttribute("aria-label") ?? "", /^\d+% match$/);
    assert(await candidates.first().evaluate(node => node === document.activeElement), "The best candidate takes focus");
    if (screenshots) await page.screenshot({ path: join(screenshots, `relink-list-${theme}.png`) });
    // Listing candidates relinks nothing; closing the list leaves the record where it was.
    await page.getByRole("button", { name: "Close", exact: true }).click();
    assert.equal((await record()).path, original);
    assert.equal((await record()).locationVersion, before.locationVersion);
    if (theme === "tether") { await page.close(); continue; }

    await row.click();
    await candidates.first().click();
    await page.locator(".file.lost").waitFor({ state: "detached" });
    const relinked = await record();
    assert.equal(relinked.path, renamed, "One click on the best candidate relinks");
    assert.equal(relinked.locationVersion, before.locationVersion + 1);
    await page.close();
  }

  // The view, the Go registration and the conversation follow the document's ID to the new file.
  const after = await (await api("api/file")).json() as { path: string; bodyRevision: string; locationVersion: number };
  assert.equal(after.path, renamed);
  assert.equal(after.bodyRevision, before.bodyRevision);
  assert.deepEqual(await agents(), registered);
  const threads = await runCli(["review", renamed, "--name", "assistant"], { config, env: {} });
  assert.equal(threads.exitCode, 0);
  assert.match(JSON.stringify(threads.response), /Which reader\?/);

  // A save aimed before the relink is refused and writes nothing; one aimed after it lands.
  const stale = await api("api/file", { method: "PUT", body: JSON.stringify({ content: body + "Stale edit.\n", expectedBodyRevision: before.bodyRevision, expectedLocationVersion: before.locationVersion }) });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { error: { code: string } }).error.code, "stale_location");
  assert.equal(await readFile(renamed, "utf8"), body);
  const current = await api("api/file", { method: "PUT", body: JSON.stringify({ content: body + "Current edit.\n", expectedBodyRevision: after.bodyRevision, expectedLocationVersion: after.locationVersion }) });
  assert.equal(current.status, 200);
  assert.equal(await readFile(renamed, "utf8"), body + "Current edit.\n");
} finally {
  await browser?.close();
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
}
console.log("Folio relink: a renamed file is marked, its candidates list best first, one click relinks, and its view, Go and conversation follow; an older save is refused.");
