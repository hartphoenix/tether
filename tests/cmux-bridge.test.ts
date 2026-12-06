import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CmuxBridgeError,
  cmuxBridgeHealthy,
  cmuxInputBlocker,
  cmuxBridgeStatus,
  fingerprintCmuxSocket,
  openThroughCmuxBridge,
  openLocalFileThroughCmuxBridge,
  readCmuxBridge,
  removeCmuxBridge,
  startCmuxBridge,
  stopCmuxBridge,
  writeCmuxBridge,
} from "../src/hosts/cmux-bridge";
import { ensureControlToken, prepareConfig, resolveConfig, writeDiscovery } from "../src/server/config";
import { controlLaunch, controlRecentsLaunch } from "../src/server/lifecycle";
import { createBrowserHost } from "../src/hosts/browser";
import { HostGateway } from "../src/hosts/host-gateway";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { SUPPORTED_CMUX_BUILD, SUPPORTED_CMUX_COMMIT, MINIMUM_CMUX_VERSION } from "../src/hosts/cmux";

const directories: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const daemons: TetherDaemon[] = [];
const bridgeConfigs: ReturnType<typeof resolveConfig>[] = [];
const testSocketFingerprint = fingerprintCmuxSocket("/tmp/cmux-test.sock");

afterEach(async () => {
  for (const config of bridgeConfigs.splice(0)) await stopCmuxBridge(config).catch(() => {});
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const server of servers.splice(0)) server.stop(true);
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture(name: string) {
  const directory = await mkdtemp(join("/tmp", `tether-cmux-bridge-${name}-`));
  directories.push(directory);
  const config = resolveConfig({ profile: name, runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  await prepareConfig(config);
  const token = await ensureControlToken(config);
  return { config, token };
}

test("stores only non-secret cmux bridge discovery with private permissions", async () => {
  const { config } = await fixture("record");
  const record = {
    pid: process.pid,
    origin: "http://127.0.0.1:48123",
    instanceId: "bridge-one",
    daemonInstanceId: "daemon-one",
    cmuxVersion: MINIMUM_CMUX_VERSION,
    cmuxBuild: SUPPORTED_CMUX_BUILD,
    cmuxCommit: SUPPORTED_CMUX_COMMIT,
    cmuxSocketFingerprint: testSocketFingerprint,
    startedAt: new Date().toISOString(),
  };
  await writeCmuxBridge(config, record);
  expect(await readCmuxBridge(config)).toEqual(record);
  expect((await stat(config.cmuxBridgePath)).mode & 0o077).toBe(0);
  const stored = await readFile(config.cmuxBridgePath, "utf8");
  expect(stored).not.toContain("capability");
  expect(stored).not.toContain("/tmp/cmux-test.sock");

  await removeCmuxBridge(config, "another-instance");
  expect(await readCmuxBridge(config)).toEqual(record);
  await removeCmuxBridge(config, record.instanceId);
  expect(await readCmuxBridge(config)).toBeNull();
});

test("authenticates bridge calls and preserves the complete open operation", async () => {
  const { config, token } = await fixture("request");
  await writeDiscovery(config, { protocol: 1, instanceId: "daemon-one", pid: process.pid, origin: "http://127.0.0.1:8420", startedAt: new Date().toISOString() });
  const received: Array<{ authorization: string | null; body: unknown }> = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/health") return Response.json({
      service: "tether-cmux-bridge",
      instanceId: "bridge-one",
      daemonInstanceId: "daemon-one",
      cmuxVersion: MINIMUM_CMUX_VERSION,
      cmuxBuild: SUPPORTED_CMUX_BUILD,
      cmuxCommit: SUPPORTED_CMUX_COMMIT,
      cmuxSocketFingerprint: testSocketFingerprint,
      cmuxReady: true,
      recovery: { passes: 2, error: { code: "lookup_failed" } },
    });
    received.push({ authorization: request.headers.get("authorization"), body: await request.json() });
    if (new URL(request.url).pathname === "/input-state") return Response.json({ blocker: "draft" });
    return Response.json({ opened: true, launchConsumed: false });
  } });
  servers.push(server);
  await writeCmuxBridge(config, {
    pid: process.pid,
    origin: `http://127.0.0.1:${server.port}`,
    instanceId: "bridge-one",
    daemonInstanceId: "daemon-one",
    cmuxVersion: MINIMUM_CMUX_VERSION,
    cmuxBuild: SUPPORTED_CMUX_BUILD,
    cmuxCommit: SUPPORTED_CMUX_COMMIT,
    cmuxSocketFingerprint: testSocketFingerprint,
    startedAt: new Date().toISOString(),
  });
  const request = {
    url: "http://127.0.0.1:8420/launch?ticket=opaque",
    kind: "document" as const,
    focus: false,
    allowFocusedFallback: false,
    targetPolicy: "focused-workspace" as const,
    target: {
      host: "cmux",
      version: "0.64.22",
      build: String(SUPPORTED_CMUX_BUILD),
      commit: SUPPORTED_CMUX_COMMIT,
      windowId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      surfaceId: "33333333-3333-4333-8333-333333333333",
    },
  };
  const withDocument = { ...request, path: "/review.md", documentId: "document", machineId: "machine" };
  expect(await openThroughCmuxBridge(config, withDocument)).toEqual({ launchConsumed: false });
  const browserOpens: string[] = [];
  const gateway = new HostGateway(config, createBrowserHost({ open: async (url) => { browserOpens.push(url); } }));
  expect(await gateway.openView(withDocument)).toEqual({ launchConsumed: false });
  expect(browserOpens).toEqual([]);
  // On macOS the bridge identifies its caller by the account check; only Linux sends the control token.
  const authorization = process.platform === "darwin" ? null : `Bearer ${token}`;
  expect(received).toEqual([{ authorization, body: request }, { authorization, body: request }]);
  expect(await cmuxInputBlocker(config, { workspaceId: request.target.workspaceId, surfaceId: request.target.surfaceId })).toBe("draft");
  expect(received.at(-1)).toEqual({ authorization, body: { workspaceId: request.target.workspaceId, surfaceId: request.target.surfaceId } });
  expect(await cmuxBridgeHealthy(config, "daemon-one")).toBe(true);
  expect(await cmuxBridgeStatus(config)).toMatchObject({ running: true, callbackPlacementReady: true, cmuxVersion: "0.64.22", recovery: { passes: 2, error: { code: "lookup_failed" } } });
  await writeDiscovery(config, { protocol: 1, instanceId: "daemon-two", pid: process.pid, origin: "http://127.0.0.1:8421", startedAt: new Date().toISOString() });
  expect(await cmuxBridgeStatus(config)).toMatchObject({
    running: true,
    callbackPlacementReady: false,
    issue: { code: "bridge_relaunch_required" },
  });
});

test("returns structured bridge errors without using another host", async () => {
  const { config } = await fixture("error");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ error: { code: "placement_anchor_missing", message: "Source surface is gone.", details: { surfaceId: "gone" } } }, { status: 409 });
  } });
  servers.push(server);
  await writeCmuxBridge(config, {
    pid: process.pid,
    origin: `http://127.0.0.1:${server.port}`,
    instanceId: "bridge-error",
    daemonInstanceId: "daemon-error",
    cmuxVersion: MINIMUM_CMUX_VERSION,
    cmuxBuild: SUPPORTED_CMUX_BUILD,
    cmuxCommit: SUPPORTED_CMUX_COMMIT,
    cmuxSocketFingerprint: testSocketFingerprint,
    startedAt: new Date().toISOString(),
  });
  try {
    await openThroughCmuxBridge(config, { url: "http://127.0.0.1:1/launch?ticket=x", kind: "document", focus: false });
    throw new Error("Expected bridge error.");
  } catch (cause) {
    expect(cause).toBeInstanceOf(CmuxBridgeError);
    expect(cause).toMatchObject({ code: "placement_anchor_missing", status: 409, details: { surfaceId: "gone" } });
  }
});

test("routes cmux targets through the bridge without browser fallback", async () => {
  const { config } = await fixture("gateway");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return Response.json({ error: { code: "bridge_relaunch_required", message: "Relaunch from cmux." } }, { status: 503 });
  } });
  servers.push(server);
  await writeCmuxBridge(config, {
    pid: process.pid,
    origin: `http://127.0.0.1:${server.port}`,
    instanceId: "bridge-gateway",
    daemonInstanceId: "daemon-gateway",
    cmuxVersion: MINIMUM_CMUX_VERSION,
    cmuxBuild: SUPPORTED_CMUX_BUILD,
    cmuxCommit: SUPPORTED_CMUX_COMMIT,
    cmuxSocketFingerprint: testSocketFingerprint,
    startedAt: new Date().toISOString(),
  });
  const browserOpens: string[] = [];
  const gateway = new HostGateway(config, createBrowserHost({ open: async (url) => { browserOpens.push(url); } }));
  const target = {
    host: "cmux",
    version: "0.64.22",
    build: String(SUPPORTED_CMUX_BUILD),
    commit: SUPPORTED_CMUX_COMMIT,
    windowId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    surfaceId: "33333333-3333-4333-8333-333333333333",
  };
  expect(gateway.capabilities(target)).toMatchObject({ embeddedBrowser: true, fileNavigatorHook: false });
  expect(gateway.capabilities({ ...target, version: "0.64.24", build: "104", commit: "f5da007dd" })).toMatchObject({ embeddedBrowser: true });
  expect(gateway.capabilities({ ...target, version: "0.64.21" })).toMatchObject({ embeddedBrowser: false });
  await expect(gateway.openView({ url: "http://127.0.0.1:8420/launch?ticket=x", kind: "document", focus: true, target })).rejects.toMatchObject({ code: "bridge_relaunch_required" });
  expect(browserOpens).toEqual([]);
});

test("requires the inherited signed cmux capability to bootstrap callbacks", async () => {
  const { config } = await fixture("bootstrap");
  await expect(startCmuxBridge(config, { CMUX_SOCKET_PATH: "/tmp/cmux.sock" })).rejects.toMatchObject({
    code: "bridge_bootstrap_unsupported",
  });
  expect(await cmuxBridgeStatus(config)).toMatchObject({
    running: false,
    callbackPlacementReady: false,
    issue: { code: "bridge_relaunch_required" },
  });
});

test("rejects an older cmux version before spawning a bridge", async () => {
  const { config } = await fixture("unsupported-build");
  await writeDiscovery(config, { protocol: 1, instanceId: "daemon-build", pid: process.pid, origin: "http://127.0.0.1:8422", startedAt: new Date().toISOString() });
  const directory = join(config.runtimeDir, "bin");
  await mkdir(directory);
  const executable = join(directory, "cmux");
  await writeFile(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'cmux 0.64.21 (${SUPPORTED_CMUX_BUILD + 1}) [${SUPPORTED_CMUX_COMMIT}]'; else echo '{}'; fi
`);
  await chmod(executable, 0o700);
  await expect(startCmuxBridge(config, {
    PATH: `${directory}:/usr/bin:/bin`,
    CMUX_SOCKET_PATH: "/tmp/cmux-unsupported.sock",
    CMUX_SOCKET_CAPABILITY: "in-memory-only",
    CMUX_WORKSPACE_ID: "22222222-2222-4222-8222-222222222222",
    CMUX_SURFACE_ID: "33333333-3333-4333-8333-333333333333",
  })).rejects.toMatchObject({ code: "unsupported_version", status: 400 });
  expect(await readCmuxBridge(config)).toBeNull();
});

// macOS only: cmux is a macOS app, and the test follows macOS reader URLs.
test.skipIf(process.platform !== "darwin").each([
  [MINIMUM_CMUX_VERSION, SUPPORTED_CMUX_BUILD, SUPPORTED_CMUX_COMMIT],
  ["0.64.24", 104, "f5da007dd"],
] as const)("runs detached callback placement on cmux %s", async (version, build, commit) => {
  const directory = await mkdtemp(join("/tmp", "tether-cmux-bridge-process-"));
  directories.push(directory);
  const config = resolveConfig({ profile: "process", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, accountCheck: { status: "checked" }, startupGraceMs: 600_000, web: () => new Response("web"), restart: async () => { await daemon.stop(); } });
  daemons.push(daemon);
  await daemon.ready;

  const ids = {
    window: "11111111-1111-4111-8111-111111111111",
    workspace: "22222222-2222-4222-8222-222222222222",
    surface: "33333333-3333-4333-8333-333333333333",
    pane: "44444444-4444-4444-8444-444444444444",
    created: "55555555-5555-4555-8555-555555555555",
  };
  const bin = join(directory, "bin");
  const log = join(directory, "cmux.log");
  const versionFile = join(directory, "cmux-version.txt");
  const executable = join(bin, "cmux");
  await mkdir(bin);
  await writeFile(versionFile, `cmux ${version} (${build}) [${commit}]\n`);
  await writeFile(executable, `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$*" in
  *--version*) /bin/cat '${versionFile}' ;;
  *identify*) echo '{"caller":{"window_id":"${ids.window}","workspace_id":"${ids.workspace}","surface_id":"${ids.surface}","surface_type":"terminal"},"focused":{"window_id":"${ids.window}","workspace_id":"${ids.workspace}","surface_id":"${ids.surface}"}}' ;;
  *tree*) echo '{"windows":[{"id":"${ids.window}","workspaces":[{"id":"${ids.workspace}","panes":[{"id":"${ids.pane}","surfaces":[{"id":"${ids.surface}","type":"terminal","title":"shell"}]}]}]}]}' ;;
  *'rpc browser.open_split'*) echo '{"window_id":"${ids.window}","workspace_id":"${ids.workspace}","source_pane_id":"${ids.pane}","target_pane_id":"${ids.pane}","surface_id":"${ids.created}","created_split":true,"placement_strategy":"split_right","show_omnibar":false}' ;;
  *new-surface*) echo '{"dock_surface_id":"66666666-6666-4666-8666-666666666666"}' ;;
  *rename-tab*) echo '{"surface_id":"${ids.created}"}' ;;
  *ping*) echo 'PONG' ;;
  *) echo '{}' ;;
esac
`);
  await chmod(executable, 0o700);

  bridgeConfigs.push(config);
  const bridgeEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    TMPDIR: process.env.TMPDIR,
    CMUX_SOCKET_PATH: join(directory, "cmux.sock"),
    CMUX_SOCKET_CAPABILITY: "in-memory-only",
    CMUX_WORKSPACE_ID: ids.workspace,
    CMUX_SURFACE_ID: ids.surface,
  };
  const buildOptions = { cmuxVersion: version, cmuxBuild: build, cmuxCommit: commit };
  const started = await Promise.all([
    startCmuxBridge(config, bridgeEnv, buildOptions),
    startCmuxBridge(config, bridgeEnv, buildOptions),
  ]);
  expect(started[0]?.instanceId).toBe(started[1]?.instanceId);
  const firstRecord = await readCmuxBridge(config);
  expect(firstRecord).toMatchObject({ cmuxVersion: version, cmuxBuild: build, cmuxCommit: commit });
  expect(firstRecord?.cmuxSocketFingerprint).toBe(fingerprintCmuxSocket(bridgeEnv.CMUX_SOCKET_PATH));

  const replacementSocket = join(directory, "another-cmux.sock");
  await startCmuxBridge(config, { ...bridgeEnv, CMUX_SOCKET_PATH: replacementSocket }, buildOptions);
  const replacementRecord = await readCmuxBridge(config);
  expect(replacementRecord?.instanceId).not.toBe(firstRecord?.instanceId);
  expect(replacementRecord?.cmuxSocketFingerprint).toBe(fingerprintCmuxSocket(replacementSocket));

  const recordText = await readFile(config.cmuxBridgePath, "utf8");
  expect(recordText).not.toContain("in-memory-only");
  expect(recordText).not.toContain(replacementSocket);
  if (process.platform === "darwin") {
    // Same-account callers pass the account check; a web page (any Origin) and a foreign Host do not.
    expect((await fetch(`${replacementRecord!.origin}/health`, { headers: { origin: "https://example.com" } })).status).toBe(401);
    expect((await fetch(`${replacementRecord!.origin}/health`, { headers: { host: "attacker.example" } })).status).toBe(401);
  } else expect((await fetch(`${replacementRecord!.origin}/health`)).status).toBe(401);
  await openThroughCmuxBridge(config, {
    url: `${daemon.origin}/launch?ticket=opaque`,
    kind: "document",
    focus: false,
    allowFocusedFallback: false,
    target: { host: "cmux", version, build: String(build), commit: commit, windowId: ids.window, workspaceId: ids.workspace, surfaceId: ids.surface },
  });
  // A reader captured before a compatible cmux upgrade remains usable.
  await openThroughCmuxBridge(config, {
    url: `${daemon.origin}/launch?ticket=pre-upgrade-reader`, kind: "document", focus: false,
    target: { host: "cmux", version: MINIMUM_CMUX_VERSION, build: String(SUPPORTED_CMUX_BUILD), commit: SUPPORTED_CMUX_COMMIT,
      windowId: ids.window, workspaceId: ids.workspace, surfaceId: ids.surface },
  });
  // Replace the fake host's live tree with a reader; the bridge must forward
  // source-pane placement and native local-file requests without losing context.
  const document = join(directory, "reader.md"), linkedDocument = join(directory, "linked.md");
  await writeFile(document, "# Reader\n\n[Linked](linked.md)\n"); await writeFile(linkedDocument, "# Linked\n");
  const sourceTarget = { host: "cmux", version, build: String(build), commit, windowId: ids.window, workspaceId: ids.workspace, surfaceId: ids.surface };
  const reader = await controlLaunch(config, document, sourceTarget);
  const readerUrl = reader.url;
  expect(new URL(readerUrl).pathname).toMatch(/^\/s\/[A-Za-z0-9_-]+\/$/);
  const executableBody = await readFile(executable, "utf8");
  await writeFile(executable, executableBody.replace('"type":"terminal","title":"shell"', `"type":"browser","url":"${readerUrl}"`));
  const target = { host: "cmux", version, build: String(build), commit: commit, windowId: ids.window, workspaceId: ids.workspace, surfaceId: ids.surface };
  await openThroughCmuxBridge(config, { url: `${daemon.origin}/launch?ticket=linked`, kind: "document", focus: true,
    targetPolicy: "source-pane", sourceUrl: readerUrl, target });
  await openThroughCmuxBridge(config, { url: readerUrl, kind: "document", focus: false, target });
  expect(await readFile(log, "utf8")).not.toContain("rename-tab");
  const folio = await controlRecentsLaunch(config, target);
  await openThroughCmuxBridge(config, { url: folio.url, kind: "recents", focus: false, target });
  const linked = await fetch(new URL("api/open", readerUrl), { method: "POST", headers: { origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ target: "linked.md", format: "markdown" }) });
  expect(linked.status).toBe(200);
  const openedFromFolio = await fetch(new URL("api/open", folio.url), { method: "POST", headers: { origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ path: document }) });
  expect(openedFromFolio.status).toBe(200);
  for (const [url, kind] of [
    [readerUrl, "recents"], [folio.url, "document"],
    [`${daemon.origin}/s/bad%20id/`, "document"],
    [`${readerUrl}?ticket=unexpected`, "document"],
    // Only fragments of the shape a reader link produces pass.
    [`${readerUrl}#a/b`, "document"],
    [`${daemon.origin}/r/folio/?instance=old`, "recents"],
    [`${daemon.origin}/r/folio/?instance=${daemon.instanceId}&extra=1`, "recents"],
    [readerUrl.replace(daemon.origin, "https://example.com"), "document"],
  ] as const) await expect(openThroughCmuxBridge(config, { url, kind, focus: false, target })).rejects.toMatchObject({ code: "invalid_request" });
  await openThroughCmuxBridge(config, { url: `${readerUrl}#tether-threads`, kind: "document", focus: false, target });
  // A heading link from a cmux reader reaches cmux with its fragment unchanged.
  await writeFile(linkedDocument, "# Linked\n\n## Second Heading\n");
  const headingLink = await fetch(new URL("api/open", readerUrl), { method: "POST", headers: { origin: daemon.origin, "content-type": "application/json" }, body: JSON.stringify({ target: "linked.md#Second Heading", format: "wikilink" }) });
  expect(headingLink.status).toBe(200);
  await openLocalFileThroughCmuxBridge(config, { path: "/tmp/transcript with spaces.txt", sourceUrl: readerUrl, target });
  await expect(openLocalFileThroughCmuxBridge(config, { path: "/tmp/transcript.txt", sourceUrl: "https://example.com/s/reader/", target })).rejects.toMatchObject({ code: "invalid_target" });
  const commands = await readFile(log, "utf8");
  expect(commands).toContain("tree --all");
  expect(commands).toContain("open /tmp/transcript with spaces.txt");
  expect(commands).toContain("ping");
  expect(commands).toContain("rpc browser.open_split");
  expect(commands.split("\n").filter(line => / navigate /.test(line)).at(-1)).toMatch(/ navigate http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+\/#Second%20Heading$/);
  expect(commands).toContain('"show_omnibar":false');
  expect(commands).not.toContain("in-memory-only");
  await expect(openThroughCmuxBridge(config, {
    url: "https://example.com/launch?ticket=opaque",
    kind: "document",
    focus: true,
    target: { host: "cmux", version, build: String(build), commit: commit, windowId: ids.window, workspaceId: ids.workspace, surfaceId: ids.surface },
  })).rejects.toMatchObject({ code: "invalid_request", status: 400 });
  // Folio's restart route must preserve the bridge before stopping the daemon.
  // Exercise the same preparation, then a gap longer than its watchdog period.
  // A caller without the token (Linux) or from a web page (macOS) is refused.
  expect((await fetch(`${replacementRecord!.origin}/prepare-restart`, { method: "POST", body: "{}", ...(process.platform === "darwin" ? { headers: { origin: "https://example.com" } } : {}) })).status).toBe(401);
  const controlToken = await ensureControlToken(config);
  expect((await fetch(`${replacementRecord!.origin}/prepare-restart`, {
    method: "POST", headers: { authorization: `Bearer ${controlToken}` },
    body: JSON.stringify({ daemonInstanceId: "wrong-instance" }),
  })).status).toBe(409);
  let current = daemon;
  for (let iteration = 0; iteration < 2; iteration++) {
    const launch = await controlRecentsLaunch(config, target);
    const exchange = await fetch(launch.url, { redirect: "manual" });
    const cookie = exchange.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
    const serviceUrl = new URL("api/service", new URL(exchange.headers.get("location") ?? launch.url, current.origin));
    const response = await fetch(serviceUrl, {
      method: "POST", headers: { cookie, origin: current.origin, "content-type": "application/json" },
      body: JSON.stringify({ action: "restart" }),
    });
    expect(response.status).toBe(200);
    const oldOrigin = current.origin;
    await current.closed;
    if (iteration === 0) await Bun.sleep(10_100);
    expect(await readCmuxBridge(config)).not.toBeNull();
    await expect(openThroughCmuxBridge(config, {
      url: `${oldOrigin}/launch?ticket=during-restart`, kind: "document", focus: false, target,
    })).rejects.toMatchObject({ code: "bridge_relaunch_required" });
    current = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web"), restart: async () => { await current.stop(); } });
    daemons.push(current);
    await current.ready;
    // Opening immediately must renew the binding without waiting for a timer.
    await openThroughCmuxBridge(config, {
      url: `${current.origin}/launch?ticket=after-restart`, kind: "document", focus: false, target,
    });
    expect(await cmuxBridgeHealthy(config, current.instanceId)).toBe(true);
    expect(await readCmuxBridge(config)).toMatchObject({ instanceId: replacementRecord!.instanceId, daemonInstanceId: current.instanceId });
    if (oldOrigin !== current.origin) await expect(openThroughCmuxBridge(config, {
      url: `${oldOrigin}/launch?ticket=obsolete`, kind: "document", focus: false, target,
    })).rejects.toMatchObject({ code: "invalid_request" });
  }
  // Compatible host updates change diagnostics, never authorization policy.
  await writeFile(versionFile, `cmux 0.65.0 (${build + 1}) [abcdef123]\n`);
  expect(await cmuxBridgeStatus(config)).toMatchObject({
    running: true, callbackPlacementReady: true, cmuxVersion: "0.65.0", cmuxBuild: build + 1, cmuxCommit: "abcdef123",
  });
  const unchanged = await startCmuxBridge(config, { ...bridgeEnv, CMUX_SOCKET_PATH: replacementSocket }, buildOptions);
  expect(unchanged?.instanceId).toBe(replacementRecord!.instanceId);
  await openThroughCmuxBridge(config, {
    url: `${current.origin}/launch?ticket=still-valid-shape`, kind: "document", focus: false, target,
  });
  await writeFile(versionFile, 'cmux 0.64.21 (1) [abcdef]\n');
  expect(await cmuxBridgeStatus(config)).toMatchObject({ running: true, callbackPlacementReady: false, issue: { code: "unsupported_version" } });
  await writeFile(versionFile, `cmux ${version} (${build}) [${commit}]\n`);
  // An unavailable host must not destroy its retained in-memory capability.
  const onlineExecutable = await readFile(executable, "utf8");
  await writeFile(executable, onlineExecutable.replace("case \"$*\" in", "echo 'socket not found' >&2; exit 1\ncase \"$*\" in"));
  expect((await cmuxBridgeStatus(config)).callbackPlacementReady).toBe(false);
  expect((await readCmuxBridge(config))?.instanceId).toBe(replacementRecord!.instanceId);
  await writeFile(executable, onlineExecutable);
  expect((await cmuxBridgeStatus(config)).callbackPlacementReady).toBe(true);
  await current.stop();
  const unplanned = createDaemon({ config, startupGraceMs: 600_000 });
  daemons.push(unplanned); await unplanned.ready;
  await openThroughCmuxBridge(config, {
    url: `${unplanned.origin}/launch?ticket=unplanned`, kind: "document", focus: false, target,
  });
  expect(await readCmuxBridge(config)).toMatchObject({ instanceId: replacementRecord!.instanceId, daemonInstanceId: unplanned.instanceId });
  const diagnostics = await readFile(join(config.runtimeDir, "cmux-bridge.log"), "utf8");
  expect(diagnostics).toContain("attached:");
  expect(diagnostics).not.toContain("recovery:");
  expect(diagnostics).not.toContain('"inspected":');
  expect(diagnostics).not.toContain(bridgeEnv.CMUX_SOCKET_CAPABILITY);
  expect(diagnostics).not.toContain(controlToken);
  expect(diagnostics).not.toContain(readerUrl);
  const impostor = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ service: "other" }) });
  servers.push(impostor);
  await writeDiscovery(config, { protocol: 1, instanceId: "impostor", pid: process.pid, origin: `http://127.0.0.1:${impostor.port}`, startedAt: new Date().toISOString() });
  await expect(openThroughCmuxBridge(config, {
    url: `http://127.0.0.1:${impostor.port}/launch?ticket=x`, kind: "document", focus: false, target,
  })).rejects.toMatchObject({ code: "bridge_relaunch_required" });

}, 20_000);

test("a relaunched cmux socket gets a new fingerprint", async () => {
  const directory = await mkdtemp(join("/tmp", "tether-cmux-socket-"));
  try {
    const socket = join(directory, "cmux.sock");
    await writeFile(socket, "");
    const first = fingerprintCmuxSocket(socket);
    expect(fingerprintCmuxSocket(socket)).toBe(first);
    await rm(socket); await Bun.sleep(5); await writeFile(socket, "");
    expect(fingerprintCmuxSocket(socket)).not.toBe(first);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("bridge leaves initial and late-restored panes to the shared shell", async () => {
  const { config } = await fixture("delayed-panels");
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const urls: string[] = [];
  for (let i = 0; i < 2; i++) {
    const launch = await controlRecentsLaunch(config);
    const response = await fetch(launch.url, { redirect: "manual" });
    urls.push(new URL(response.headers.get("location")!, daemon.origin).href);
  }
  const bin = join(config.runtimeDir, "bin"); await mkdir(bin);
  const treeFile = join(bin, "tree.json");
  const evaluations = join(bin, "evaluations");
  const window = "11111111-1111-4111-8111-111111111111";
  const workspace = "22222222-2222-4222-8222-222222222222";
  const surface = "33333333-3333-4333-8333-333333333333";
  const late = "55555555-5555-4555-8555-555555555555";
  const tree = (includeLate: boolean) => JSON.stringify({ windows: [{ id: window, workspaces: [{ id: workspace,
    panes: [{ id: "44444444-4444-4444-8444-444444444444", surfaces: [
      { id: surface, type: "browser", url: urls[0] },
      ...(includeLate ? [{ id: late, type: "browser", url: urls[1] }] : []),
    ] }],
  }] }] });
  await writeFile(treeFile, tree(false));
  const executable = join(bin, "cmux");
  await writeFile(executable, `#!/bin/sh
case "$*" in
  *--version*) echo 'cmux ${MINIMUM_CMUX_VERSION} (${SUPPORTED_CMUX_BUILD}) [${SUPPORTED_CMUX_COMMIT}]' ;;
  *identify*) echo '{"caller":{"window_id":"${window}","workspace_id":"${workspace}","surface_id":"${surface}","surface_type":"terminal"}}' ;;
  *tree*) /bin/cat '${treeFile}' ;;
  *events*) exec /bin/sleep 60 ;;
  *eval*)
    case "$*" in
      *${late}*) echo late >> '${evaluations}'; echo '{"value":"authorization_required"}' ;;
      *) echo mounted >> '${evaluations}'; echo '{"value":"mounted"}' ;;
    esac ;;
  *ping*) echo PONG ;;
  *) echo '{}' ;;
esac
`);
  await chmod(executable, 0o700);
  bridgeConfigs.push(config);
  await startCmuxBridge(config, {
    PATH: `${bin}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR,
    CMUX_SOCKET_PATH: join(bin, "cmux.sock"), CMUX_SOCKET_CAPABILITY: "in-memory-only",
    CMUX_WORKSPACE_ID: workspace, CMUX_SURFACE_ID: surface,
  }, { cmuxVersion: MINIMUM_CMUX_VERSION, cmuxBuild: SUPPORTED_CMUX_BUILD, cmuxCommit: SUPPORTED_CMUX_COMMIT });
  await Bun.sleep(600);
  await writeFile(treeFile, tree(true));
  await Bun.sleep(1100);
  expect(await Bun.file(evaluations).exists()).toBe(false);
  expect(await readFile(join(config.runtimeDir, "cmux-bridge.log"), "utf8")).not.toContain("recovery:");
}, 10_000);

test("bridge exits as soon as cmux's socket is replaced, without waiting on a timer", async () => {
  const { config } = await fixture("socket-replaced");
  const daemon = createDaemon({ config, startupGraceMs: 600_000 });
  daemons.push(daemon); await daemon.ready;
  const bin = join(config.runtimeDir, "bin"); await mkdir(bin);
  const socket = join(bin, "cmux.sock"); await writeFile(socket, "");
  const window = "11111111-1111-4111-8111-111111111111", workspace = "22222222-2222-4222-8222-222222222222", surface = "33333333-3333-4333-8333-333333333333";
  const executable = join(bin, "cmux");
  await writeFile(executable, `#!/bin/sh
case "$*" in
  *--version*) echo 'cmux ${MINIMUM_CMUX_VERSION} (${SUPPORTED_CMUX_BUILD}) [${SUPPORTED_CMUX_COMMIT}]' ;;
  *identify*) echo '{"caller":{"window_id":"${window}","workspace_id":"${workspace}","surface_id":"${surface}","surface_type":"terminal"}}' ;;
  *tree*) echo '{"windows":[]}' ;;
  *events*) exec /bin/sleep 60 ;;
  *ping*) echo PONG ;;
  *) echo '{}' ;;
esac
`);
  await chmod(executable, 0o700);
  bridgeConfigs.push(config);
  await startCmuxBridge(config, {
    PATH: `${bin}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR,
    CMUX_SOCKET_PATH: socket, CMUX_SOCKET_CAPABILITY: "in-memory-only",
    CMUX_WORKSPACE_ID: workspace, CMUX_SURFACE_ID: surface,
  }, { cmuxVersion: MINIMUM_CMUX_VERSION, cmuxBuild: SUPPORTED_CMUX_BUILD, cmuxCommit: SUPPORTED_CMUX_COMMIT });
  expect(await readCmuxBridge(config)).not.toBeNull();
  // A new cmux process recreates its socket at the same path.
  await rm(socket); await Bun.sleep(5); await writeFile(socket, "");
  const deadline = Date.now() + 3000;
  while (await readCmuxBridge(config)) { if (Date.now() > deadline) throw new Error("bridge still running"); await Bun.sleep(20); }
  expect(await readFile(join(config.runtimeDir, "cmux-bridge.log"), "utf8")).toContain("exited: cmux relaunched");
}, 10_000);
