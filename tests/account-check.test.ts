import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkAccounts } from "../src/server/account-check";
import { resolveConfig } from "../src/server/config";
import { statusDaemon } from "../src/server/lifecycle";
import { createDaemon, startDaemon, type TetherDaemon } from "../src/server/server";

test("macOS activates ownership checks without enumerating accounts", () => {
  expect(checkAccounts({ platform: "darwin" })).toEqual({ status: "checked" });
});

test("other platforms report the macOS owner check as not applicable", () => {
  expect(checkAccounts({ platform: "linux" })).toEqual({ status: "not_applicable" });
});

test("the startup result reaches /control/status and doctor's daemon status", async () => {
  const dir = await mkdtemp("/tmp/tether-accounts-");
  let daemon: TetherDaemon | undefined;
  try {
    const config = resolveConfig({ profile: "test", runtimeDir: join(dir, "runtime"), configDir: join(dir, "config") });
    const accountCheck = checkAccounts({ platform: "darwin" });
    daemon = await startDaemon({ config, accountCheck, connectionOwnerReader: { owner: () => ({ uid: process.getuid!(), pid: process.pid }) }, web: () => new Response("reader") });
    expect((await statusDaemon(config)).accountCheck).toEqual(accountCheck);
  } finally {
    await daemon?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});


test.skipIf(process.platform !== "darwin")("embedded macOS daemons check ownership by default", async () => {
  const dir = await mkdtemp("/tmp/tether-owner-default-");
  const daemon = createDaemon({
    config: resolveConfig({ profile: "test", runtimeDir: join(dir, "runtime"), configDir: join(dir, "config") }),
    connectionOwnerReader: { owner: () => undefined },
  });
  try {
    await daemon.ready;
    expect((await fetch(`${daemon.origin}/health`)).status).toBe(403);
    expect((await daemon.server.fetch(new Request(`${daemon.origin}/health`))).status).toBe(403);
  } finally { await daemon.stop(); await rm(dir, { recursive: true, force: true }); }
});
