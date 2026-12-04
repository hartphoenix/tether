import { expect, test } from "bun:test";
import { resolve } from "node:path";

const repository = resolve(import.meta.dir, "..");
// Fault mocks run in separate processes so built-in module replacements cannot
// affect another test or the user's real host/installation.
async function isolated(script: string): Promise<any> {
  const prelude = `
    import { mock } from "bun:test";
    import * as fs from "node:fs/promises";
    import { join } from "node:path";
    const root = await fs.mkdtemp("/tmp/tether-failure-boundary-");
    const modulePath = path => ${JSON.stringify(repository)} + "/" + path;
    try { ${script} } finally { await fs.rm(root, {recursive:true, force:true}); }
  `;
  const child = Bun.spawn([process.execPath, "-e", prelude], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR }, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(0);
  return JSON.parse(out);
}

test("export reports the published file when directory durability confirmation fails", async () => {
  const result = await isolated(`
    const realOpen = fs.open;
    mock.module("node:fs/promises", () => ({...fs, open: async (path, flags, mode) => {
      const handle = await realOpen(path, flags, mode);
      if (path !== root || flags !== "r") return handle;
      return new Proxy(handle, {get(target, key) {
        if (key === "sync") return async () => { throw Object.assign(new Error("sync failed"), {code:"EIO", syscall:"fsync"}); };
        const value = Reflect.get(target,key); return typeof value === "function" ? value.bind(target) : value;
      }});
    }}));
    const {writeExport} = await import(modulePath("src/cli/io.ts"));
    const output = join(root,"export.tether");
    let failure; try {await writeExport(output,"payload");} catch(error) {failure={code:error.code, details:error.details};}
    console.log(JSON.stringify({failure, body:await fs.readFile(output,"utf8")}));
  `);
  expect(result.body).toBe("payload");
  expect(result.failure).toMatchObject({ code: "EIO", details: { outcome: "applied", durability: "unconfirmed", diagnostic: { code: "EIO", syscall: "fsync" } } });
});

test("uninstall reports the first removed launcher if removing the second fails", async () => {
  const result = await isolated(`
    const release = join(root,"releases","v1"), bin=join(root,"bin");
    await fs.mkdir(release,{recursive:true}); await fs.mkdir(bin);
    await fs.symlink(release,join(root,"current"));
    await fs.writeFile(join(root,"install.json"),JSON.stringify({binDirectory:bin}));
    for(const name of ["tether","mdreview"]) {await fs.writeFile(join(release,name),"fixture");await fs.symlink(join(root,"current",name),join(bin,name));}
    process.env.TETHER_INSTALL_ROOT=release;
    const realUnlink=fs.unlink;
    mock.module("node:fs/promises",()=>({...fs,unlink:async path=>{if(path===join(bin,"mdreview")) throw Object.assign(new Error("unlink denied"),{code:"EACCES",path,syscall:"unlink"});return realUnlink(path);}}));
    mock.module(modulePath("src/hosts/wave-cleanup.ts"),()=>({uninstallWave:async()=>{throw new Error("Must not uninstall legacy widgets");},removeWaveWidgets:async()=>[]}));
    const startup = await import(modulePath("src/cli/startup.ts"));
    mock.module(modulePath("src/cli/startup.ts"), () => ({ ...startup, disableStartup: async () => ({ enabled: false, unloaded: true }) }));
    const {runCli}=await import(modulePath("src/cli/main.ts"));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const config=resolveConfig({runtimeDir:join(root,"runtime"),configDir:join(root,"config")});
    const result=await runCli(["uninstall","--confirm"],{config});
    console.log(JSON.stringify({result,firstExists:await fs.lstat(join(bin,"tether")).then(()=>true,()=>false),secondExists:await fs.lstat(join(bin,"mdreview")).then(()=>true,()=>false)}));
  `);
  expect(result.firstExists).toBe(false);
  expect(result.secondExists).toBe(true);
  expect(result.result).toMatchObject({ exitCode: 1, response: { command: "uninstall", error: { code: "EACCES", details: { outcome: "partially_applied", completed: [{ step: "login_item_removed" }, { step: "command_removed" }] } } } });
});

test("uninstall finishes when an agent host it set up is gone from PATH, naming how to remove that plugin", async () => {
  const result = await isolated(`
    const release = join(root,"releases","v1"), bin=join(root,"bin");
    await fs.mkdir(release,{recursive:true}); await fs.mkdir(bin); await fs.mkdir(join(root,".claude"));
    await fs.symlink(release,join(root,"current"));
    await fs.writeFile(join(root,"install.json"),JSON.stringify({binDirectory:bin}));
    for(const name of ["tether","mdreview"]) {await fs.writeFile(join(release,name),"fixture");await fs.symlink(join(root,"current",name),join(bin,name));}
    process.env.TETHER_INSTALL_ROOT=release;
    mock.module(modulePath("src/hosts/wave-cleanup.ts"),()=>({uninstallWave:async()=>{throw new Error("Must not uninstall legacy widgets");},removeWaveWidgets:async()=>[]}));
    const startup = await import(modulePath("src/cli/startup.ts"));
    mock.module(modulePath("src/cli/startup.ts"), () => ({ ...startup, disableStartup: async () => ({ enabled: false, unloaded: true }) }));
    const {runCli}=await import(modulePath("src/cli/main.ts"));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const config=resolveConfig({runtimeDir:join(root,"runtime"),configDir:join(root,"config")});
    await fs.mkdir(config.configDir,{recursive:true});
    await fs.writeFile(join(config.configDir,"harness-plugins.json"),JSON.stringify({claude:"plugin"}));
    const result=await runCli(["uninstall","--confirm"],{config,harnessSetup:{home:root,which:()=>null,run:async()=>{throw new Error("Must not run a host");}}});
    console.log(JSON.stringify({result,commandExists:await fs.lstat(join(bin,"tether")).then(()=>true,()=>false)}));
  `);
  expect(result.commandExists).toBe(false);
  expect(result.result.exitCode).toBe(0);
  expect(result.result.response.data.message).toStartWith("Claude Code wasn't found on PATH, so its Tether plugin wasn't removed. Where Claude Code is installed, run `claude plugin uninstall tether@tether --scope user; claude plugin marketplace remove tether`. ");
});

/** A managed installation in `root`: both command links, the login item stubbed, legacy Wave widgets off. */
const installed = `
  const release = join(root,"releases","v1"), bin=join(root,"bin");
  await fs.mkdir(join(release,"integrations","paseo"),{recursive:true}); await fs.mkdir(bin);
  await fs.symlink(release,join(root,"current"));
  await fs.writeFile(join(root,"install.json"),JSON.stringify({binDirectory:bin}));
  for(const name of ["tether","mdreview"]) {await fs.writeFile(join(release,name),"fixture");await fs.symlink(join(root,"current",name),join(bin,name));}
  process.env.TETHER_INSTALL_ROOT=release;
  mock.module(modulePath("src/hosts/wave-cleanup.ts"),()=>({uninstallWave:async()=>{throw new Error("Must not uninstall legacy widgets");},removeWaveWidgets:async()=>[]}));
  const startup = await import(modulePath("src/cli/startup.ts"));
  mock.module(modulePath("src/cli/startup.ts"), () => ({ ...startup, disableStartup: async () => ({ enabled: false, unloaded: true }) }));
  const exists = path => fs.lstat(path).then(()=>true,()=>false);
`;

test("uninstall leaves a command link that points elsewhere, removes the rest, and names the link", async () => {
  const result = await isolated(`${installed}
    await fs.unlink(join(bin,"tether")); await fs.writeFile(join(root,"other"),"another tether"); await fs.symlink(join(root,"other"),join(bin,"tether"));
    const {runCli}=await import(modulePath("src/cli/main.ts"));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const result=await runCli(["uninstall","--confirm"],{config:resolveConfig({runtimeDir:join(root,"runtime"),configDir:join(root,"config")})});
    console.log(JSON.stringify({result,bin,tether:await fs.readlink(join(bin,"tether")),mdreview:await exists(join(bin,"mdreview")),current:await exists(join(root,"current"))}));
  `);
  expect(result.result.exitCode).toBe(0);
  expect(result.tether).toEndWith("/other");
  expect(result.mdreview).toBe(false);
  expect(result.current).toBe(false);
  expect(result.result.response.data.removedCommands).toEqual([`${result.bin}/mdreview`]);
  expect(result.result.response.data.message).toStartWith(`${result.bin}/tether now points somewhere else, so uninstall left it. `);
});

test("uninstall while Paseo isn't running removes the rest and names the command that removes Tether's Paseo plugin", async () => {
  const result = await isolated(`${installed}
    // A stand-in Paseo CLI whose plugin list fails, as Paseo's does while Paseo isn't running.
    const paseo = join(root,"Paseo CLI"), calls = join(root,"calls");
    await fs.writeFile(paseo, ["#!/bin/sh", 'printf "[%s]" "$@" >> "' + calls + '"', 'echo >> "' + calls + '"', "exit 1"].join(String.fromCharCode(10)), { mode: 0o755 });
    const discovery = await import(modulePath("src/cli/host-discovery.ts"));
    mock.module(modulePath("src/cli/host-discovery.ts"), () => ({ ...discovery, discoverHosts: async () => [{ id: "paseo", installed: true, cli: paseo, version: "0.18.2", active: false, connected: false }] }));
    const receipt = join(root,"paseo-installation.json");
    await fs.writeFile(receipt, JSON.stringify({ path: join(root,"current","integrations","paseo"), home: join(root,"paseo home") }));
    const {runCli}=await import(modulePath("src/cli/main.ts"));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const result=await runCli(["uninstall","--confirm"],{config:resolveConfig({runtimeDir:join(root,"runtime"),configDir:join(root,"config")})});
    // The named command pastes into a shell as written, spaces and all.
    const named = result.response.data.message.match(/run \x60([^\x60]+)\x60/)[1];
    await Bun.spawn(["/bin/sh", "-c", named]).exited;
    console.log(JSON.stringify({result,root,paseo,calls:await fs.readFile(calls,"utf8"),receipt:await exists(receipt),tether:await exists(join(bin,"tether")),current:await exists(join(root,"current"))}));
  `);
  expect(result.result.exitCode).toBe(0);
  expect(result.calls.trim().split("\n")).toEqual([`[plugin][ls][--home][${result.root}/paseo home][--json]`, `[plugin][remove][tether][--home][${result.root}/paseo home]`]);
  expect(result.receipt).toBe(true);
  expect(result.tether).toBe(false);
  expect(result.current).toBe(false);
  expect(result.result.response.data.message).toStartWith(`Paseo wasn't running, so Tether's plugin in Paseo wasn't removed. Open Paseo, then run \`'${result.paseo}' plugin remove tether --home '${result.root}/paseo home'\`. `);
});

test("a managed installation without update trust refuses before creating a backup", async () => {
  const result = await isolated(`
    const release = join(root, "releases", "local");
    await fs.mkdir(release, { recursive: true });
    await fs.symlink(release, join(root, "current"));
    process.env.TETHER_INSTALL_ROOT = release;
    const { runCli } = await import(modulePath("src/cli/main.ts"));
    const { resolveConfig } = await import(modulePath("src/server/config.ts"));
    const { PrivateStore } = await import(modulePath("src/storage/private-store.ts"));
    const configBase = join(root, "state");
    const config = resolveConfig({ profile: "maintenance", configDir: join(configBase, "config"), runtimeDir: join(root, "runtime") });
    await fs.mkdir(config.configDir, { recursive: true, mode: 0o700 });
    const store = new PrivateStore(join(config.configDir, "tether.sqlite"));
    store.close();
    const stopped = await runCli(["daemon", "stop"], { config });
    const update = await runCli(["update"], { config });
    const backups = (await fs.readdir(configBase)).filter(name => name.startsWith("backup-before-update-"));
    console.log(JSON.stringify({ stopped, update, backups }));
  `);
  expect(result.stopped.exitCode).toBe(0);
  expect(result.update).toMatchObject({ exitCode: 1, response: { error: {
    code: "update_unavailable",
    details: { outcome: "not_applied", retrySafe: true },
  } } });
  expect(result.backups).toEqual([]);
});

test("failed updater preserves its backup, exit code, and safe bounded subprocess evidence", async () => {
  const result = await isolated(`
    const {signedRepository}=await import(modulePath("tests/fixtures/signed-repository.ts"));
    const publisher=await signedRepository();
    const release=publisher.root,configDir=join(root,"config");
    await fs.mkdir(configDir,{mode:0o700});
    await fs.writeFile(join(publisher.directory,"install.json"),JSON.stringify({binDirectory:join(root,"bin")}));
    await fs.writeFile(join(release,"install.sh"),'echo install-attempt; echo WAVETERM_JWT=fixture-credential >&2; exit 7');
    process.env.TETHER_INSTALL_ROOT=release;
    const {PrivateStore}=await import(modulePath("src/storage/private-store.ts"));
    const store=new PrivateStore(join(configDir,"tether.sqlite"));store.close();
    const {runCli}=await import(modulePath("src/cli/main.ts"));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const result=await runCli(["update"],{config:resolveConfig({configDir,runtimeDir:join(root,"runtime")})});
    await publisher.close();
    const backup=result.response.error.details.completed[0].path;
    console.log(JSON.stringify({result,backupExists:await fs.stat(join(backup,"manifest.json")).then(()=>true,()=>false)}));
  `);
  expect(result.backupExists).toBe(true);
  expect(result.result).toMatchObject({ exitCode: 1, response: { command: "update", error: { code: "update_failed", details: { outcome: "outcome_unknown", diagnostic: { exitCode: 7 }, completed: [{ step: "backup_created" }] } } } });
  expect(JSON.stringify(result)).not.toContain("fixture-credential");
});

test("a storage error during registration validation remains definitely not applied", async () => {
  const result = await isolated(`
    const path=join(root,"storage.md"),realStat=fs.stat;
    mock.module("node:fs/promises",()=>({...fs,stat:async value=>{if(value===path)throw Object.assign(new Error("read failed"),{code:"EIO",syscall:"stat",path});return realStat(value);}}));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const {createDaemon}=await import(modulePath("src/server/server.ts"));
    const {runCli}=await import(modulePath("src/cli/main.ts"));
    const config=resolveConfig({runtimeDir:join(root,"runtime"),configDir:join(root,"config")});
    const daemon=createDaemon({config,startupGraceMs:600000,web:()=>new Response("test")});
    try {await daemon.ready;console.log(JSON.stringify(await runCli(["add",path],{config})));}
    finally {await daemon.stop();}
  `);
  // A refusal applied nothing, so it says nothing about outcome, retries or diagnostics.
  expect(result.response.error).toEqual({ code: "storage_unavailable", message: "Storage is unavailable. Inspect current state before retrying." });
});

test("fallible startup maintenance finishes before discovery is published", async () => {
  const result = await isolated(`
    const {RecentsService}=await import(modulePath("src/recents/service.ts"));
    const {createDaemon}=await import(modulePath("src/server/server.ts"));
    const {resolveConfig}=await import(modulePath("src/server/config.ts"));
    const config=resolveConfig({runtimeDir:join(root,"runtime"),configDir:join(root,"config")});
    let release,entered;
    const waiting=new Promise(resolve=>{entered=resolve});
    const blocked=new Promise(resolve=>{release=resolve});
    RecentsService.prototype.expire=async()=>{entered();await blocked;throw Object.assign(new Error("startup storage failure"),{code:"EIO"});};
    const daemon=createDaemon({config,web:()=>new Response("test")});
    const rejected=daemon.ready.then(()=>null,error=>error.code);
    await waiting;
    const published=await fs.stat(config.discoveryPath).then(()=>true,()=>false);
    release();const code=await rejected;await daemon.closed;
    console.log(JSON.stringify({published,code}));
  `);
  expect(result).toEqual({ published: false, code: "EIO" });
});

test("backup, uninstall and update refuse to run while the service is running", async () => {
  const results = await isolated(`
    const startup = await import(modulePath("src/cli/startup.ts"));
    mock.module(modulePath("src/cli/startup.ts"), () => ({
      ...startup, disableStartup: async () => { throw new Error("Must refuse before disabling startup"); },
    }));
    const { runCli } = await import(modulePath("src/cli/main.ts"));
    const { resolveConfig } = await import(modulePath("src/server/config.ts"));
    const { createDaemon } = await import(modulePath("src/server/server.ts"));
    const config = resolveConfig({ profile: "maintenance", runtimeDir: join(root, "runtime"), configDir: join(root, "config") });
    const daemon = createDaemon({ config, web: () => new Response("test") });
    try {
      await daemon.ready;
      process.env.TETHER_INSTALL_ROOT = join(root, "release");
      const results = [];
      for (const args of [["backup", "--output", join(root, "backup")], ["uninstall", "--confirm"], ["update"]]) {
        results.push(await runCli(args, { config }));
      }
      console.log(JSON.stringify(results));
    } finally { await daemon.stop(); }
  `);
  for (const result of results) {
    expect(result).toMatchObject({ exitCode: 1, response: { ok: false, error: {
      code: "service_running", details: { outcome: "not_applied", retrySafe: true },
    } } });
  }
});
