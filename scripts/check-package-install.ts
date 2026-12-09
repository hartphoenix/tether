import "./no-system-browser";
import assert from "node:assert/strict";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { publisherFixture } from "../tests/fixtures/publisher";
import { fakeAgentHosts } from "../tests/fake-agent-hosts";
import { waitForDaemonStop } from "./wait-for-daemon-stop";
import { localDay } from "../src/server/updates";

const repo = resolve(import.meta.dir, "..");
const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const baselineVersion = "0.1.5";
// The signed update fixture carries the version the tree declares.
const candidateVersion: string = (await Bun.file(join(repo, "package.json")).json()).version;
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

type Options = { cwd?: string; env?: NodeJS.ProcessEnv; exit?: number };
async function run(args: string[], { cwd = repo, env, exit = 0 }: Options = {}) {
  const child = Bun.spawn(args, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 300_000 });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assert.equal(code, exit, `${args[0]} ${args.slice(1, 3).join(" ")} exited with ${code}\n${err}${out}`);
  return out.trim();
}

const exists = async (path: string) => lstat(path).then(() => true, error => {
  if (error.code === "ENOENT") return false;
  throw error;
});
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8"));

function tool(name: string) {
  const path = Bun.which(name);
  assert(path, `${name} is required for the packaged install check`);
  return path;
}

type Package = { candidate: string; archive: string };
function installation(scratch: string, name: string, browserCache: string) {
  const base = join(scratch, name);
  const env = {
    HOME: join(base, "home"), PATH: systemPath, TMPDIR: base,
    TETHER_INSTALL_DIR: join(base, "installation with spaces"), TETHER_BIN_DIR: join(base, "bin"),
    TETHER_PROFILE: `h3-${name}`, TETHER_CONFIG_DIR: join(base, "config"), TETHER_RUNTIME_DIR: join(base, "run"),
    WAVETERM_CONFIG_DIR: join(base, "wave"), PASEO_HOME: join(base, "paseo"),
    TETHER_SETUP_SKIP: "login_item,paseo_plugin", TETHER_SUPPRESS_BROWSER: "1",
    PLAYWRIGHT_BROWSERS_PATH: browserCache,
  };
  const executable = join(env.TETHER_BIN_DIR, "tether");
  const exec = (args: string[], exit?: number) => run([executable, ...args], { cwd: base, env, exit });
  async function cli<T>(...args: string[]): Promise<T> {
    const result = JSON.parse(await exec(args));
    assert.equal(result.ok, true, args.join(" "));
    return result.data;
  }
  return {
    base, env, executable, exec, cli,
    async install({ candidate, archive }: Package) {
      await mkdir(env.HOME, { recursive: true });
      const hash = (await readFile(`${archive}.sha256`, "utf8")).split(/\s+/)[0]!;
      return run(["/bin/bash", join(candidate, "install.sh"), "--archive", archive, "--sha256", hash, "--no-open"], { cwd: base, env });
    },
    async stop() {
      if (!await exists(executable)) return;
      await cli("daemon", "stop");
      await waitForDaemonStop([executable], { env, cwd: base });
    },
  };
}

type Install = ReturnType<typeof installation>;
type HostState = ReturnType<typeof fakeAgentHosts>["state"];
const initialSettings = { permissions: { allow: ["Read", "mcp__other__*"] } };
const codexCache = `.codex/plugins/cache/tether/tether/${candidateVersion}`;
const hostStateFile = (home: string) => join(home, "fake-agent-hosts.json");

async function mockHosts(install: Install, failOn: string | null = null) {
  const { HOME: home } = install.env;
  const tools = join(install.base, "hosts");
  await mkdir(tools, { recursive: true });
  const settings = join(home, ".claude/settings.json");
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify(initialSettings));
  const { state } = fakeAgentHosts(join(home, ".codex"));
  state.failOn = failOn;
  await writeFile(hostStateFile(home), JSON.stringify(state));
  for (const host of ["claude", "codex"]) {
    await writeFile(join(tools, host),
      `#!/bin/sh\nexec ${quote(process.execPath)} --no-env-file ${quote(import.meta.path)} --fake-host ${host} "$@"\n`, { mode: 0o700 });
  }
  install.env.PATH = `${tools}:${systemPath}`;
  return settings;
}

async function runFakeHost(host: string, args: string[]) {
  const home = homedir();
  const path = hostStateFile(home);
  const fixture = fakeAgentHosts(join(home, ".codex"), await json<HostState>(path));
  try { console.log(await fixture.run(host, args)); }
  catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
  finally { await writeFile(path, JSON.stringify(fixture.state)); }
}

type Doctor = { bundle: { differences: { part: string; state: string; message: string }[] } };
async function checkFresh(pkg: Package, fresh: Install, partial: Install) {
  try {
    const settings = await mockHosts(fresh);
    const report = await fresh.install(pkg);
    assert.match(report, /Installed the Tether plugin in Claude Code/);
    assert.match(report, /Installed the Tether plugin in Codex/);
    assert.match(report, /start a new one\.$/);
    const expectedSettings = { permissions: { allow: [...initialSettings.permissions.allow, "mcp__plugin_tether_tether__*"] } };
    assert.deepEqual(await json(settings), expectedSettings);
    const plugins = join(fresh.env.HOME, "Library/Application Support/tether/plugins");
    for (const root of [join(plugins, "claude/tether"), join(plugins, "codex/tether"), join(fresh.env.HOME, codexCache)]) {
      for (const skill of ["tether-review", "tetherball"]) {
        const path = `skills/${skill}/SKILL.md`;
        assert.equal(await readFile(join(root, path), "utf8"), await readFile(join(pkg.candidate, "integrations/agents", skill, "SKILL.md"), "utf8"));
      }
    }
    const doctor = () => fresh.cli<Doctor>("doctor");
    assert.deepEqual((await doctor()).bundle.differences, []);
    await writeFile(settings, JSON.stringify(initialSettings));
    const { differences } = (await doctor()).bundle;
    assert.deepEqual(differences.map(part => [part.part, part.state]), [["claude_permission", "missing"]]);
    assert.match(differences[0]!.message, /Run \S.*\/bin\/tether'? setup to fix it\./);
    await fresh.cli("setup");
    assert.deepEqual(await json(settings), expectedSettings);
    assert.deepEqual((await doctor()).bundle.differences, []);

    const partialSettings = await mockHosts(partial, "codex plugin add tether@tether");
    assert.match(await partial.install(pkg), /codex plugin add tether@tether failed: simulated/);
    const stateFile = hostStateFile(partial.env.HOME);
    const interrupted = await json<HostState>(stateFile);
    assert(interrupted.claude.installed && interrupted.codex.marketplace && !interrupted.codex.installed);
    await partial.stop();
    await partial.cli("uninstall", "--confirm");
    const removed = await json<HostState>(stateFile);
    for (const host of [removed.claude, removed.codex]) {
      assert.equal(host.marketplace, null);
      assert.equal(host.installed, false);
    }
    for (const path of [partial.executable, join(partial.env.TETHER_BIN_DIR, "mdreview"),
      join(partial.env.TETHER_INSTALL_DIR, "current"), join(partial.env.TETHER_CONFIG_DIR, "harness-plugins.json")]) {
      assert(!await exists(path), `Uninstall left ${path}`);
    }
    assert.deepEqual(await json(partialSettings), initialSettings);
    assert(await exists(join(partial.env.TETHER_CONFIG_DIR, "tether.sqlite")), "Uninstall removed private data");

    console.log(await run([process.execPath, "--no-env-file", "scripts/check-loop.ts", "--cli", fresh.executable],
      { env: { ...fresh.env, PATH: systemPath } }));
  } finally {
    await Promise.all([partial.stop(), fresh.stop()]);
  }
}

type Folio = { files: { path: string; view: string; pinned: boolean }[] };
type LegacyThread = {
  thread: { id: string; status: string };
  messages: { actor: string; body: string }[];
};
type Thread = { id: string; status?: string; quote: string; messages: { author: string; body: string }[] };

async function checkUpdate(baseline: Package, update: Install) {
  const folio = async (args: string[] = []) => (await update.cli<Folio>("folio", "list", ...args)).files
    .map(({ path, view, pinned }) => ({ path, view, pinned })).sort((a, b) => a.path.localeCompare(b.path));
  try {
    await update.install(baseline);
    const [one, two, three] = ["one.md", "two.md", "three.md"].map(name => join(update.env.HOME, name)) as [string, string, string];
    const docs = [one, two, three];
    for (const path of docs) await writeFile(path, "# Conversion fixture\n\nA note on this passage.\n");
    await update.cli("folio", "add", ...docs);
    const note = join(update.base, "note.txt"), reply = join(update.base, "reply.txt");
    await writeFile(note, "Keep this note.");
    await writeFile(reply, "Keep this reply.");
    const prior: LegacyThread[] = [];
    for (const [index, path] of [one, two].entries()) {
      await update.cli("comment", path, "--actor", "human", "--quote", "A note on this passage.", "--body-file", note, "--operation-id", `h3-note-${index}`);
      const { threads } = await update.cli<{ threads: { id: string }[] }>("threads", path);
      assert.equal(threads.length, 1);
      const { id } = threads[0]!;
      if (index === 0) await update.cli("reply", path, id, "--actor", "assistant", "--body-file", reply, "--operation-id", "h3-reply");
      prior.push(await update.cli<LegacyThread>("thread", path, id));
    }
    assert.deepEqual(prior.map(thread => thread.messages.map(message => message.body)), [["Keep this note.", "Keep this reply."], ["Keep this note."]]);
    await update.cli("folio", "pin", one);
    await update.cli("folio", "archive", three);
    const before = await folio();
    assert.deepEqual(before.map(file => [basename(file.path), file.view, file.pinned]),
      [["one.md", "active", true], ["three.md", "archive", false], ["two.md", "active", false]]);
    // Claude Code and Codex arrive after 0.1.5 was set up, so only the update can add Tether's plugin to them. Codex
    // refuses the plugin at first, so the update's notice appears and `tether setup` finishes the job.
    const settings = await mockHosts(update, "codex plugin add tether@tether");
    await update.stop();
    const { available } = await update.cli<{ available: { version: string } }>("update", "--check");
    assert.equal(available.version, candidateVersion);
    const updated = await update.cli<{ message: string }>("update", "--version", `v${candidateVersion}`);
    assert.match(updated.message, /Tether converts its data from the earlier version when it next starts, then sets up Claude Code and Codex .*start a new one\./);
    const installed = await realpath(join(update.env.TETHER_INSTALL_DIR, "current"));
    assert.equal((await json<{ version: string }>(join(installed, "release.json"))).version, candidateVersion);

    // The first command on the new release starts the service, which converts the store, then sets up the agent hosts.
    assert.deepEqual(await folio(["--view", "all"]), before);
    const { TETHER_CONFIG_DIR } = update.env;
    const backups = (await readdir(dirname(TETHER_CONFIG_DIR))).filter(name => name.startsWith("backup-before-conversion-"));
    assert.equal(backups.length, 1, "One conversion, with its backup");
    const backup = join(dirname(TETHER_CONFIG_DIR), backups[0]!);
    assert.equal((await json<{ format: string }>(join(backup, "manifest.json"))).format, "tether-backup-v1");
    type Upgrade = { state: string; at: string; backup: string; report: string[]; failures?: { host: string; message: string }[] };
    let upgrade = await json<Upgrade>(join(TETHER_CONFIG_DIR, "conversion.json"));
    for (let attempt = 0; upgrade.state !== "done" && attempt < 600; attempt++) {
      await Bun.sleep(100);
      upgrade = await json<Upgrade>(join(TETHER_CONFIG_DIR, "conversion.json"));
    }
    assert.equal(upgrade.state, "done", "Setup after the conversion finished");
    assert.equal(upgrade.backup, backup);
    const report = upgrade.report.join("\n");
    assert.match(report, /^Converted Tether's data from an earlier version\./);
    assert.match(report, /Installed the Tether plugin in Claude Code\./);
    assert.match(report, /Paseo: skipped, as TETHER_SETUP_SKIP asks\./);
    assert.match(report, /start a new one\.$/);
    assert.deepEqual(upgrade.failures?.map(failure => failure.host), ["codex"]);
    assert.match(upgrade.failures![0]!.message, /^Codex: codex plugin add tether@tether failed: .*simulated$/);
    assert.deepEqual(await json(settings), { permissions: { allow: [...initialSettings.permissions.allow, "mcp__plugin_tether_tether__*"] } });

    // The views' update status carries the notice; its prompt names the guide the package ships.
    type Status = { setupNotice: { summary: string; backup: string; prompt: string } | null };
    const { setupNotice } = await update.cli<Status>("update", "--check");
    assert.equal(setupNotice?.summary, "Tether updated, but couldn't add its plugin to Codex.");
    // The release's own path, through `current`, so it stays valid after later updates.
    const guide = join(await realpath(update.env.TETHER_INSTALL_DIR), "current/docs/guide/agent-setup.md");
    // Commands are written in full (or ~-relative, quoted if needed) so they run without `tether` on PATH.
    assert(setupNotice.prompt.includes(`Read ${guide}, then run \``), setupNotice.prompt);
    assert.match(setupNotice.prompt, /, then run `[^`]*\/bin\/tether'? setup`\./);
    assert.match(await readFile(guide, "utf8"), /^# Agent setup/);

    // Codex accepts the plugin now. After `tether setup`, doctor finds nothing missing; the update's report follows
    // the current state, dated, as history, so the prompt's done condition holds.
    const hostState = await json<HostState>(hostStateFile(update.env.HOME));
    await writeFile(hostStateFile(update.env.HOME), JSON.stringify({ ...hostState, failOn: null }));
    await update.cli("setup");
    const hosts = await json<HostState>(hostStateFile(update.env.HOME));
    assert(hosts.claude.installed && hosts.codex.installed, "The plugin is in Claude Code and Codex");
    const doctor = await update.cli<Doctor & { storeUpgrade: Upgrade; report: string[] }>("doctor");
    assert.deepEqual(doctor.storeUpgrade, upgrade);
    assert.deepEqual(doctor.bundle.differences, []);
    assert.match(setupNotice.prompt, /You're done when `[^`]*\/bin\/tether'? doctor` says everything Tether installs is in place\.$/);
    assert(doctor.report.includes("Everything Tether installs is in place."));
    const history = doctor.report.indexOf(`On ${localDay(upgrade.at)}, the update from the earlier version did this (history, not the current state):`);
    assert.deepEqual(doctor.report.slice(history + 1), upgrade.report.map(line => `  ${line}`));
    const agent = async <T>(...args: string[]): Promise<T> =>
      JSON.parse(await run([update.executable, ...args], {
        cwd: update.base, env: { ...update.env, CLAUDE_CODE_SESSION_ID: "h3-conversion-observer" },
      }));
    for (const [index, path] of [one, two].entries()) {
      const previous = prior[index]!;
      const { id, status } = previous.thread;
      const review = await agent<{ threads: { id: string }[] }>("review", path, "--all", "--name", "Conversion observer");
      assert.deepEqual(review.threads.map(thread => thread.id), [id]);
      const thread = await agent<Thread>("thread", path, id);
      assert.equal(thread.id, id);
      assert.equal(thread.status ?? "open", status);
      assert.equal(thread.quote, "A note on this passage.");
      assert.deepEqual(thread.messages, previous.messages.map(({ actor, body }) => ({ author: actor === "human" ? "you" : actor, body })));
    }
    console.log(upgrade.report.join("\n"));
  } finally { await update.stop(); }
}

async function step<T>(label: string, check: () => Promise<T>) {
  const start = performance.now();
  try {
    const result = await check();
    console.log(`${label} passed in ${((performance.now() - start) / 1000).toFixed(1)}s`);
    return result;
  } catch (error) {
    console.error(`${label} failed after ${((performance.now() - start) / 1000).toFixed(1)}s`);
    throw error;
  }
}

async function main() {
  const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), "Library/Caches/ms-playwright");
  const scratch = await mkdtemp(join(tmpdir(), "tether-h3-"));
  const worktrees: string[] = [];
  const env = { PATH: process.env.PATH, HOME: join(scratch, "tools"), TMPDIR: scratch,
    PLAYWRIGHT_BROWSERS_PATH: browserCache, TETHER_SUPPRESS_BROWSER: "1" };

  async function build(ref: string, version: string, trust: string): Promise<Package> {
    const cwd = join(scratch, `source-${version}`);
    await run(["git", "worktree", "add", "--detach", cwd, ref]);
    worktrees.push(cwd);
    if (version === candidateVersion) {
      const manifest = join(cwd, "package.json");
      const pkg = await json<{ version: string }>(manifest);
      pkg.version = version;
      await writeFile(manifest, JSON.stringify(pkg, null, 2) + "\n");
      await writeFile(join(cwd, `docs/releases/${version}.md`), `# Tether ${version}\n\nPackaged install test fixture.\n`);
    }
    await run([process.execPath, "install", "--frozen-lockfile"], { cwd, env });
    // Older tags carry only the Bun license they shipped on; the fixture is built and run on this Bun, so its notice matches.
    const license = `licenses/bun-${Bun.version}-LICENSE.md`;
    if (!await exists(join(cwd, license))) await copyFile(join(repo, license), join(cwd, license));
    const candidate = join(scratch, version, "app");
    await run([process.execPath, "--no-env-file", "scripts/build-release.ts", candidate, version, trust], { cwd, env });
    return { candidate, archive: join(dirname(candidate), `tether-darwin-${process.arch}.tar.gz`) };
  }

  async function checkPaseo(pkg: Package) {
    const override = process.env.TETHER_TEST_PASEO_CLI;
    let executable: string, expected: string[] = [];
    if (override) executable = resolve(override);
    else {
      const prefix = join(scratch, "paseo-cli");
      const node = tool("node");
      await run([tool("npm"), "install", "--prefix", prefix, "--no-audit", "--no-fund", "@getpaseo/cli@0.18.2"], { env });
      const entry = await realpath(join(prefix, "node_modules/.bin/paseo"));
      executable = join(prefix, "paseo");
      await writeFile(executable, `#!/bin/sh\nexec ${quote(node)} ${quote(entry)} "$@"\n`, { mode: 0o700 });
      expected = ["0.18.2"];
    }
    console.log(await run([process.execPath, "--no-env-file", "scripts/check-paseo-package.ts", pkg.candidate, executable, ...expected], { env }));
  }

  const install = (name: string) => installation(scratch, name, browserCache);
  let publisher: Awaited<ReturnType<typeof publisherFixture>> | undefined;
  try {
    await mkdir(env.HOME);
    publisher = await publisherFixture();
    const trust = publisher.root;
    const candidate = await step("Candidate build", () => build("HEAD", candidateVersion, trust));
    await step("Fresh install, repair, partial uninstall and installed loop", () => checkFresh(candidate, install("fresh"), install("partial")));
    const baseline = await step("v0.1.5 build", () => build("v0.1.5", baselineVersion, trust));
    await publisher.publish(candidate.archive);
    await step("Verified update and conversion", () => checkUpdate(baseline, install("update")));
    await step("Paseo package", () => checkPaseo(candidate));
  } finally {
    try {
      const cleanup = await Promise.allSettled([
        publisher?.close(), ...worktrees.map(path => run(["git", "worktree", "remove", "--force", path])),
      ]);
      const failures = cleanup.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(failure => failure.reason), "Could not clean up packaged install fixtures");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

const [, , mode, host, ...args] = process.argv;
if (mode === "--fake-host" && (host === "claude" || host === "codex")) await runFakeHost(host, args);
else await main();
