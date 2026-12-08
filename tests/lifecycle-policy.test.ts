import { tetherCommand } from "../src/server/command";
import { PASEO_PLUGIN_VERSION } from "../integrations/paseo/shared/plugin-version";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { prepareConfig, resolveConfig } from "../src/server/config";
import { createDaemon } from "../src/server/server";
import { controlRequest, ensureDaemon, statusDaemon, stopDaemon } from "../src/server/lifecycle";
import { clearDeliberateStop, deliberatelyStopped, setDeliberateStop } from "../src/server/start-policy";
import { runCli } from "../src/cli/main";

test("deliberate quit persists across discovery and background reconnects; explicit start and login reset policy", async () => {
  const root = await mkdtemp("/tmp/tether-stop-policy-");
  const config = resolveConfig({ profile: "policy", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  await prepareConfig(config);
  let daemon = createDaemon({ config }); await daemon.ready;
  try {
    await stopDaemon(config, { deliberate: true }); await daemon.closed;
    expect(await deliberatelyStopped(config)).toBe(true);
    expect(await statusDaemon(config)).toMatchObject({ running: false });
    let starts = 0;
    await expect(ensureDaemon({ config, automatic: true, spawn: () => { starts++; } })).rejects.toMatchObject({ code: "daemon_stopped" });
    for (const args of [["paseo", "wait", "--timeout", "0"], ["paseo", "turn-connection"]]) {
      expect((await runCli(args, { config, env: { ...process.env, TETHER_PASEO_PLUGIN: PASEO_PLUGIN_VERSION } })).response).toMatchObject({ ok: false, error: { code: "daemon_stopped" } });
    }
    expect(starts).toBe(0); expect(await deliberatelyStopped(config)).toBe(true);
    // The explicit-start lane clears policy, including when a successor already runs.
    daemon = createDaemon({ config }); await daemon.ready;
    await ensureDaemon({ config }); expect(await deliberatelyStopped(config)).toBe(false);
    await stopDaemon(config, { deliberate: true }); await daemon.closed;
    await clearDeliberateStop(config); // Same transition used by loginStart under startup exclusion.
    expect(await deliberatelyStopped(config)).toBe(false);
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
});

test("non-deliberate control stop and takeover do not persist user intent", async () => {
  const root = await mkdtemp("/tmp/tether-stop-gap-");
  const config = resolveConfig({ configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  const daemon = createDaemon({ config }); await daemon.ready;
  try {
    await controlRequest(config, "/control/stop", { deliberate: false }, { start: false });
    await daemon.closed;
    expect(await deliberatelyStopped(config)).toBe(false);
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
});

test("an automatic start never recreates a missing profile; an explicit start creates it", async () => {
  const root = await mkdtemp("/tmp/tether-missing-profile-");
  const config = resolveConfig({ profile: "missing", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  let daemon: ReturnType<typeof createDaemon> | undefined;
  try {
    let starts = 0;
    await expect(ensureDaemon({ config, automatic: true, spawn: () => { starts++; } })).rejects.toMatchObject({ code: "profile_missing" });
    expect((await runCli(["paseo", "wait", "--timeout", "0"], { config, env: { ...process.env, TETHER_PASEO_PLUGIN: PASEO_PLUGIN_VERSION } })).response).toMatchObject({ ok: false, error: { code: "profile_missing" } });
    expect(starts).toBe(0);
    expect(existsSync(config.configDir)).toBe(false);
    expect(existsSync(config.runtimeDir)).toBe(false);
    await ensureDaemon({ config, spawn: async () => { daemon = createDaemon({ config }); await daemon.ready; } });
    expect(existsSync(config.configDir)).toBe(true);
  } finally { await daemon?.stop(); await rm(root, { recursive: true, force: true }); }
});

test("a start refused because its store's conversion failed leaves a quit in place; other failed starts still clear it", async () => {
  const root = await mkdtemp("/tmp/tether-conversion-quit-");
  const config = resolveConfig({ profile: "conversion", configDir: join(root, "config"), runtimeDir: join(root, "runtime") });
  try {
    await prepareConfig(config);
    // A store from before the rebuild, with a table no release made: its conversion at the start fails.
    const db = new Database(join(config.configDir, "tether.sqlite"), { create: true });
    db.exec("CREATE TABLE documents (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE); CREATE TABLE mystery (x)"); db.close();
    await setDeliberateStop(config);
    await expect(ensureDaemon({ config })).rejects.toMatchObject({ code: "store_needs_conversion" });
    expect(await deliberatelyStopped(config)).toBe(true);
    await expect(ensureDaemon({ config, automatic: true })).rejects.toMatchObject({ code: "daemon_stopped", message: `Tether is stopped. Start it with ${tetherCommand("daemon start")}. If its login item is on, it also starts again by itself when you next log in.` });
    // Without a quit, the refused start leaves none.
    await clearDeliberateStop(config);
    await expect(ensureDaemon({ config })).rejects.toMatchObject({ code: "store_needs_conversion" });
    expect(await deliberatelyStopped(config)).toBe(false);
    await setDeliberateStop(config);
    await expect(ensureDaemon({ config, spawn: () => {}, waitAttempts: 1 })).rejects.toMatchObject({ code: "daemon_start_timeout" });
    expect(await deliberatelyStopped(config)).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
