import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { runCli } from "../src/cli/main";
import { controlRequest } from "../src/server/lifecycle";

test("chat CLI uses its owning daemon, refuses foreign origins, and survives daemon restart", async () => {
  const root = await mkdtemp("/tmp/tether-chat-service-v1-");
  const config = resolveConfig({ profile: "test", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  let daemon = createDaemon({ config, startupGraceMs: 600_000 }); await daemon.ready;
  try {
    const input = { host: "fixture-host", agent: "fixture-agent", operation: { kind: "save", draft: { id: "draft", quote: "quoted", feedback: "" } } };
    const file = join(root, "request.json"); await writeFile(file, JSON.stringify(input));
    const denied = await fetch(`${daemon.origin}/control/chat`, { method: "POST", headers: { origin: "https://unrelated.invalid", "content-type": "application/json" }, body: JSON.stringify(input) });
    expect(denied.status).toBe(403);
    const result = await runCli(["paseo", "chat", file], { config });
    expect(result.response.ok).toBe(true);
    await daemon.stop(); daemon = createDaemon({ config, startupGraceMs: 600_000 }); await daemon.ready;
    const recovered = await controlRequest<any>(config, "/control/chat", { ...input, operation: { kind: "read" } });
    expect(recovered.drafts).toEqual([input.operation.draft]);
    await controlRequest(config, "/control/chat", { ...input, operation: { kind: "deleteChat" } });
    await expect(controlRequest(config, "/control/chat", input)).rejects.toThrow("permanently deleted");
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
});

test("chat invalidation is scoped, survives missed events, and cancels on service shutdown", async () => {
  const root = await mkdtemp("/tmp/tether-chat-wait-");
  const config = resolveConfig({ runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
  const daemon = createDaemon({ config }); await daemon.ready;
  const scope = { host: "host", agent: "agent" };
  const call = (operation: object) => controlRequest<any>(config, "/control/chat", { ...scope, operation }, { start: false, timeoutMs: 25_000 });
  try {
    const initial = await call({ kind: "wait" });
    let complete = false;
    const waiting = call({ kind: "wait", after: initial.revision }).then(value => { complete = true; return value; });
    await controlRequest(config, "/control/chat", { host: "host", agent: "other", operation: { kind: "save", draft: { id: "other", quote: "other", feedback: "" } } });
    await Bun.sleep(20); expect(complete).toBe(false);
    await call({ kind: "save", draft: { id: "one", quote: "one", feedback: "external" } });
    const changed = await waiting;
    expect(changed.revision).not.toBe(initial.revision); expect(changed.drafts[0].feedback).toBe("external");
    const missed = await call({ kind: "wait", after: initial.revision });
    expect(missed.revision).toBe(changed.revision);
    const pending = call({ kind: "wait", after: changed.revision });
    await Bun.sleep(20); await daemon.stop(); await pending;
  } finally { await daemon.stop(); await rm(root, { recursive: true, force: true }); }
});
