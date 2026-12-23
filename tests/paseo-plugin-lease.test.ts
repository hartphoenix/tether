import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { TetherConnection } from "../integrations/paseo/server/connection";
import { connectTurnTransport } from "../integrations/paseo/server/turn-transport";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { setSystemTime(); for (const step of cleanup.splice(0).reverse()) await step(); });

async function service() {
  const root = await mkdtemp("/tmp/tether-plugin-lease-");
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const config = resolveConfig({ profile: "test", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  cleanup.push(() => daemon.stop());
  await daemon.ready;
  const credential = process.platform === "linux" ? { credentialPath: config.controlPath } : {};
  /** One plugin process: its connection, and the lease commands its Go adapter sends. */
  const plugin = async () => {
    const lifetime = new AbortController();
    cleanup.push(() => lifetime.abort());
    const tether = new TetherConnection(async () => ({ origin: daemon.origin, ...credential }), lifetime.signal, { hostId: async () => "host" });
    tether.start();
    const transport = await connectTurnTransport(tether, lifetime.signal);
    return { lifetime, tether, transport, lease: () => transport.command({ action: "lease", hostId: "host", instance: tether.instance }) as Promise<{ token: string }> };
  };
  return { daemon, plugin };
}
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

test("a stopping plugin releases its lease, so its replacement connects at once", async () => {
  const { plugin } = await service();
  const old = await plugin(), { token } = await old.lease();
  old.lifetime.abort();
  await old.transport.command({ action: "release", hostId: "host", token }, AbortSignal.timeout(1500));
  await (await plugin()).lease();
});

test("a replacement's stream doesn't keep a crashed plugin's lease alive", async () => {
  const { plugin } = await service();
  const old = await plugin();
  await old.lease();
  old.lifetime.abort();
  const next = await plugin();
  await expect(next.lease()).rejects.toThrow();
  later(46_000);
  await next.lease();
});

test("a plugin's own stream holds its lease past 45 seconds", async () => {
  const { daemon, plugin } = await service();
  const only = await plugin();
  await only.lease();
  later(46_000);
  expect(daemon.hostTurns.connected("local", "host")).toBe(true);
  await expect((await plugin()).lease()).rejects.toThrow();
});
