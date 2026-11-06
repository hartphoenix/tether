import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { legacyServiceOperation } from "../scripts/legacy-service-control";
import { buildMacServiceApp } from "../scripts/macos-service-app";

const label = "org.tether.source.service.fixture.agent";
test("legacy repair unregisters only an approved matching source service", () => {
  const calls: string[][] = [];
  expect(legacyServiceOperation(label, "unregister", (...args) => { calls.push(args); return args[1] === "status" ? 1 : 0; })).toBe(0);
  expect(calls).toEqual([[`${label}.plist`, "status", "org.tether.source.service.fixture"], [`${label}.plist`, "unregister", "org.tether.source.service.fixture"]]);
  for (const status of [2, -1, 4]) {
    const actions: string[] = [];
    expect(() => legacyServiceOperation(label, "unregister", (_name, action) => { actions.push(action); return status; })).toThrow();
    expect(actions).toEqual(["status"]);
  }
  for (const status of [0, 3]) expect(legacyServiceOperation(label, "unregister", () => status)).toBe(status);
  expect(() => legacyServiceOperation(label, "register", () => 1)).toThrow();
  expect(() => legacyServiceOperation("unrelated.agent", "unregister", () => 1)).toThrow();
  expect(() => legacyServiceOperation(label, "unregister", () => 1)).toThrow("did not complete");
});

test.skipIf(process.platform !== "darwin")("embedded Bun controls its own bundle without changing the registered executable or seal", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "tether-legacy-control-test-")));
  try {
    const app = join(directory, "tether.app");
    const executable = await buildMacServiceApp(app, process.execPath, "org.tether.source.service.fixture");
    const seal = join(app, "Contents/_CodeSignature/CodeResources");
    const before = Bun.hash(await readFile(executable)), resources = await readFile(seal, "utf8");
    const script = join(import.meta.dir, "../scripts/legacy-service-control.ts");
    const run = async (agent: string) => {
      const child = Bun.spawn([executable, "--no-env-file", script, agent, "status"], { stdout: "pipe", stderr: "pipe" });
      return { code: await child.exited, stdout: await new Response(child.stdout).text(), stderr: await new Response(child.stderr).text() };
    };
    const status = await run(label); // Missing plist; no service is registered by this check.
    expect(status.code).toBe(0);
    expect(status.stdout.trim()).toBe("3");
    const wrong = await run("org.tether.source.service.other.agent");
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain("bundle identity");
    expect(Bun.hash(await readFile(executable))).toBe(before);
    expect(await readFile(seal, "utf8")).toBe(resources);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);
