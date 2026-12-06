import "./no-system-browser";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { PASEO_CLI, paseoSandbox } from "./paseo-sandbox";

/**
 * Idle traffic of the Paseo plugin and the Tether service. A disposable Paseo daemon loads the plugin with ~40 fixture
 * agents, some holding Go roles, and one emulated desktop pump; after a settle, every service request, every Tether
 * process the plugin starts and every plugin RPC the pump makes is counted over an idle window. The only traffic allowed
 * is the long-polls (`paseo wait`, the pump) and the open Go event stream. Then one Go menu opening is checked to list
 * only its agent's documents. The Paseo app's own UI isn't run: its pump is emulated as `client/pump.ts` makes it.
 *
 * Usage: bun scripts/measure-paseo-idle.ts [--idle-seconds 600] [--settle-seconds 30] [--agents 40] [--paseo <cli>]
 */
const flag = (name: string, fallback: string) => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1]! : fallback; };
const idleMs = Number(flag("--idle-seconds", "600")) * 1000, settleMs = Number(flag("--settle-seconds", "30")) * 1000;
const agentCount = Number(flag("--agents", "40")), goAgentCount = 3, cli = flag("--paseo", PASEO_CLI);
const profile = "idle-measure";
const scratch = await mkdtemp("/tmp/tether-idle-");
console.log(`Isolated scratch: ${scratch}`);

// The plugin's Tether command: logs each invocation's arguments, then runs this checkout's launcher.
const cliLog = join(scratch, "tether-invocations.log"), launcher = join(scratch, "tether-logged");
const sandbox = paseoSandbox({ cli, scratch, profile, tetherPath: launcher });
const { env, run } = sandbox;
// The in-process service and everything it reads see only the scratch home.
Object.assign(process.env, env);
const { resolveConfig } = await import("../src/server/config");
const { createDaemon } = await import("../src/server/server");
const config = resolveConfig({ profile, configDir: env.TETHER_CONFIG_DIR, runtimeDir: env.TETHER_RUNTIME_DIR });

/** Every HTTP request the service receives, from the plugin's Tether processes and its direct turn connection alike. */
type Served = { at: number; kind: string };
const served: Served[] = [];
const kindOf = async (request: Request): Promise<string> => {
  const path = new URL(request.url).pathname;
  if (path === "/control/turn/adapter") {
    const action = await request.clone().json().then((body: any) => String(body.action), () => "?");
    return `${request.method} ${path} action=${action}`;
  }
  return `${request.method} ${path}`;
};
const serve = Bun.serve;
(Bun as any).serve = (options: any) => serve.call(Bun, { ...options, fetch(request: Request, server: unknown) {
  const entry = { at: Date.now(), kind: `${request.method} ${new URL(request.url).pathname}` };
  served.push(entry);
  void kindOf(request).then(kind => { entry.kind = kind; });
  return options.fetch.call(this, request, server);
} });
const daemon = createDaemon({ config, keepAlive: true, opener: async () => {} });
(Bun as any).serve = serve;
let pump: ReturnType<typeof Bun.spawn> | undefined;

type Invocation = { at: number; kind: string; args: string };
async function invocations(): Promise<Invocation[]> {
  const text = await readFile(cliLog, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map(line => {
    const [at, ...rest] = line.split("\t");
    const args = rest.join("\t").split(" ");
    // A command and, for command groups, its subcommand; never a path or ID.
    let kind = ["paseo", "folio"].includes(args[0]!) && args[1] && !args[1].startsWith("-") ? `${args[0]} ${args[1]}` : args[0]!;
    if (kind === "folio list") kind += args.includes("--agent-id") ? " --agent-id (one agent)" : " (whole Folio)";
    return { at: Number(at) * 1000, kind, args: rest.join("\t") };
  });
}

type Rpc = { at: number; name: string; ms: number; generation?: string; goAgents?: number; error?: string };
const rpcLog = join(scratch, "pump.log");
async function rpcs(): Promise<Rpc[]> {
  return (await readFile(rpcLog, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

const probe = join(scratch, "probe.cjs");
const probeSource = sandbox.probeSource(`
    const mode = process.argv[2];
    if (mode === "create") {
      const agents = [];
      for (let i=0;i<Number(process.argv[3]);i++) agents.push(await client.createAgent({provider:"tether-go-fixture",model:"fixture",cwd:${JSON.stringify(scratch)},title:"Idle fixture "+i}));
      process.stdout.write(JSON.stringify(agents.map(agent=>agent.id))); return;
    }
    if (mode === "status") { process.stdout.write(JSON.stringify(await client.invokePluginRpc("tether","tether.turn-status",{}))); return; }
    if (mode === "connected") {
      let last;
      for (const deadline = Date.now() + 30000; Date.now() < deadline;) {
        last = await client.invokePluginRpc("tether","tether.turn-status",{}).catch(()=>null);
        if (last?.connected) { process.stdout.write(JSON.stringify(last)); return; }
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      throw Error("Plugin did not establish its turn connection: "+JSON.stringify(last));
    }
    if (mode === "agent-documents") {
      const result = await client.invokePluginRpc("tether","tether.agent-documents",{agentId:process.argv[3],generation:process.argv[4]});
      process.stdout.write(JSON.stringify(result.rows.map(row=>row.path))); return;
    }
    // One desktop client's pump, as client/pump.ts runs it, with one theme report when it first connects.
    const log = (entry) => require("node:fs").appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify(entry)+"\\n");
    let revision = -1, generation = null, themed = false;
    let stopping = false;
    process.on("SIGTERM", () => { stopping = true; client.close().finally(() => process.exit(0)); });
    while (!stopping) {
      const at = Date.now();
      try {
        const batch = await client.invokePluginRpc("tether","tether.pump",{revision,generation,executor:true});
        revision = batch.revision; generation = batch.connection?.generation ?? null;
        log({at,name:"tether.pump",ms:Date.now()-at,generation,goAgents:Object.keys(batch.goAgents ?? {}).length});
        if (batch.connection && !themed) {
          themed = true;
          const sent = Date.now();
          await client.invokePluginRpc("tether","tether.theme",{generation,clientId:${JSON.stringify(crypto.randomUUID())},theme:"paseo-dark",tetherPath:batch.connection.tetherPath,profile:batch.connection.profile})
            .then(() => log({at:sent,name:"tether.theme",ms:Date.now()-sent}), error => log({at:sent,name:"tether.theme",ms:Date.now()-sent,error:String(error)}));
        }
        if (!batch.connection) await new Promise(resolve=>setTimeout(resolve,1000));
      } catch (error) {
        log({at,name:"tether.pump",ms:Date.now()-at,error:String(error)});
        revision = -1;
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
    }`);
const probeRun = (...args: string[]) => {
  const { command: [executable, ...rest], env: extra } = sandbox.node(probe, args);
  return run(executable!, rest, extra);
};

/** Counts by kind within [from, to), in a stable order. */
function tally(entries: { at: number; kind: string }[], from: number, to: number): [string, number][] {
  const counts = new Map<string, number>();
  for (const entry of entries) if (entry.at >= from && entry.at < to) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The long-polls and the stream phase E allows while idle; each CLI process also checks the service's health once. */
const allowed = {
  service: new Set(["POST /control/hosts/paseo/wait", "GET /health"]),
  cli: new Set(["paseo wait"]),
  rpc: new Set(["tether.pump"]),
  host: new Set(["plugin.rpc.invoke.request"]),
};

/**
 * What the scratch Paseo daemon logged in the window: every session request any client made (the pump probe, and the
 * plugin's own host client), from the metrics records whose 30 s windows fall inside it, and the Tether plugin's output.
 */
async function daemonLog(from: number, to: number) {
  const records = (await readFile(join(sandbox.home, "daemon.log"), "utf8")).split("\n").flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const requests = new Map<string, number>(), output = new Map<string, number>();
  let coveredMs = 0;
  for (const record of records) {
    if (record.msg === "ws_runtime_metrics" && record.time - record.windowMs >= from - 1000 && record.time <= to) {
      coveredMs += record.windowMs;
      for (const [type, count] of record.inboundSessionRequestTypesTop ?? []) requests.set(type, (requests.get(type) ?? 0) + count);
    }
    if (record.msg === "Plugin output" && record.pluginId === "tether" && record.time >= from && record.time < to) output.set(String(record.message), (output.get(String(record.message)) ?? 0) + 1);
  }
  const sorted = (counts: Map<string, number>) => [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { coveredMs, requests: sorted(requests), output: sorted(output) };
}

async function measure(): Promise<string> {
  await writeFile(launcher, `#!/bin/sh\nprintf '%s\\t%s\\n' "$(date +%s)" "$*" >> ${JSON.stringify(cliLog)}\nexec ${JSON.stringify(resolve("tether"))} "$@"\n`);
  await chmod(launcher, 0o755);
  await writeFile(probe, probeSource);
  await daemon.ready;
  const version = await sandbox.start();
  const first = JSON.parse(await probeRun("connected"));
  assert.ok(first.hostId, "The turn adapter reports Paseo's host ID");
  const agents: string[] = JSON.parse(await probeRun("create", String(agentCount)));
  assert.equal(agents.length, agentCount);
  // An agent writes its document, then adds it, which gives it a Go role.
  const docs = join(scratch, "docs");
  await mkdir(docs);
  for (let index = 0; index < goAgentCount; index++) {
    const path = join(docs, `go-${index}.md`);
    await writeFile(path, `# Go fixture ${index}\n`);
    const added = JSON.parse(await run(resolve("tether"), ["add", path, "--name", `Go fixture ${index}`, "--json"], { PASEO_AGENT_ID: agents[index]!, TETHER_PASEO_HOST_ID: first.hostId }));
    assert.equal(added.data.go[0].registered, true);
  }
  // Other documents in the Folio, so a whole-Folio list would differ from one agent's.
  for (let index = 0; index < 5; index++) {
    const path = join(docs, `plain-${index}.md`);
    await writeFile(path, `# Plain ${index}\n`);
    await run(resolve("tether"), ["add", path, "--json"]);
  }
  pump = Bun.spawn(sandbox.node(probe, ["pump"]).command, { env: { ...env, ...sandbox.node(probe, []).env }, stdout: "ignore", stderr: "pipe" });

  await Bun.sleep(settleMs);
  const settled = await rpcs();
  assert.ok(settled.some(entry => entry.name === "tether.theme" && !entry.error), `The pump reported its theme: ${JSON.stringify(settled)}`);
  const lastPump = [...settled].reverse().find(entry => entry.name === "tether.pump" && !entry.error);
  assert.ok((lastPump?.goAgents ?? 0) >= goAgentCount, `The wait's goAgents names the Go agents: ${JSON.stringify(lastPump)}`);
  const before = JSON.parse(await probeRun("status"));
  const from = Date.now();
  console.log(`Idle window: ${idleMs / 1000} s from ${new Date(from).toISOString()}, after a ${settleMs / 1000} s settle; ${agentCount} agents, ${goAgentCount} with Go roles.`);
  await Bun.sleep(idleMs);
  const to = Date.now();
  const after = JSON.parse(await probeRun("status"));
  const minutes = (to - from) / 60_000;

  const host = await daemonLog(from, to);
  const sections: [string, [string, number][], Set<string>][] = [
    ["Service request", tally(served, from, to), allowed.service],
    ["Tether process", tally(await invocations(), from, to), allowed.cli],
    ["Plugin RPC (pump probe)", tally((await rpcs()).map(entry => ({ at: entry.at, kind: entry.error ? `${entry.name} (failed)` : entry.name })), from, to), allowed.rpc],
    [`Paseo daemon request (ws_runtime_metrics, ${Math.round(host.coveredMs / 1000)} s covered)`, host.requests, allowed.host],
    ["Tether plugin output (daemon log)", host.output, new Set()],
  ];
  const violations: string[] = [];
  const lines = [`| Source | Kind | Count | Per minute | Allowed |`, `|---|---|---|---|---|`];
  for (const [source, rows, permitted] of sections) {
    if (!rows.length) lines.push(`| ${source} | (none) | 0 | 0 | yes |`);
    for (const [kind, count] of rows) {
      const ok = permitted.has(kind);
      if (!ok) violations.push(`${source}: ${kind} x${count}`);
      lines.push(`| ${source} | ${kind} | ${count} | ${(count / minutes).toFixed(1)} | ${ok ? "yes" : "**no**"} |`);
    }
  }
  // The Go event stream opened before the window; a reconnect would count a new connection and a new events request.
  const streamHeld = after.connected && after.connections === before.connections;
  if (!streamHeld) violations.push(`Go event stream reconnected: connections ${before.connections} -> ${after.connections}`);
  lines.push(`| Go event stream | open throughout, no reconnect | ${streamHeld ? "yes" : "**no**"} | | ${streamHeld ? "yes" : "**no**"} |`);
  console.log(`\n${lines.join("\n")}\n`);
  console.log(violations.length ? `Violations:\n${violations.map(line => `- ${line}`).join("\n")}` : "No traffic beyond the allowed long-polls and stream.");

  // A person opens one agent's Go menu: one documents list for that agent, never the whole Folio.
  const generation = (await rpcs()).reverse().find(entry => entry.generation)?.generation;
  assert.ok(generation);
  const mark = (await invocations()).length;
  const rows: string[] = JSON.parse(await probeRun("agent-documents", agents[0]!, generation));
  await Bun.sleep(3000);
  const lists = (await invocations()).slice(mark).filter(entry => entry.kind.startsWith("folio list"));
  const mine = lists.filter(entry => entry.args.includes(`--agent-id paseo:${agents[0]}`));
  console.log(`\nGo menu check: tether.agent-documents for one agent returned ${rows.length} document(s) and started ${lists.length} folio list process(es): ${lists.map(entry => entry.args).join("; ") || "none"}.`);
  assert.equal(rows.length, 1, "The agent's one document is listed");
  assert.ok(rows[0]!.endsWith("/go-0.md"));
  assert.equal(mine.length, 1, "Exactly one list for that agent");
  assert.equal(lists.length, 1, "No whole-Folio list");
  console.log("Go menu check passed: exactly one `folio list --agent-id` for that agent and no whole-Folio list.");
  return version;
}

let failed = false;
try {
  const version = await measure();
  console.log(`\nPaseo ${version}; zero model calls; the Paseo app UI was not run (its pump is emulated).`);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  pump?.kill("SIGTERM");
  await pump?.exited;
  if (sandbox.started) await sandbox.host("daemon", "stop").catch(cause => { failed = true; console.error(cause); });
  await daemon.stop();
  if (failed) console.error(`Retained scratch after failure: ${scratch}`);
  else { await rm(scratch, { recursive: true, force: true }); console.log(`Removed scratch: ${scratch}`); }
}
if (failed) process.exitCode = 1;
