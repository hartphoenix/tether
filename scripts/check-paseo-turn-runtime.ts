import "./no-system-browser";
import { mkdtemp, mkdir, writeFile, copyFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { controlRequest, discoverDaemon, ensureDaemon } from "../src/server/lifecycle";
import { readDiscovery, resolveConfig } from "../src/server/config";
import { hasCompletedReceipt } from "../integrations/paseo/chat/receipts";
import { buildPaseoPlugin } from "./build-paseo-plugin";

// Uses a disposable Paseo daemon and deterministic provider; no model is called.
const cli = process.argv[2] ?? "/Applications/Paseo.app/Contents/Resources/bin/paseo";
const scratch = await mkdtemp("/tmp/tether-go-runtime-");
console.log(`Isolated runtime scratch: ${scratch}`);
const home = join(scratch, "paseo"), plugin = join(scratch, "plugin");
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: "/tmp", HOME: join(scratch, "user"), PASEO_HOME: home,
  TETHER_PROFILE: "go-runtime", TETHER_CONFIG_DIR: join(scratch, "tether-config"), TETHER_RUNTIME_DIR: join(scratch, "tether-runtime"),
  TETHER_SUPPRESS_BROWSER: "1" };
const provider = join(scratch, "provider");
const tetherConfig = resolveConfig({ profile: "go-runtime", configDir: env.TETHER_CONFIG_DIR, runtimeDir: env.TETHER_RUNTIME_DIR });
async function run(executable: string, args: string[], extra = {}) {
  const child = Bun.spawn([executable, ...args], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 60_000);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code) throw new Error(`Isolated runtime check failed: ${out} ${err}`);
    return out;
  } finally { clearTimeout(timer); }
}
const host = (...args: string[]) => run(cli, [...args, "--home", home]);
const probe = join(scratch, "probe.cjs");
// Connects as the plugin's adapter does, resolving the same host-installed modules.
const resources = resolve(cli, "../..");
const probeSource = `
const { pathToFileURL } = require("node:url");
(async () => {
  const sdk = await import(${JSON.stringify(pathToFileURL(resolve("integrations/paseo/server/turn-sdk.ts")).href)});
  const modules = await sdk.loadHostModules(${JSON.stringify(join(resources, "app.asar/node_modules/@getpaseo/server/package.json"))});
  const client = await sdk.connectHostClient(modules, ${JSON.stringify(home)});
  try {
    if (process.argv[3] === "create") {
      const agents = [];
      for (let i=0;i<4;i++) agents.push(await client.createAgent({provider:"tether-go-fixture",model:"fixture",cwd:${JSON.stringify(scratch)},title:"Tether transport fixture "+i}));
      process.stdout.write(JSON.stringify(agents.map(agent=>agent.id))); return;
    }
    if (process.argv[3] === "list") {
      const page = await client.fetchAgents({ filter: { includeArchived: false } });
      process.stdout.write(JSON.stringify(page.entries.map(entry => ({ id: entry.agent.id, workspaceId: entry.agent.workspaceId, provider: entry.agent.provider, model: entry.agent.model })))); return;
    }
    if (process.argv[3] === "metadata") {
      const result = await client.fetchAgent(process.argv[4]);
      process.stdout.write(JSON.stringify(result)); return;
    }
    if (process.argv[3] === "timeline") {
      const page = await client.fetchAgentTimeline(process.argv[4],{direction:"tail",limit:128,projection:"canonical"});
      process.stdout.write(JSON.stringify(page.entries.filter(entry=>entry.item.type==="user_message").map(entry=>entry.item))); return;
    }
    if (process.argv[3] === "reconnect") {
      process.stdout.write(JSON.stringify(await client.invokePluginRpc("tether","tether.reconnect",{}))); return;
    }
    if (process.argv[3] === "connection") {
      process.stdout.write(JSON.stringify(await client.invokePluginRpc("tether","tether.turn-status",{}))); return;
    }
    let last;
    const deadline = Date.now() + Number(process.argv[5] ?? 10000);
    while (Date.now() < deadline) {
      const state = await client.invokePluginRpc("tether","tether.turn-status",{}).catch(()=>null);
      last = state;
      if (state?.connected && state.connections >= Number(process.argv[2] ?? 1)) { process.stdout.write(JSON.stringify(state)); return; }
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    throw Error("Plugin did not establish its host-owned turn connection: "+JSON.stringify(last));
  } finally { await client.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
`;
const inspect = (minimum = 1, mode = "status", agent = "", timeoutMs = 10_000) => run(join(resources, "../Frameworks/Paseo Helper.app/Contents/MacOS/Paseo Helper"),
  [join(resources, "app.asar.unpacked/dist/daemon/node-entrypoint-runner.js"), "node-script", probe, String(minimum), mode, agent, String(timeoutMs)],
  { ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production" });
async function stopTether(): Promise<void> {
  await run(resolve("tether"), ["daemon", "stop"]);
  for (let attempt = 0; attempt < 100 && await readDiscovery(tetherConfig); attempt++) await Bun.sleep(50);
  assert.equal(await readDiscovery(tetherConfig), null, "Deliberate quit must finish stopping");
}

let startAttempted = false;
async function checkRuntime(): Promise<string> {
  await mkdir(home, { recursive: true });
  await mkdir(join(scratch, "user"));
  await mkdir(env.TETHER_CONFIG_DIR);
  await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: join(home, "daemon.sock") }, pluginsEnabled: true }));
  await mkdir(join(home, "plugin-settings/tether"), { recursive: true });
  await writeFile(join(home, "plugin-settings/tether/tether.json"), JSON.stringify({ version: 1, values: { tetherPath: resolve("tether"), profile: "go-runtime", buttons: true, readerPanels: true } }));
  await buildPaseoPlugin(plugin, "0.0.0");
  await mkdir(provider);
  await writeFile(join(provider, "paseo-plugin.json"), JSON.stringify({ id: "tether-go-fixture", requirements: { paseo: ">=0.16.0" } }));
  await copyFile(resolve("scripts/fixtures/turn-provider.ts"), join(provider, "index.server.ts"));
  await writeFile(probe, probeSource);
  const version = (await host("--version")).trim();
  startAttempted = true;
  await host("daemon", "start", "--timeout", "30");
  await host("plugin", "install", plugin, "--json");
  await host("plugin", "install", provider, "--json");
  const first = JSON.parse(await inspect());
  assert.ok(first.hostId);
  const agents: string[] = JSON.parse(await inspect(1, "create"));
  const creatorPath = join(scratch, "created.md"), creatorBody = join(scratch, "created-body.txt");
  await writeFile(creatorBody, "# Creator fixture\n");
  // An agent writes its document with its own tools, then adds it, which gives it a Go button.
  await writeFile(creatorPath, await Bun.file(creatorBody).text());
  const created = JSON.parse(await run(resolve("tether"), ["add", creatorPath, "--name", "Creator fixture", "--json"], { PASEO_AGENT_ID: agents[3], TETHER_PASEO_HOST_ID: first.hostId }));
  assert.equal(created.ok, true);
  assert.equal(created.data.go[0].registered, true);
  assert.equal(created.data.go[0].name, "Creator fixture");
  assert.equal((await controlRequest<any>(tetherConfig, "/control/turn/status", { path: creatorPath })).agents[0].agentId, `paseo:${agents[3]}`);
  assert.deepEqual(JSON.parse(await inspect(1, "timeline", agents[3])), [], "Adding must not send a turn");
  const paths = [join(scratch, "one.md"), join(scratch, "two.md")];
  for (let i=0;i<2;i++) {
    await writeFile(paths[i]!, "# Disposable transport check\n");
    await controlRequest(tetherConfig, "/control/add", { doc: paths[i], name: `Transport fixture ${i}`, agent: `paseo:${agents[i]}`, hostId: first.hostId });
  }
  const signal = await controlRequest<any>(tetherConfig, "/control/turn/send", { path: paths[0], agentId: `paseo:${agents[0]}` });
  let ready = false;
  for (let i=0;i<80;i++) {
    const state = await controlRequest<any>(tetherConfig, "/control/turn/status", { path: paths[0] });
    if (state.agents[0]?.state === "ready") { ready = true; break; }
    await Bun.sleep(100);
  }
  assert.ok(ready, "Delivered fixture turn must restore readiness");
  const inputs = JSON.parse(await inspect(1, "timeline", agents[0]));
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0].text.includes(signal.signalId));
  assert.equal(inputs[0].clientMessageId ?? inputs[0].messageId, signal.signalId);
  assert.deepEqual(JSON.parse(await inspect(1, "timeline", agents[1])), []);
  const text = inputs[0].text;
  assert.equal(await hasCompletedReceipt(home, first.hostId, agents[0]!, {
    id: signal.signalId, messageId: signal.signalId, text, prose: "", state: "dispatching", attachments: [], draftIds: [],
    wire: JSON.stringify({ text, options: { messageId: signal.signalId, activeTurnBehavior: "steer" } }),
  }), true);
  const firstDocument = (await controlRequest<any>(tetherConfig, "/control/folio/list", {})).files.find((file: { path: string }) => file.path.endsWith("/one.md")).id;
  const takeover = await controlRequest<any>(tetherConfig, "/control/turn/adapter", { action: "agent-menu", hostId: first.hostId, input: { action: "prompt", documentId: firstDocument, agentId: `paseo:${agents[0]}`, workspaceId: "workspace" } });
  await controlRequest(tetherConfig, "/control/join", { handoff: /handoff:[a-f0-9-]{36}/.exec(takeover.prompt)![0], agent: `paseo:${agents[2]}`, hostId: first.hostId });
  const replacement = await controlRequest<any>(tetherConfig, "/control/turn/send", { path: paths[0], agentId: `paseo:${agents[0]}` });
  let replacementReady = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await controlRequest<any>(tetherConfig, "/control/turn/status", { path: paths[0] })).agents[0]?.state === "ready") { replacementReady = true; break; }
    await Bun.sleep(200);
  }
  assert.ok(replacementReady, "Replacement session must complete the role's turn");
  const replacementInputs = JSON.parse(await inspect(1, "timeline", agents[2]));
  assert.equal(replacementInputs.length, 1);
  assert.ok(replacementInputs[0].text.includes(replacement.signalId));
  assert.equal(JSON.parse(await inspect(1, "timeline", agents[0])).length, 1, "Retired session must receive no new invitation");
  await host("plugin", "disable", "tether", "--json");
  const held = await controlRequest<any>(tetherConfig, "/control/turn/send", { path: paths[1], agentId: `paseo:${agents[1]}` });
  await run(resolve("tether"), ["daemon", "stop"]);
  // Explicitly start the isolated authority, then let the host restore its saved invitation.
  await Bun.sleep(200);
  const offline = (await controlRequest<any>(tetherConfig, "/control/turn/status", { path: paths[1] })).agents[0];
  assert.equal(offline.state, "underway");
  assert.equal(offline.signalId, held.signalId, "Restart must retain the original unsent invitation");
  assert.match(offline.reason, /disconnected/);
  assert.deepEqual(JSON.parse(await inspect(1, "timeline", agents[1])), [], "Disconnected adapter must not dispatch the held invitation");
  await host("plugin", "enable", "tether", "--json"); await inspect();
  let restoredReady = false;
  for (let i=0;i<80;i++) {
    if ((await controlRequest<any>(tetherConfig, "/control/turn/status", { path: paths[1] })).agents[0]?.state === "ready") { restoredReady = true; break; }
    await Bun.sleep(100);
  }
  assert.ok(restoredReady, "Held invitation must resume after authority restart and plugin enable");
  const restoredInputs = JSON.parse(await inspect(1, "timeline", agents[1]));
  assert.equal(restoredInputs.length, 1); assert.ok(restoredInputs[0].text.includes(held.signalId));
  await host("plugin", "reload", "tether", "--json");
  assert.equal(JSON.parse(await inspect()).hostId, first.hostId);
  const beforeRestart = JSON.parse(await inspect());
  // A service gap is recoverable automatically; daemon stop is a deliberate quit.
  await controlRequest(tetherConfig, "/control/stop", { deliberate: false }, { start: false });
  assert.equal(JSON.parse(await inspect(beforeRestart.connections + 1)).hostId, first.hostId);
  const beforeQuit = JSON.parse(await inspect());
  await stopTether();
  const stoppedAt = performance.now();
  while (performance.now() - stoppedAt < 60_000) {
    assert.equal(await discoverDaemon(tetherConfig), null, "Background Paseo reconnect must not undo deliberate quit");
    await Bun.sleep(1000);
  }
  const stopped = JSON.parse(await inspect(1, "connection"));
  assert.equal(stopped.connected, false);
  assert.equal(stopped.connections, beforeQuit.connections, "Stopped profile must not acquire a new turn connection");
  // Starting Tether outside Paseo doesn't reconnect the plugin; a person's Reconnect does. A backed-off adapter may take 30 seconds.
  await ensureDaemon({ config: tetherConfig });
  await Bun.sleep(2000);
  assert.equal(JSON.parse(await inspect(1, "connection")).connected, false, "The plugin waits for a person after a deliberate quit");
  await inspect(1, "reconnect");
  assert.equal(JSON.parse(await inspect(beforeQuit.connections + 1, "status", "", 35_000)).hostId, first.hostId);
  console.log("Isolated Paseo: ordinary service gap reconnects automatically; deliberate quit remains stopped for 60 seconds; a person's reconnect restores it after a start.");
  await host("daemon", "stop");
  await host("daemon", "start", "--timeout", "30");
  assert.equal(JSON.parse(await inspect()).hostId, first.hostId);
  // Read metadata before timeline: timeline itself would restore the session.
  for (const [index, recipient] of [[0, agents[2]], [1, agents[1]]] as const) {
    const metadata = JSON.parse(await inspect(1, "metadata", recipient));
    assert.equal(metadata.agent.status, "closed", "Restart must leave the provider closed until Go");
    assert.ok(!metadata.agent.archivedAt);
    if (index === 1) await controlRequest(tetherConfig, "/control/add", { doc: paths[index], agent: `paseo:${agents[1]}`, hostId: first.hostId });
    const resumed = await controlRequest<any>(tetherConfig, "/control/turn/send", { path: paths[index], agentId: `paseo:${agents[index]}` });
    let completed = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      const state = await controlRequest<any>(tetherConfig, "/control/turn/status", { path: paths[index] });
      if (state.agents[0]?.state === "ready") { completed = true; break; }
      await Bun.sleep(100);
    }
    assert.ok(completed, "Go must restore and complete the same closed session");
    const timeline = JSON.parse(await inspect(1, "timeline", recipient));
    assert.equal(timeline.filter((item: any) => item.text.includes(resumed.signalId)).length, 1);
  }
  // The real inventory and SDK creation path, using only the deterministic provider.
  const before = JSON.parse(await inspect(1, "list")) as { id: string; workspaceId?: string; provider: string; model: string }[];
  const workspaceId = before.find(agent => agent.id === agents[3])?.workspaceId;
  assert.ok(workspaceId, "The fixture agent belongs to a workspace");
  const document = { documentId: (await controlRequest<any>(tetherConfig, "/control/folio/list", {})).files.find((file: { path: string }) => file.path.endsWith("/created.md")).id };
  const menu = (input: object) => controlRequest<any>(tetherConfig, "/control/turn/adapter", { action: "agent-menu", hostId: first.hostId, input: { documentId: document.documentId, workspaceId, ...input } });
  let choices;
  for (let attempt = 0; attempt < 100; attempt++) {
    choices = await menu({ action: "reach" });
    if (choices.create) break;
    await Bun.sleep(200);
  }
  assert.equal(choices.create, true, "Connected inventory offers workspace creation");
  const invitation = await menu({ action: "send", create: true, operationId: "runtime-create-handoff" });
  let added: typeof before[number] | undefined, messages: any[] = [];
  for (let attempt = 0; attempt < 30; attempt++) {
    const after = JSON.parse(await inspect(1, "list")) as typeof before;
    added = after.find(agent => !before.some(prior => prior.id === agent.id));
    if (added) {
      messages = JSON.parse(await inspect(1, "timeline", added.id));
      if (messages.length) break;
    }
    await Bun.sleep(200);
  }
  assert.ok(added, "New agent was created");
  assert.equal(added.workspaceId, workspaceId);
  assert.equal(added.provider, "tether-go-fixture"); assert.equal(added.model, "fixture");
  assert.equal(messages.length, 1); assert.match(messages[0].text, / join .handoff:/);
  assert.equal(messages[0].clientMessageId ?? messages[0].messageId, invitation.signalId);
  assert.equal((await controlRequest<any>(tetherConfig, "/control/turn/status", { path: creatorPath })).agents.length, 1, "Delivery does not register the created agent");
  return version;
}

try {
  let version: string | undefined;
  try { version = await checkRuntime(); }
  finally {
    if (startAttempted) {
      const failures: unknown[] = [];
      await host("daemon", "stop").catch(cause => failures.push(cause));
      await stopTether().catch(cause => failures.push(cause));
      if (failures.length) {
        const cleanup = new AggregateError(failures, "Failed to stop the isolated runtime");
        if (version !== undefined) throw cleanup;
        console.error(cleanup);
      }
    }
  }
  await rm(scratch, { recursive: true, force: true });
  console.log(`Paseo ${version}: plugin startup without app, SDK bootstrap, plugin reload, Tether reconnect and host restart with closed-session Go delivery, creator auto-registration, selected-agent delivery, recipient signal IDs, durable receipts, held invitation recovery, completion, duplicate suppression and new workspace agent handoffs passed; zero model calls.`);
  console.log(`Removed isolated runtime scratch: ${scratch}`);
} catch (error) {
  console.error(`Retained isolated runtime scratch after failure: ${scratch}`);
  throw error;
}
