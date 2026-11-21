import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bodyRevision } from "../src/core/annotation-ledger";
import { runCli } from "../src/cli/main";
import { resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import type { HostAdapter, OpenViewRequest } from "../src/hosts/host-adapter";
import { CmuxHostAdapter, SUPPORTED_CMUX_BUILD, SUPPORTED_CMUX_COMMIT } from "../src/hosts/cmux";

const directories: string[] = [];
const daemons: TetherDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

test("returns one versioned open result without exposing the launch ticket", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-"));
  directories.push(directory);
  const path = join(directory, "example.md");
  await writeFile(path, "Example\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  const opened: string[] = [];
  const result = await runCli(["open", path], { config, open: async (url) => { opened.push(url); } });
  expect(result.exitCode).toBe(0);
  expect(result.response).toEqual({
    protocol: 1,
    ok: true,
    command: "open",
    data: { path: await realpath(path), opened: true },
  });
  expect(JSON.stringify(result.response)).not.toContain("ticket");
  expect(opened).toHaveLength(1);
  expect(new URL(opened[0]!).pathname).toMatch(/^\/s\/[^/]+\/$/);
});

test.each([
  ["update --check", "source_checkout"],
  ["open example.md --host cmux", "cmux_required"],
  ["uninstall --confirm", "source_checkout"],
])("source CLI refuses %s before applying any change", async (command, code) => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-refusal-"));
  directories.push(directory);
  const path = join(directory, "example.md");
  await writeFile(path, "Example\n");
  const root = join(import.meta.dir, "..");
  const args = command.split(" ").map(arg => arg === "example.md" ? path : arg);
  const child = Bun.spawn([process.execPath, "--no-env-file", join(root, "src/cli/main.ts"), ...args], {
    cwd: root,
    env: { HOME: directory, PATH: process.env.PATH, TETHER_PROFILE: "cli-refusal" },
    stdout: "pipe",
  });
  const response = await new Response(child.stdout).json();
  expect(await child.exited).toBe(1);
  expect(response).toMatchObject({ ok: false, error: { code, details: { outcome: "not_applied", retrySafe: true } } });
});

test.each([
  [["setup", "--agent-directory", "x"], "Unknown flag for setup."],
  [["setup", "--skills", "tetherball"], "Unknown flag for setup."],
  [["skills", "list"], "Unknown command."],
  [["skills", "read", "id"], "Unknown command."],
  [["skills", "merge", "id"], "Unknown command."],
] as const)("the CLI refuses removed skill options or commands %j", async (args, message) => {
  const result = await runCli([...args]);
  expect(result).toMatchObject({ exitCode: 2, response: { ok: false, error: { code: "usage" } } });
  if (result.response.ok) throw new Error("Expected a usage refusal.");
  expect(result.response.error.message).toStartWith(message);
});

test("opens the indexed recent file through the normal path-scoped launch", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-recent-"));
  directories.push(directory);
  const first = join(directory, "first.md");
  const second = join(directory, "second.md");
  await writeFile(first, "First\n");
  await writeFile(second, "Second\n");
  const config = resolveConfig({ profile: "recent", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  await runCli(["folio", "add", first], { config });
  await Bun.sleep(2);
  await runCli(["folio", "add", second], { config });
  const opened: string[] = [];
  const result = await runCli(["recent", "2"], { config, open: async (url) => { opened.push(url); } });
  expect(result.response).toMatchObject({ ok: true, command: "recent", data: { path: await realpath(first), opened: true } });
  expect(opened).toHaveLength(1);
});

test("captures one host target per launch and propagates view kind and focus", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-host-operation-"));
  directories.push(directory);
  const path = join(directory, "example.md");
  await writeFile(path, "Example\n");
  const config = resolveConfig({ profile: "host-operation", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  const requests: OpenViewRequest[] = [];
  let captures = 0;
  const host: HostAdapter = {
    id: "browser",
    detect: async () => true,
    capabilities: () => ({ embeddedBrowser: false, fileNavigatorHook: false, revealFile: true }),
    launchTarget: () => ({ host: "browser", capture: String(++captures) }),
    openView: async (request) => { requests.push(request); },
    openExternal: async () => {},
  };

  expect((await runCli(["open", path, "--no-focus", "--open-threads"], { config, host })).response).toMatchObject({ ok: true, command: "open" });
  expect((await runCli(["recents", "--focus"], { config, host })).response).toMatchObject({ ok: true, command: "recents" });
  expect(captures).toBe(2);
  expect(requests).toEqual([
    { url: expect.stringContaining("/s/"), path: await realpath(path), kind: "document", focus: false, allowFocusedFallback: false, target: { host: "browser", capture: "1" } },
    { url: expect.stringContaining("/r/"), kind: "recents", focus: true, allowFocusedFallback: true, target: { host: "browser", capture: "2" } },
  ]);

  expect(new URL(requests[0]!.url).hash).toBe("#tether-threads");

  const conflicting = await runCli(["open", path, "--focus", "--no-focus"], { config, host });
  expect(conflicting).toMatchObject({ exitCode: 2, response: { error: { code: "usage" } } });
  expect(captures).toBe(2);

  let unusedRecentsUrl = "";
  const unused = await runCli(["recents"], {
    config,
    host: { ...host, openView: async (request) => { unusedRecentsUrl = request.url; return { launchConsumed: false }; } },
  });
  expect(unused).toMatchObject({ exitCode: 0, response: { data: { opened: true } } });
  expect((await fetch(new URL("api/snapshot", unusedRecentsUrl))).status).toBe(401);

  const recentsFailure = await runCli(["recents", "--no-focus"], {
    config,
    host: { ...host, openView: async () => { throw Object.assign(new Error("Dock disabled"), { code: "dock_unavailable" }); } },
  });
  expect(recentsFailure).toMatchObject({ exitCode: 1, response: { command: "recents", error: { code: "dock_unavailable" } } });
});

test("reports cmux detection, direct placement, and callback readiness independently", async () => {
  const directory = await mkdtemp("/tmp/tether-cmux-status-"); directories.push(directory);
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const windowId = "11111111-1111-4111-8111-111111111111";
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const surfaceId = "33333333-3333-4333-8333-333333333333";
  const cmuxHost = new CmuxHostAdapter({
    cmuxPath: "cmux",
    env: { CMUX_WORKSPACE_ID: workspaceId, CMUX_SURFACE_ID: surfaceId, CMUX_SOCKET_PATH: "/tmp/cmux.sock" },
    externalHost: { openExternal: async () => {}, revealFile: async () => {} },
    run: async (command) => {
      if (command.includes("--version")) return { exitCode: 0, stdout: `cmux 0.64.22 (${SUPPORTED_CMUX_BUILD}) [${SUPPORTED_CMUX_COMMIT}]`, stderr: "" };
      if (command.includes("identify")) return { exitCode: 0, stdout: JSON.stringify({ caller: { window_id: windowId, workspace_id: workspaceId, surface_id: surfaceId } }), stderr: "" };
      return { exitCode: 0, stdout: "PONG", stderr: "" };
    },
  });
  const result = await runCli(["cmux", "status"], {
    config, cmuxHost,
    readCmuxBridgeStatus: async () => ({ running: true, callbackPlacementReady: true, recovery: { passes: 1, report: { inspected: 1, results: [{ surfaceId, status: "skipped", reason: "authorization_required" }] } } }),
  });
  expect(result).toEqual({
    exitCode: 0,
    response: {
      protocol: 1,
      ok: true,
      command: "cmux.status",
      data: {
        detected: true,
        supported: true,
        version: "0.64.22",
        build: SUPPORTED_CMUX_BUILD,
        commit: SUPPORTED_CMUX_COMMIT,
        directPlacementReady: true,
        callbackPlacementReady: true,
        startup: expect.objectContaining({ installed: false, wired: false, issue: expect.objectContaining({ code: "cmux_hook_missing" }) }),
        recovery: { passes: 1, report: { inspected: 1, results: [{ surfaceId, status: "skipped", reason: "authorization_required" }] } },
        directPlacement: { ready: true },
        callbackPlacement: { ready: true },
      },
    },
  });
});

test("keeps direct and callback placement issues separate in cmux status", async () => {
  const windowId = "11111111-1111-4111-8111-111111111111";
  const workspaceId = "22222222-2222-4222-8222-222222222222";
  const surfaceId = "33333333-3333-4333-8333-333333333333";
  const cmuxHost = new CmuxHostAdapter({
    cmuxPath: "cmux",
    env: { CMUX_WORKSPACE_ID: workspaceId, CMUX_SURFACE_ID: surfaceId, CMUX_SOCKET_PATH: "/tmp/cmux.sock" },
    externalHost: { openExternal: async () => {}, revealFile: async () => {} },
    run: async (command) => {
      if (command.includes("--version")) return { exitCode: 0, stdout: `cmux 0.64.22 (${SUPPORTED_CMUX_BUILD}) [${SUPPORTED_CMUX_COMMIT}]`, stderr: "" };
      if (command.includes("identify")) return { exitCode: 0, stdout: JSON.stringify({ caller: { window_id: windowId, workspace_id: workspaceId, surface_id: surfaceId } }), stderr: "" };
      return { exitCode: 1, stdout: "", stderr: "Unauthorized" };
    },
  });
  const result = await runCli(["cmux", "status"], {
    cmuxHost,
    readCmuxBridgeStatus: async () => ({
      running: false,
      callbackPlacementReady: false,
      issue: { code: "bridge_relaunch_required", message: "Relaunch from cmux." },
    }),
  });
  expect(result.response).toMatchObject({
    ok: true,
    data: {
      directPlacement: { ready: false, issue: { code: "socket_unauthorized" } },
      callbackPlacement: { ready: false, issue: { code: "bridge_relaunch_required" } },
    },
  });
});

test("reports a newer cmux version as supported independently of target readiness", async () => {
  const cmuxHost = new CmuxHostAdapter({
    cmuxPath: "cmux",
    env: {
      CMUX_WORKSPACE_ID: "22222222-2222-4222-8222-222222222222",
      CMUX_SURFACE_ID: "33333333-3333-4333-8333-333333333333",
      CMUX_SOCKET_PATH: "/tmp/cmux.sock",
    },
    externalHost: { openExternal: async () => {}, revealFile: async () => {} },
    run: async () => ({ exitCode: 0, stdout: `cmux 0.64.24 (${SUPPORTED_CMUX_BUILD + 1}) [${SUPPORTED_CMUX_COMMIT}]`, stderr: "" }),
  });
  const result = await runCli(["cmux", "status"], {
    cmuxHost,
    readCmuxBridgeStatus: async () => ({ running: true, callbackPlacementReady: true }),
  });
  expect(result.response).toMatchObject({
    ok: true,
    data: {
      detected: true,
      supported: true,
      version: "0.64.24",
      build: SUPPORTED_CMUX_BUILD + 1,
      commit: SUPPORTED_CMUX_COMMIT,
      directPlacement: { ready: false, issue: { code: "socket_unavailable" } },
      callbackPlacement: { ready: true },
    },
  });
});

test("rejects unknown or duplicate launch flags and non-exact cmux status commands", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-flags-"));
  directories.push(directory);
  const path = join(directory, "example.md");
  await writeFile(path, "Example\n");
  const config = resolveConfig({ profile: "flags", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const invalid = [
    ["open", path, "--unknown"],
    ["open", path, "--focus", "--focus"],
    ["recent", "1", "--no-focus", "--no-focus"],
    ["recents", "--unknown"],
    ["recents", "--focus", "--focus"],
    ["recents", "add", path, "extra"],
    ["cmux", "status", "extra"],
  ];
  for (const argv of invalid) {
    expect(await runCli(argv, { config })).toMatchObject({ exitCode: 2, response: { error: { code: "usage" } } });
  }
});

test("adds a recent file quietly while still synchronizing the host", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-recents-add-"));
  directories.push(directory);
  const path = join(directory, "review.md");
  await writeFile(path, "Review\n");
  const config = resolveConfig({ profile: "recents-add", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const synchronized: string[][] = [];
  const host: HostAdapter = {
    id: "browser",
    detect: async () => true,
    capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
    launchTarget: () => ({ host: "browser" }),
    openView: async () => {},
    openExternal: async () => {},
    recentsChanged: async (entries) => { synchronized.push(entries.map((entry) => entry.path)); },
  };
  const daemon = createDaemon({ config, hostAdapter: host, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;

  const result = await runCli(["recents", "add", path], { config, host });
  expect(result).toMatchObject({
    exitCode: 0,
    response: { ok: true, command: "recents.add", data: { added: [{ path: await realpath(path) }] } },
  });
  expect(synchronized.at(-1)).toEqual([await realpath(path)]);
});

test("returns registration success with an actionable warning when host synchronization fails", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-recents-add-"));
  directories.push(directory);
  const path = join(directory, "review.md");
  await writeFile(path, "Review\n");
  const config = resolveConfig({ profile: "recents-add-failure", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const host: HostAdapter = {
    id: "browser",
    detect: async () => true,
    capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
    openView: async () => {},
    openExternal: async () => {},
    recentsChanged: async () => { throw new Error("Host update failed"); },
  };
  const daemon = createDaemon({ config, hostAdapter: host, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;

  const result = await runCli(["recents", "add", path], { config, host });
  expect(result).toMatchObject({
    exitCode: 0,
    response: {
      ok: true,
      command: "recents.add",
      data: {
        added: [{ path: await realpath(path) }],
        warnings: [{ code: "host_sync_failed", details: { code: "host_sync_failed", message: "Host update failed" } }],
      },
    },
  });
});

test("uses a documented structured usage failure", async () => {
  const result = await runCli(["unknown"]);
  expect(result.exitCode).toBe(2);
  expect(result.response).toMatchObject({ protocol: 1, ok: false, command: "unknown", error: { code: "usage" } });
});

test("rejects malformed review input before reading a body or discovering a daemon", async () => {
  let reads = 0;
  const path = "/tmp/--literal.md";
  for (const argv of [
    ["pending", path, "--actor", "assistant", "--unknown"],
    ["pending", path, "--actor", "assistant", "--actor", "other"],
    ["reply", path, "thread-1", "--actor", "assistant", "--body-file", "-"],
    ["acknowledge", path, "--actor", "assistant", "--through", "3"],
    ["threads", path, "--status", "stale"],
    ["resolve", path, "thread-1", "--actor", "assistant", "--operation-id", "op", "--expected-thread-sequence", "0"],
    ["reply", path, "thread-1", "--actor", "assistant", "--body-file", "-", "--operation-id", "op", "--expected-thread-sequence", "1"],
    ["acknowledge", path, "--actor", "assistant", "--operation-id", "op", "--cursor", "r-old"],
  ]) {
    const result = await runCli(argv, { readBody: async () => { reads += 1; return "must not be read"; } });
    expect(result).toMatchObject({ exitCode: 2, response: { error: { code: "usage" } } });
  }
  expect(reads).toBe(0);
});

test("provides command-specific help without daemon work", async () => {
  const global = await runCli(["--help"]);
  expect(global).toMatchObject({ exitCode: 0, response: { ok: true, command: "help", data: { commands: expect.any(Array) } } });
  const command = await runCli(["acknowledge", "--help"]);
  expect(command).toEqual({
    exitCode: 0,
    response: {
      protocol: 1,
      ok: true,
      command: "help",
      data: {
        command: "acknowledge",
        usage: "tether acknowledge <file> [--actor <name>] [--agent-id <id>] --operation-id <id> [--consumer <consumer>]",
      },
    },
  });
});

test("the CLI exposes local profile operations", async () => {
  const global = await runCli(["--help"]);
  expect(global.response).toMatchObject({ ok: true, data: { commands: expect.arrayContaining(["open", "folio", "reply"]) } });
  for (const group of ["shared", "remote", "connector", "relocate"]) {
    expect(global.response).not.toMatchObject({ data: { commands: expect.arrayContaining([group]) } });
  }
  for (const command of ["history", "relink", "verify-save"]) {
    expect((await runCli(["document", command, "--help"])).exitCode).toBe(2);
  }
  for (const flag of ["--connection", "--receiver", "--machine", "--expected-location-version"]) {
    expect((await runCli(["open", "/unused.md", flag, "unused"])).exitCode).toBe(2);
  }
});

test("creates a private comment from a server-resolved quote", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-comment-"));
  directories.push(directory);
  const path = join(directory, "review.md");
  await writeFile(path, "A quoted passage.\n");
  const config = resolveConfig({ profile: "comment", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;

  const created = await runCli([
    "comment", path, "--actor", "assistant", "--agent-id", "assistant", "--quote", "quoted passage",
    "--body-file", "-", "--operation-id", "comment-1",
  ], { config, readBody: async () => "Please review this passage." });
  expect(created.response).toMatchObject({ ok: true, command: "comment", data: { mutation: { operationId: "comment-1", appliedSequence: 1 } } });
  expect(await readFile(path, "utf8")).toBe("A quoted passage.\n");
  expect((await runCli(["threads", path, "--status", "open"], { config })).response).toMatchObject({ ok: true, command: "threads", data: { threads: [{ status: "open" }] } });
});

test("accepts tokenless control and closes each command's temporary grant", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-agent-control-"));
  directories.push(directory);
  const path = join(directory, "private.md");
  await writeFile(path, "Private document\n");
  const config = resolveConfig({ profile: "control", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ accountCheck: { status: "checked" }, config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;

  const tokenless = await fetch(`${daemon.origin}/control/document/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
  expect(tokenless.status).toBe(200);
  expect(await tokenless.json()).toMatchObject({ body: "Private document\n" });

  expect((await runCli(["document", "read", path], { config })).exitCode).toBe(0);
});

test("runs the private review workflow with retry-safe mutations", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-agent-cli-"));
  directories.push(directory);
  const path = join(directory, "review.md");
  await writeFile(path, "Review target\n");
  const config = resolveConfig({ profile: "agent", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;

  const seedGrant = await daemon.service.open(path);
  const initial = await daemon.service.read(seedGrant.documentId);
  const seeded = await daemon.service.appendEvent({ type: "comment", 
    documentId: seedGrant.documentId,
    actor: "hart",
    operationId: "seed-comment",
    expectedBodyRevision: initial.bodyRevision,
    body: "Please revise and explain.",
    anchor: { exact: "Review", prefix: "", suffix: " target", projectionStart: 0, projectionEnd: 6, bodyRevision: initial.bodyRevision },
  });
  const threadId = (seeded.annotations.events[0] as { id: string }).id;

  const read = await runCli(["document", "read", path], { config });
  expect(read.exitCode).toBe(0);
  expect(read.response).toMatchObject({ protocol: 1, ok: true, command: "document.read", data: { body: "Review target\n", bodyRevision: initial.bodyRevision } });

  const selection = { text: "Review", truncated: false, status: "located", projectionStart: 0, projectionEnd: 6 };
  expect(read.response).toMatchObject({data:{review:{threads:[{id:threadId,selection}],continuation:null}}});
  expect((await runCli(["threads",path],{config})).response).toMatchObject({data:{threads:[{selection}]}});
  expect((await runCli(["thread",path,threadId],{config})).response).toMatchObject({data:{thread:{selection},messages:[{body:"Please revise and explain."}]}});
  const pending = await runCli(["pending", path, "--actor", "assistant", "--agent-id", "assistant"], { config });
  expect(pending.response).toMatchObject({ ok: true, command: "pending", data: { threads: [{ id: threadId, status: "open", selection }] } });
  expect(JSON.stringify(pending.response)).not.toContain('"thread"');
  expect(JSON.stringify(pending.response)).not.toContain("Review target");
  expect(pending.response).not.toHaveProperty("data.cursor");

  expect((await runCli(["thread", path, threadId], { config })).response).toMatchObject({ ok: true, command: "thread", data: { thread: { id: threadId, status: "open" } } });
  const replyArgs = ["reply", path, threadId, "--actor", "assistant", "--agent-id", "assistant", "--body-file", "-", "--operation-id", "reply-1"];
  const reply = await runCli(replyArgs, { config, readBody: async () => "Applied the requested revision.\nSecond line." });
  expect(reply.response).toMatchObject({ ok: true, command: "reply", data: { mutation: { operationId: "reply-1", appliedSequence: 2, replayed: false } } });
  const replay = await runCli(replyArgs, { config, readBody: async () => "Applied the requested revision.\nSecond line." });
  expect(replay.response).toMatchObject({ ok: true, command: "reply", data: { mutation: { operationId: "reply-1", appliedSequence: 2, replayed: true } } });
  expect((await runCli(["resolve", path, threadId, "--actor", "assistant", "--agent-id", "assistant", "--operation-id", "resolve-1"], { config })).response).toMatchObject({ ok: true, command: "resolve", data: { mutation: { operationId: "resolve-1", appliedSequence: 3 } } });

  expect(await readFile(path, "utf8")).toBe("Review target\n");
  const saved = await runCli(["document", "save", path, "--expected-body-revision", initial.bodyRevision, "--body-file", "-"], {
    config,
    readBody: async () => "Revised by agent.\n\nMultiline body.\n",
  });
  expect(saved.response).toMatchObject({ ok: true, command: "document.save", data: { bodyRevision: bodyRevision("Revised by agent.\n\nMultiline body.\n") } });
  expect(await readFile(path, "utf8")).toBe("Revised by agent.\n\nMultiline body.\n");
  expect((await runCli(["document","read",path],{config})).response).toMatchObject({data:{review:{threads:[{selection:{text:"Review",status:"orphaned",projectionStart:null,lastKnown:{projectionStart:0,projectionEnd:6}}}]}}});

  expect((await runCli(["acknowledge", path, "--actor", "assistant", "--agent-id", "assistant", "--operation-id", "ack-1"], { config })).response).toMatchObject({ ok: true, command: "acknowledge", data: { mutation: { operationId: "ack-1", appliedSequence: 1, replayed: false } } });
  expect((await runCli(["pending", path, "--actor", "assistant", "--agent-id", "assistant"], { config })).response).toMatchObject({ ok: true, data: { threads: [] } });

  const conflict = await runCli(["document", "save", path, "--expected-body-revision", initial.bodyRevision, "--body-file", "-"], { config, readBody: async () => "Stale overwrite\n" });
  expect(conflict).toMatchObject({ exitCode: 1, response: { ok: false, command: "document.save", error: { code: "conflict", details: { outcome: "not_applied" } } } });
  expect(JSON.stringify(conflict.response)).not.toContain("Inspect current state before retrying");
  const missing = await runCli(["document", "read", join(directory, "missing.md")], { config });
  expect(missing).toMatchObject({ exitCode: 1, response: { error: { code: "document_not_found" } } });
  const invalidThread = await runCli(["thread", path, "missing-thread"], { config });
  expect(invalidThread).toMatchObject({ exitCode: 1, response: { error: { code: "thread_not_found" } } });
});

test("literal help is a pathname and unsupported mutation consumers fail before input reads", async () => {
  let reads = 0;
  const literal = await runCli(["open", "--", "--help"]);
  expect(literal.response.command).toBe("open");
  expect(literal.response.ok).toBe(false);
  for (const action of ["reply", "resolve", "reopen", "edit", "delete"]) {
    const result = await runCli([action, "/tmp/doc.md", "thread", ...(["edit", "delete"].includes(action) ? ["target"] : []), "--actor", "assistant", "--operation-id", "op", "--consumer", "ignored", ...(["edit", "reply"].includes(action) ? ["--body-file", "-"] : [])], { readBody: async () => { reads++; return "body"; } });
    expect(result.exitCode).toBe(2);
  }
  expect(reads).toBe(0);
});

test("Folio list help names the sort values and directory filter", async () => {
  const result = await runCli(["folio", "list", "--help"]);
  if (!result.response.ok) throw new Error(result.response.error.message);
  const { usage } = result.response.data as { usage: string };
  expect(usage).toContain("--directory");
  expect(usage).toContain("opened|modified|activity|added|created|name");
});

test("exports publish complete private files and require explicit overwrite", async () => {
  const { writeExport, readBoundedInput } = await import("../src/cli/io");
  const directory = await mkdtemp(join("/tmp", "tether-export-"));
  directories.push(directory);
  const output = join(directory, "review.tether");
  await writeFile(output, "original");
  await expect(writeExport(output, "replacement")).rejects.toMatchObject({ code: "destination_exists" });
  expect(await readFile(output, "utf8")).toBe("original");
  await writeExport(output, "replacement", true);
  expect(await readFile(output, "utf8")).toBe("replacement");
  await expect(readBoundedInput(output, 3)).rejects.toMatchObject({ code: "input_too_large" });
});

test("validates daemon success shapes instead of trusting JSON casts", async () => {
  const { validateControlResponse } = await import("../src/server/lifecycle");
  expect(validateControlResponse("/control/document/read", { body: "incomplete" })).toBe(false);
  const pending = { threads: [] };
  expect(validateControlResponse("/control/review/pending", pending)).toBe(true);
  expect(validateControlResponse("/control/review/pending", { ...pending, changes: "@@ -1 +1 @@\n-a\n+b\n" })).toBe(true);
  expect(validateControlResponse("/control/review/pending", { ...pending, changes: 3 })).toBe(false);
  const mutation = { operationId: "ack", appliedEventId: null, appliedSequence: 0, replayed: false };
  expect(validateControlResponse("/control/review/acknowledge", { mutation })).toBe(true);
  expect(validateControlResponse("/control/review/acknowledge", { mutation: { ...mutation, appliedSequence: undefined, sequence: 0 } })).toBe(false);
  expect(validateControlResponse("/control/launch", { url: "x", expiresAt: "tomorrow", path: "x" })).toBe(false);
  expect(validateControlResponse("/control/folio/export", { format: "tether-review", version: 1, documents: [] })).toBe(true);
  expect(validateControlResponse("/control/document/read", { path: "x", body: "", bodyRevision: "revision" })).toBe(true);
});

test("bounded reads and authoring commands expose only effective options", async () => {
  const { parseCommand, readOptions } = await import("../src/cli/commands");
  const page = parseCommand(["thread", "doc.md", "thread-1", "--limit", "3", "--max-bytes", "4096", "--continuation", "page"]);
  expect(readOptions(page)).toEqual({ limit: 3, maxBytes: 4096, continuation: "page" });
  expect(parseCommand(["document", "move", "old.md", "new.md"]).positionals).toEqual(["old.md", "new.md"]);
  expect(parseCommand(["edit", "doc.md", "thread", "reply", "--actor", "assistant", "--body-file", "-", "--operation-id", "edit-1"]).positionals).toEqual(["doc.md", "thread", "reply"]);
  expect(() => parseCommand(["document", "outline", "doc.md", "--max-bytes", "2"])).toThrow("between 2048 and 65536");
  expect(() => parseCommand(["comment", "doc.md", "--actor", "assistant", "--quote", "quote", "--body-file", "-", "--operation-id", "op", "--candidate-id", "candidate"])).toThrow("requires --expected-body-revision");
});

test("folio and recents --url return reusable views without placing a view", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cli-folio-url-"));
  directories.push(directory);
  const config = resolveConfig({ profile: "folio-url", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  daemons.push(daemon);
  await daemon.ready;
  let captures = 0;
  let opens = 0;
  const host: HostAdapter = {
    id: "paseo", detect: async () => true,
    capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
    launchTarget: () => { captures++; return { host: "paseo", workspaceId: "ws-embed" }; },
    openView: async () => { opens++; }, openExternal: async () => {},
  };
  for (const alias of ["folio", "recents"]) {
    const result = await runCli([alias, "--url", "--no-focus"], { config, host });
    // On macOS the URL is the view itself; it carries no expiry.
    expect(result.response).toEqual({ protocol: 1, ok: true, command: alias, data: { url: expect.any(String) } });
    if (!result.response.ok) throw new Error("launch failed");
    const { url } = result.response.data as { url: string };
    expect(new URL(url).pathname).toMatch(/^\/r\/[^/]+\/$/);
    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(url)).status).toBe(200);
    expect((await fetch(new URL("api/snapshot", url))).status).toBe(200);
    expect((await runCli([alias, "--help"])).response).toMatchObject({ data: { usage: expect.stringContaining("--url") } });
  }
  expect(captures).toBe(2);
  expect(opens).toBe(0);
});

test("cmux setup can provision only a source hook without touching shell or service state", async () => {
  const directory = await mkdtemp("/tmp/tether-cmux-setup-cli-"); directories.push(directory);
  const config = resolveConfig({ configDir: join(directory, "config"), runtimeDir: join(directory, "runtime") });
  const result = await runCli(["cmux", "setup", "--no-shell"], { config });
  expect(result).toMatchObject({ exitCode: 0, response: { ok: true, command: "cmux.setup", data: {
    configured: true, shell: { installed: false, reason: "shell_wiring_deferred" }, startup: { installed: true, wired: false },
  } } });
  expect(await readFile(join(config.configDir, "cmux-startup.sh"), "utf8")).toContain("cmux attach --automatic");
  expect(await Bun.file(config.discoveryPath).exists()).toBe(false);
  expect(await Bun.file(join(config.configDir, "tether.sqlite")).exists()).toBe(false);
});
