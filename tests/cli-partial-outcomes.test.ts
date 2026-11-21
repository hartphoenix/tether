import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import type { HostAdapter } from "../src/hosts/host-adapter";
import { macAccountCheck } from "./mac-account";

// Establish actual committed state before checking the reporting contract. Setup opens nothing, so only open can fail this way.
describe("open failure after completed work", () => {
  const command = "open";
  let root: string;
  let daemon: TetherDaemon;
  let result: Awaited<ReturnType<typeof runCli>>;
  let path = "";
  let ticketUrl: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp("/tmp/tether-partial-outcome-"));
    const config = resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
    daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600_000, web: () => new Response("test") });
    await daemon.ready;
    path = join(root, "document.md");
    await writeFile(path, "# Partial outcome fixture\n");
    const host: HostAdapter = {
      id: "browser",
      detect: async () => true,
      capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: false }),
      openView: async request => {
        ticketUrl = request.url;
        throw Object.assign(new Error("Injected host placement failure"), { code: "placement_failed" });
      },
      openExternal: async () => {},
    };
    await writeFile(join(config.runtimeDir, "listener.json"), JSON.stringify({port: daemon.port}));
    result = await runCli(["open", path], { config, host });
    // Establish that the intended failure boundary was reached.
    expect(result).toMatchObject({ exitCode: 1, response: { ok: false, error: { code: "placement_failed" } } });
    const listing = await runCli(["folio", "list"], { config });
    expect(listing.response.ok).toBe(true);
    if (!listing.response.ok) throw new Error("Fixture registry could not be inspected");
    const files = (listing.response.data as { files: Array<{ path: string }> }).files;
    expect(files.some(file => file.path === path)).toBe(true);
  });

  afterAll(async () => {
    await daemon?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("placement failure cancels the unused launch credential", async () => {
    expect((await fetch(new URL("api/bootstrap", ticketUrl))).status).toBe(401);
    expect(JSON.stringify(result.response)).not.toContain(ticketUrl);
  });

  test("reports the original command and committed effect despite placement failure", () => {
    expect(result.response).toMatchObject({ command, ok: false, error: { details: { outcome: "partially_applied" } } });
    expect(JSON.stringify(result.response)).toContain(path);
  });
});
