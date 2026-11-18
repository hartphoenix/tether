import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { prepareConfig, resolveConfig } from "../src/server/config";
import { createDaemon } from "../src/server/server";
import { controlRequest, ensureDaemon, statusDaemon, stopDaemon } from "../src/server/lifecycle";
import { clearDeliberateStop, deliberatelyStopped } from "../src/server/start-policy";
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
      expect((await runCli(args, { config, env: { ...process.env, TETHER_PASEO_PLUGIN: "2" } })).response).toMatchObject({ ok: false, error: { code: "daemon_stopped" } });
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
