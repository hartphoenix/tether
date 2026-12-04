import { openReader } from "./reader-launch";
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig, readControlToken } from "../src/server/config";
import { runCli } from "../src/cli/main";

test("clipboard prompts and CLI takeover preserve identity everywhere and sign new-session reviews as the role", async () => {
  const directory = await mkdtemp("/tmp/tether-takeover-http-");
  const path = join(directory, "document.md"), other = join(directory, "other.md");
  await writeFile(path, "# Role\n"); await writeFile(other, "# Other\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  let daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  const cli = async (args: string[], session = "old") => (await runCli(args, { config, env: { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: "host" } })).response as any;
  try {
    const { cookie, base: base } = await openReader(daemon, (await daemon.service.open(path)).documentId);
    const prompt = async (suffix = "") => {
      const response = await fetch(new URL(`api/turn-prompt${suffix}`, base), { headers: { cookie } });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await prompt()).body.prompt).toContain(" join 'handoff:");
    daemon.hostTurns.lease("local", "host", "plugin");
    expect((await cli(["add", path, other, "--name", "Builder"])).data.go).toMatchObject([{ registered: true }, { registered: true }]);
    const identity = daemon.service.store.identities.resolve(["paseo:old"])[0];
    expect((await prompt()).status).toBe(400);
    expect((await prompt("?agentId=paseo%3Aold")).body.prompt.split("\n\n")).toHaveLength(2);
    const handoff = /handoff:[a-f0-9-]{36}/.exec((await prompt("?agentId=paseo%3Aold")).body.prompt)![0];
    const taken = await cli(["join", handoff], "new");
    expect(taken.ok).toBe(true);
    expect(taken.data.role).toBe("paseo:old");
    expect(taken.data.news).toStartWith('You took over "Builder" with its Go buttons;');
    expect((await cli(["join", handoff], "new")).ok).toBe(true); // Lost-response retry.
    expect((await cli(["join", handoff], "third")).error.code).toBe("handoff_used");
    expect((await cli(["review", path], "old")).error.code).toBe("agent_role_reassigned");
    expect((await cli(["review", path], "new")).ok).toBe(true);
    expect((await cli(["note", path, "--quote", "Role", "--body", "Replacement's note."], "new")).ok).toBe(true);
    const review = await cli(["review", path, "--all"], "new");
    expect(review.data.threads[0].messages).toEqual([{ author: "Builder", body: "Replacement's note." }]);
    expect(daemon.service.store.identities.resolve(["paseo:old"])[0]).toEqual(identity);
    expect(daemon.hostTurns.subscriptions().every(s => s.recipientId === "paseo:new")).toBe(true);
    await daemon.stop();
    daemon = createDaemon({ config, startupGraceMs: 600_000 }); await daemon.ready;
    expect(daemon.service.store.identities.signingId("paseo:new")).toBe("paseo:old");
    expect(daemon.hostTurns.subscriptions().every(s => s.recipientId === "paseo:new")).toBe(true);
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});

test("CLI registration, reader events, idempotent sends and adapter receipts use one durable authority", async () => {
  const directory = await mkdtemp("/tmp/tether-host-turn-http-"), path = join(directory, "document.md");
  await writeFile(path, "# Test\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  let daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  const call = async (action: string, input: object) => {
    const token = await readControlToken(config);
    const response = await fetch(`${daemon.origin}/control/turn/${action}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(input) });
    const result = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(result));
    return result as any;
  };
  try {
    const lease = await call("adapter", { action: "lease", hostId: "host", instance: "worker" });
    expect(typeof lease.token).toBe("string");
    const registered = await runCli(["add", path, "--name", "Adapter test"], { config, env: { PASEO_AGENT_ID: "agent", TETHER_PASEO_HOST_ID: "host" } });
    expect(registered.exitCode).toBe(0);
    const state = await call("status", { path });
    expect(state.agents[0].agentId).toBe("paseo:agent");
    const cliHeld = await call("send", { path, agentId: "paseo:agent", operationId: "cli-cancel-operation" });
    expect((await runCli(["turn", "cancel", path, "--agent", "paseo:agent", "--signal-id", cliHeld.signalId], { config, env: {} })).response).toMatchObject({ ok: true, data: { cancelled: true, signalId: cliHeld.signalId } });
    expect((await call("status", { path })).agents[0].state).toBe("ready");
    const { cookie, base: readerBase } = await openReader(daemon, (await daemon.service.open(path)).documentId);
    const readerHeld = await call("send", { path, agentId: "paseo:agent", operationId: "reader-cancel-operation" });
    const cancelled = await fetch(new URL("api/turn-cancel", readerBase), { method: "POST", headers: { cookie, origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ agentId: "paseo:agent", signalId: readerHeld.signalId }) });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ cancelled: true, signalId: readerHeld.signalId });
    expect((await call("status", { path })).agents[0].state).toBe("ready");
    const sent = await call("send", { path, agentId: "paseo:agent", operationId: "human-operation" });
    expect(sent).toMatchObject({ agentId: "paseo:agent", state: "underway" });
    await call("adapter", { action: "claim", hostId: "host", token: lease.token, signalId: sent.signalId, position: { epoch: "session", seq: 0 } });
    await daemon.stop();
    daemon = createDaemon({ config, startupGraceMs: 600_000 }); await daemon.ready;
    // Claimed before the restart, its answer unknown: still underway, never «unknown».
    expect((await call("status", { path })).agents[0].state).toBe("underway");
    const restored = await call("adapter", { action: "lease", hostId: "host", instance: "worker" });
    await call("adapter", { action: "accepted", hostId: "host", token: restored.token, signalId: sent.signalId });
    await call("adapter", { action: "completed", hostId: "host", token: restored.token, signalId: sent.signalId });
    expect((await call("status", { path })).agents[0].state).toBe("ready");
    // Only the human presses Go; an agent session's send is refused.
    expect((await runCli(["turn", "send", path, "--agent", "paseo:agent"], { config, env: { PASEO_AGENT_ID: "agent" } })).exitCode).toBe(2);
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});

test("a Go carrying chat annotations, requeued as proven absent, is claimed again and delivers them once", async () => {
  const directory = await mkdtemp("/tmp/tether-requeue-http-"), path = join(directory, "document.md");
  await writeFile(path, "# Test\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  const post = async (route: string, input: object) => {
    const response = await fetch(`${daemon.origin}/control/${route}`, { method: "POST", headers: { authorization: `Bearer ${await readControlToken(config)}`, "content-type": "application/json" }, body: JSON.stringify(input) });
    const result = await response.json();
    if (!response.ok) throw new Error(JSON.stringify(result));
    return result as any;
  };
  const chat = (operation: object) => post("chat", { host: "host", agent: "agent", operation });
  try {
    const { token } = await post("turn/adapter", { action: "lease", hostId: "host", instance: "worker" });
    expect((await runCli(["add", path, "--name", "Requeue test"], { config, env: { PASEO_AGENT_ID: "agent", TETHER_PASEO_HOST_ID: "host" } })).exitCode).toBe(0);
    await chat({ kind: "save", draft: { id: "draft", quote: "quoted", feedback: "noted" } });
    const sent = await post("turn/send", { path, agentId: "paseo:agent", operationId: "requeue-operation" });
    const receipt = (action: string) => post("turn/adapter", { action, hostId: "host", token, signalId: sent.signalId, position: { epoch: "session", seq: 0 } });
    expect((await chat({ kind: "read" })).submission).toMatchObject({ id: sent.signalId, state: "prepared" });
    await receipt("claim");
    expect((await chat({ kind: "read" })).submission.state).toBe("dispatching");
    await receipt("requeue");
    expect((await chat({ kind: "read" })).submission).toMatchObject({ state: "prepared", messageId: null });
    await receipt("claim");
    expect((await chat({ kind: "read" })).submission).toMatchObject({ state: "dispatching", messageId: sent.signalId });
    await receipt("accepted");
    expect(await chat({ kind: "read" })).toMatchObject({ drafts: [], submission: null });
    expect((await post("turn/status", { path })).agents[0].state).toBe("underway");
    // Delivered once: the annotation can't be saved again under its ID.
    await expect(chat({ kind: "save", draft: { id: "draft", quote: "quoted", feedback: "again" } })).rejects.toThrow("was delivered");
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});

test("an add from a Paseo session whose host Tether can't find says so, and still adds the document", async () => {
  const directory = await mkdtemp("/tmp/tether-register-http-");
  const config = resolveConfig({ profile: "register-test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  await daemon.ready;
  const path = join(directory, "review.md"); await writeFile(path, "# Review\n");
  try {
    const result = await runCli(["add", path, "--name", "Builder"], { config, env: { PASEO_HOME: join(directory, "paseo"), PASEO_AGENT_ID: "agent" } });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Tether couldn't find your Paseo host. Reload Paseo's Tether plugin, then add the document again.");
    expect(daemon.hostTurns.subscriptions()).toHaveLength(0);
  } finally { await daemon.stop(); await rm(directory, { recursive: true, force: true }); }
});
