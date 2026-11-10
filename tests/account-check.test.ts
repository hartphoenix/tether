import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkAccounts, parseAccounts } from "../src/server/account-check";
import { resolveConfig } from "../src/server/config";
import { statusDaemon } from "../src/server/lifecycle";
import { startDaemon, type TetherDaemon } from "../src/server/server";

test("parses dscl output into human accounts only", () => {
  const output = [
    "_mbsetupuser 248",
    "daemon 1",
    "guest 201",
    "nobody -2",
    "rhhart 501",
    "root 0",
    "second 502",
    "",
  ].join("\n");
  expect(parseAccounts(output)).toEqual([{ name: "rhhart", uid: 501 }, { name: "second", uid: 502 }]);
});

test("one account checks nothing further; two accounts set the several flag", async () => {
  const one = await checkAccounts({ platform: "darwin", list: async () => [{ name: "rhhart", uid: 501 }] });
  expect(one).toEqual({ status: "checked", accounts: [{ name: "rhhart", uid: 501 }], several: false });
  const two = await checkAccounts({ platform: "darwin", list: async () => [{ name: "rhhart", uid: 501 }, { name: "second", uid: 502 }] });
  expect(two.several).toBe(true);
  expect(two.accounts).toHaveLength(2);
});

test("non-macOS platforms run no enumeration", async () => {
  let listed = false;
  const result = await checkAccounts({ platform: "linux", list: async () => { listed = true; return []; } });
  expect(result).toEqual({ status: "not_applicable", accounts: [], several: false });
  expect(listed).toBe(false);
});

test("an unreadable account list is reported as unavailable", async () => {
  const result = await checkAccounts({ platform: "darwin", list: async () => { throw new Error("dscl failed"); } });
  expect(result).toEqual({ status: "unavailable", accounts: [], several: false });
});

test("the startup result reaches /control/status and doctor's daemon status", async () => {
  const dir = await mkdtemp("/tmp/tether-accounts-");
  let daemon: TetherDaemon | undefined;
  try {
    const config = resolveConfig({ profile: "test", runtimeDir: join(dir, "runtime"), configDir: join(dir, "config") });
    const accountCheck = { status: "checked" as const, accounts: [{ name: "rhhart", uid: 501 }, { name: "second", uid: 502 }], several: true };
    daemon = await startDaemon({ config, accountCheck, connectionOwnerReader: { owner: () => process.getuid?.() }, web: () => new Response("reader") });
    expect((await statusDaemon(config)).accountCheck).toEqual(accountCheck);
  } finally {
    await daemon?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
