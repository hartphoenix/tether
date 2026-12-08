import { afterEach, expect, test } from "bun:test";
import { PASEO_PLUGIN_VERSION } from "../integrations/paseo/shared/plugin-version";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { readDiscovery, resolveConfig } from "../src/server/config";
import { controlLaunch, controlRecentsLaunch } from "../src/server/lifecycle";
import { runCli } from "../src/cli/main";

// D removes, on macOS only, the launch ticket, the control token and the never-expiring expiresAt.
// Linux has no account check, so it keeps its ticket, cookie and token. Each daemon here declares its platform.
const directories: string[] = [], daemons: TetherDaemon[] = [];
afterEach(async () => { for (const daemon of daemons.splice(0)) await daemon.stop(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function service(status: "checked" | "not_applicable") {
  const directory = await realpath(await mkdtemp("/tmp/tether-credentials-")); directories.push(directory);
  const path = join(directory, "doc.md"); await writeFile(path, "# Credentials\n");
  const config = resolveConfig({ profile: "credentials", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, accountCheck: { status }, connectionOwnerReader: { owner: () => ({ uid: process.getuid!(), pid: process.pid }) }, web: () => new Response("reader") });
  daemons.push(daemon); await daemon.ready;
  return { config, daemon, path };
}

test("macOS: no control token, no launch ticket and no expiresAt", async () => {
  const { config, daemon, path } = await service("checked");
  expect(await Bun.file(config.controlPath).exists()).toBe(false);
  expect(await readDiscovery(config)).not.toHaveProperty("controlToken");
  const reader = await controlLaunch(config, path);
  expect(reader).not.toHaveProperty("expiresAt"); expect(reader).not.toHaveProperty("ticket");
  expect(new URL(reader.url).pathname).toMatch(/^\/s\/[^/]+\/$/);
  const folio = await controlRecentsLaunch(config);
  expect(folio).not.toHaveProperty("expiresAt"); expect(new URL(folio.url).pathname).toMatch(/^\/r\/[^/]+\/$/);
  for (const route of ["/launch?ticket=x", "/recents/launch?ticket=x"]) expect((await fetch(daemon.origin + route, { redirect: "manual" })).status).toBe(404);
  expect((await fetch(`${daemon.origin}/control/status`)).status).toBe(200);
  const connection = await runCli(["paseo", "turn-connection"], { config, env: { ...process.env, TETHER_PASEO_PLUGIN: PASEO_PLUGIN_VERSION } });
  expect(connection.response).toMatchObject({ ok: true, data: { origin: daemon.origin } });
  expect((connection.response as { data: object }).data).not.toHaveProperty("credentialPath");
});

test("Linux: the control token, the launch ticket and its expiry stay", async () => {
  const { config, daemon, path } = await service("not_applicable");
  expect(await Bun.file(config.controlPath).exists()).toBe(true);
  expect(await readDiscovery(config)).toMatchObject({ controlToken: true });
  expect((await fetch(`${daemon.origin}/control/status`)).status).toBe(403);
  const reader = await controlLaunch(config, path);
  expect(reader.expiresAt).toBeGreaterThan(Date.now());
  expect(new URL(reader.url).pathname).toBe("/launch");
  const redeemed = await fetch(reader.url, { redirect: "manual" });
  expect(redeemed.status).toBe(302); expect(redeemed.headers.get("set-cookie")).toContain("tether_session=");
  expect((await fetch(new URL("api/bootstrap", new URL(redeemed.headers.get("location")!, daemon.origin)))).status).toBe(401);
  expect((await controlRecentsLaunch(config)).expiresAt).toBeGreaterThan(Date.now());
  const connection = await runCli(["paseo", "turn-connection"], { config, env: { ...process.env, TETHER_PASEO_PLUGIN: PASEO_PLUGIN_VERSION } });
  expect(connection.response).toMatchObject({ ok: true, data: { origin: daemon.origin, credentialPath: config.controlPath } });
});

test("an older Paseo plugin is told to reload on the two commands whose contract changed", async () => {
  const { config } = await service("checked");
  const reload = "Reload the Tether plugin in Paseo; it is older than this Tether.";
  for (const args of [["paseo", "turn-connection"], ["folio", "--url", "--host", "paseo"]]) {
    const older = await runCli(args, { config, env: { ...process.env, TETHER_PASEO_PLUGIN: undefined } });
    expect(older.response).toMatchObject({ ok: false, error: { code: "usage", message: reload } });
    const current = await runCli(args, { config, env: { ...process.env, TETHER_PASEO_PLUGIN: PASEO_PLUGIN_VERSION } });
    expect(current.response).toMatchObject({ ok: true });
  }
});
