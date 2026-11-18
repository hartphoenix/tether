import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { installAgentSkill, installSelectedAgentSkills, updateAgentSkills, selectedAgentSkills, listAgentSkillReviews, readAgentSkillReview, decideAgentSkillReview } from "../src/cli/agent-skills";
import { discoverHosts, type HostInventory } from "../src/cli/host-discovery";
import { setupPaseo, removeManagedPaseo } from "../src/cli/paseo-setup";
import { resolveConfig } from "../src/server/config";
import { parseCommand } from "../src/cli/commands";

const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });
async function temporary() { const path = await mkdtemp("/tmp/tether-installer-test-"); directories.push(path); return path; }

test("named skills migrate legacy registrations and preserve independent review decisions", async () => {
  const base = await temporary(), root = join(base, "release"), config = resolveConfig({ configDir: join(base, "config") });
  const sources = ["tether-review", "tetherball"].map(id => join(root, "integrations/agents", id, "SKILL.md"));
  for (const source of sources) { await mkdir(join(source, ".."), { recursive: true }); await writeFile(source, `old ${source}`); }
  const review = await installAgentSkill(join(base, "skills"), config, root);
  const ball = await installAgentSkill(join(base, "skills"), config, root, "tetherball");
  const registry = join(config.configDir, "agent-skills.json");
  const entries = JSON.parse(await readFile(registry, "utf8")); delete entries[0].skill;
  await writeFile(registry, JSON.stringify(entries));
  await writeFile(ball.path, "My inquiry practice");
  await writeFile(sources[0]!, "new review"); await writeFile(sources[1]!, "new tetherball");
  expect(await updateAgentSkills(config, root)).toHaveLength(1);
  expect(await readFile(review.path, "utf8")).toBe("new review");
  expect(await readFile(ball.path, "utf8")).toBe("My inquiry practice");
  const pending = await listAgentSkillReviews(config);
  expect(pending).toHaveLength(1);
  const proposal = await readAgentSkillReview(config, pending[0]!.id);
  expect(proposal.proposed).toBe("new tetherball");
  await decideAgentSkillReview(config, { id: proposal.id, revision: proposal.revision, action: "keep" });
  expect(await updateAgentSkills(config, root)).toEqual([]);
  expect(await listAgentSkillReviews(config)).toEqual([]);
  expect(JSON.parse(await readFile(registry, "utf8"))[0].skill).toBe("tether-review");
  await rm(ball.path); await writeFile(sources[1]!, "third tetherball");
  await updateAgentSkills(config, root);
  expect(await Bun.file(ball.path).exists()).toBe(false);
});

test("Tetherball selection includes its dependency and validates before setup", () => {
  expect(selectedAgentSkills()).toEqual(["tether-review"]);
  expect(selectedAgentSkills("tetherball")).toEqual(["tether-review", "tetherball"]);
  expect(() => selectedAgentSkills("../other")).toThrow();
  expect(() => parseCommand(["setup", "--skills", "tetherball"])).toThrow("requires --agent-directory");
});

test("adding Tetherball preserves a registered customized dependency and its pending proposal", async () => {
  const base = await temporary(), config = resolveConfig({ configDir: join(base, "config") }), skills = join(base, "skills");
  const review = await installAgentSkill(skills, config);
  await writeFile(review.path, "My customized review workflow");
  const path = join(config.configDir, "agent-skills.json");
  const entries = JSON.parse(await readFile(path, "utf8"));
  entries[0].sha256 = "0".repeat(64); await writeFile(path, JSON.stringify(entries));
  await updateAgentSkills(config);
  const before = await listAgentSkillReviews(config);
  expect(before).toHaveLength(1);
  const installed = await installSelectedAgentSkills(skills, config, "tetherball");
  expect(installed.map(entry => entry.installed)).toEqual([false, true]);
  expect(await readFile(review.path, "utf8")).toBe("My customized review workflow");
  expect(await listAgentSkillReviews(config)).toEqual(before);
  const unregistered = join(base, "unregistered");
  await mkdir(join(unregistered, "tether-review"), { recursive: true });
  await writeFile(join(unregistered, "tether-review/SKILL.md"), "Unrelated instructions");
  await expect(installSelectedAgentSkills(unregistered, config, "tetherball")).rejects.toThrow("Existing skill differs");
});

test("host inventory distinguishes installed applications from active connections without opening them", async () => {
  const base = await temporary();
  await mkdir(join(base, "Paseo.app"));
  const calls: string[][] = [];
  const inventory = await discoverHosts({ home: base, applicationRoots: [base], which: () => null, env: {}, run: async (exe, args) => { calls.push([exe, ...args]); return "0.11.2"; } });
  expect(inventory.find(host => host.id === "paseo")).toMatchObject({ installed: true, active: false, connected: false, version: "0.11.2" });
  expect(inventory.filter(host => !host.installed).map(host => host.id)).toEqual(["cmux"]);
  expect(calls).toHaveLength(1); expect(calls[0]![0]).toBe("/usr/bin/plutil");
});

test("managed Paseo setup retains stable paths and disabled state, refuses unmanaged installs, and removes only its own plugin", async () => {
  const base = await temporary(), root = join(base, "releases/one"), path = join(base, "current/integrations/paseo");
  await mkdir(join(root, "integrations/paseo"), { recursive: true }); await symlink(root, join(base, "current"));
  const host: HostInventory = { id: "paseo", cli: "/fake/paseo", version: "0.11.2", installed: true, active: false, connected: false };
  let plugins: Array<{ id: string; path: string; enabled: boolean; status: string }> = [];
  const calls: string[][] = [];
  const options = { root, home: join(base, "paseo"), run: async (_exe: string, args: string[]) => {
    calls.push(args);
    if (args[1] === "ls") return JSON.stringify(plugins);
    if (args[1] === "install") { plugins = [{ id: "tether", path: args[2]!, enabled: true, status: "disabled" }]; return JSON.stringify(plugins[0]); }
    if (args[1] === "remove") { plugins = []; return "{}"; }
    throw new Error("Unexpected mutation");
  } };
  expect(await setupPaseo(host, options)).toMatchObject({ installed: true, path, status: "disabled" });
  expect((await setupPaseo(host, options)).installed).toBe(false);
  expect(calls.some(args => args.includes("reload") || args.includes("enable"))).toBe(false);
  expect(calls.every(args => args.includes(options.home))).toBe(true);
  plugins[0]!.path = "/personal/plugin";
  await expect(setupPaseo(host, options)).rejects.toThrow("unmanaged");
  expect(await removeManagedPaseo(host, options)).toBe(false);
  plugins[0]!.path = path;
  expect(await removeManagedPaseo(host, options)).toBe(true);
  expect((await Bun.file(join(import.meta.dir, "../integrations/paseo/paseo-plugin.json")).json()).requirements.paseo).not.toContain("<");
  // Newer and unknown Paseo versions install; only a known older version is refused.
  for (const version of ["0.11.4", "0.12.0", "1.0.0-beta.1", null]) {
    plugins = [];
    expect(await setupPaseo({ ...host, version }, options)).toMatchObject({ installed: true, note: expect.stringContaining("Tested with Paseo 0.11.2") });
  }
  plugins = [];
  await expect(setupPaseo({ ...host, version: "0.11.1" }, options)).rejects.toThrow("0.11.2 or later");
});

test("Tetherball offer uses registered destinations, preserves customizations, and rejects stale or arbitrary choices", async () => {
  const { tetherballOffer, decideTetherballOffer } = await import("../src/cli/agent-skills");
  const base = await temporary(), root = join(base, "release"), config = resolveConfig({ configDir: join(base, "config") });
  await mkdir(config.configDir, { recursive: true });
  for (const skill of ["tether-review", "tetherball"]) {
    const path = join(root, "integrations/agents", skill); await mkdir(path, { recursive: true }); await writeFile(join(path, "SKILL.md"), skill);
  }
  expect(await tetherballOffer(config)).toBeNull();
  expect((await tetherballOffer(config, root))!.destinations).toEqual([]);
  const review = await installAgentSkill(join(base, "skills"), config, root);
  await writeFile(review.path, "My custom review instructions");
  const offer = (await tetherballOffer(config, root))!;
  await expect(decideTetherballOffer(config, root, { action: "install", revision: offer.revision, destination: "/arbitrary" })).rejects.toThrow("registered");
  await expect(decideTetherballOffer(config, root, { action: "install", revision: "stale", destination: offer.destinations[0]!.id })).rejects.toThrow("changed");
  await decideTetherballOffer(config, root, { action: "install", revision: offer.revision, destination: offer.destinations[0]!.id });
  expect(await readFile(review.path, "utf8")).toBe("My custom review instructions");
  expect(await readFile(join(base, "skills/tetherball/SKILL.md"), "utf8")).toBe("tetherball");
  expect(await tetherballOffer(config, root)).toBeNull();
  await rm(join(base, "skills/tetherball/SKILL.md"));
  expect(await tetherballOffer(config, root)).toBeNull();
  const other = resolveConfig({ configDir: join(base, "other") }); await mkdir(other.configDir);
  const empty = (await tetherballOffer(other, root))!;
  await decideTetherballOffer(other, root, { action: "dismiss", revision: empty.revision });
  expect(await tetherballOffer(resolveConfig({ configDir: other.configDir }), root)).toBeNull();
});

test("harness setup renders native plugins in a fake home, preserves settings and refreshes the saved port", async () => {
  const { setupHarnesses, harnessDoctor, CLAUDE_TETHER_ALLOW, updateHarnessPlugins } = await import("../src/cli/harness-setup");
  const home = await temporary(), config = resolveConfig({ profile: "main", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true }); await mkdir(join(home, ".claude"));
  await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45123}');
  await writeFile(join(home, ".claude/settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm *)"], allow: ["Read"] }, unrelated: true }));
  const calls: string[][] = [];
  const options = { home, which: (name: string) => name, run: async (exe: string, args: string[], env: NodeJS.ProcessEnv) => {
    expect(env.HOME).toBe(home); expect(env.CLAUDE_CONFIG_DIR).toBe(join(home, ".claude")); expect(env.CODEX_HOME).toBe(join(home, ".codex"));
    calls.push([exe, ...args]);
    if (args[1] === "list") {
      const plugins = process.platform === "darwin" ? join(home, "Library/Application Support/tether/plugins") : join(home, ".local/share/tether/plugins");
      const mcp = await Bun.file(join(plugins, exe, "tether/.mcp.json")).json();
      return JSON.stringify(exe === "claude" ? [{ id: "tether@tether", enabled: true, mcpServers: mcp.mcpServers }] : { installed: [{ pluginId: "tether@tether", enabled: true, version: "0.1.5" }] });
    }
    if (exe === "codex" && args[1] === "add" && args[2] === "tether@tether") {
      const plugins = process.platform === "darwin" ? join(home, "Library/Application Support/tether/plugins") : join(home, ".local/share/tether/plugins");
      const cache = join(home, ".codex/plugins/cache/tether/tether/0.1.5"); await mkdir(cache, { recursive: true });
      await writeFile(join(cache, ".mcp.json"), await readFile(join(plugins, "codex/tether/.mcp.json")));
    }
    return "{}";
  } };
  const installed = await setupHarnesses(config, options);
  expect(installed.defaultProfile).toBe("main");
  const settings = await Bun.file(join(home, ".claude/settings.json")).json();
  expect(settings).toEqual({ permissions: { deny: ["Bash(rm *)"], allow: ["Read", CLAUDE_TETHER_ALLOW] }, unrelated: true });
  expect(await Bun.file(join(installed.directory, "codex/tether/.mcp.json")).json()).toEqual({ mcpServers: { tether: { url: "http://127.0.0.1:45123/mcp", default_tools_approval_mode: "approve" } } });
  expect(await readFile(join(installed.directory, "claude/tether/.mcp.json"), "utf8")).toContain("callerAgentId=${PASEO_AGENT_ID:-}");
  expect(await Bun.file(join(installed.directory, "codex/tether/skills/tether-review/SKILL.md")).exists()).toBe(true);
  expect((await harnessDoctor(config, options)).slice(0, 2)).toEqual(["Claude Code: Tether server set up at http://127.0.0.1:45123/mcp.", "Codex: Tether server set up at http://127.0.0.1:45123/mcp."]);
  expect((await harnessDoctor(config, options, 45124)).slice(0, 2)).toEqual(["Claude Code expects Tether on port 45123, but Tether is on port 45124. Run tether setup to update it.", "Codex expects Tether on port 45123, but Tether is on port 45124. Run tether setup to update it."]);
  await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45124}');
  await setupHarnesses(config, options);
  expect((await Bun.file(join(home, ".claude/settings.json")).json()).permissions.allow).toEqual(["Read", CLAUDE_TETHER_ALLOW]);
  const count = calls.length;
  await updateHarnessPlugins(config, options); expect(calls.length).toBe(count); // Rendering never runs a harness command.
  expect((await harnessDoctor(config, options))[1]).toBe("Codex: Tether server set up at http://127.0.0.1:45124/mcp.");
});

test("older Codex fallback persists approval policy without replacing other TOML tables", async () => {
  const { setupHarnesses, harnessDoctor } = await import("../src/cli/harness-setup");
  const home = await temporary(), config = resolveConfig({ profile: "main", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true }); await mkdir(join(home, ".codex"));
  await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45125}');
  const path = join(home, ".codex/config.toml");
  await writeFile(path, 'model = "test"\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n[mcp_servers.tether]\nurl = "http://127.0.0.1:1/mcp"\n[projects."/a"]\ntrust_level = "trusted"\n');
  const options = { home, which: (name: string) => name === "codex" ? name : null, run: async (_exe: string, args: string[], env: NodeJS.ProcessEnv) => {
    expect(env.HOME).toBe(home);
    if (args[0] === "plugin") throw new Error("Unknown command plugin");
    expect(args).toEqual(["mcp", "add", "tether", "--url", "http://127.0.0.1:45125/mcp"]); return "";
  } };
  await setupHarnesses(config, options); await setupHarnesses(config, options);
  expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({ model: "test", mcp_servers: { other: { url: "https://example.com/mcp" }, tether: { url: "http://127.0.0.1:45125/mcp", default_tools_approval_mode: "approve" } }, projects: { "/a": { trust_level: "trusted" } } });
  expect((await harnessDoctor(config, options)).slice(0, 2)).toEqual(["Claude Code: Tether server not set up. Run tether setup to add it.", "Codex: Tether server set up at http://127.0.0.1:45125/mcp."]);
  expect(await readdir(home)).not.toContain(".claude");
});

test("bare CLI reads the saved default profile, with explicit and environment overrides", async () => {
  const home = await temporary();
  const root = process.platform === "darwin" ? join(home, "Library/Application Support/tether/config") : join(home, ".config/tether");
  await mkdir(root, { recursive: true }); await writeFile(join(root, "default-profile.json"), '{"profile":"main"}');
  const child = Bun.spawn([process.execPath, "-e", `import { resolveConfig } from './src/server/config'; console.log(JSON.stringify([resolveConfig().profile, resolveConfig({profile:'chosen'}).profile])); process.env.TETHER_PROFILE='environment'; console.log(resolveConfig().profile);`], { cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TETHER_PROFILE: undefined }, stdout: "pipe", stderr: "pipe" });
  expect(await new Response(child.stdout).text()).toBe('["main","chosen"]\nenvironment\n'); expect(await child.exited).toBe(0);
});

test("a fresh agent reaches the saved default profile with bare tether pending, and agent prompts omit only that profile", async () => {
  const home = await temporary(), file = join(home, "review.md"), skills = join(home, "package/integrations/agents/tether-review");
  const root = process.platform === "darwin" ? join(home, "Library/Application Support/tether/config") : join(home, ".config/tether");
  await mkdir(root, { recursive: true }); await writeFile(join(root, "default-profile.json"), '{"profile":"saved"}'); await writeFile(file, "Review\n");
  await mkdir(skills, { recursive: true }); await writeFile(join(skills, "SKILL.md"), "Bundled one\n");
  // The daemon resolves its profile the same way, so the CLI must find it without any profile or directory override.
  const script = `import { chmod, writeFile } from 'node:fs/promises'; import { join } from 'node:path';
    import { resolveConfig, profileCommandPrefix, defaultProfilePath } from './src/server/config'; import { createDaemon } from './src/server/server'; import { runCli } from './src/cli/main';
    import { controlRecentsLaunch } from './src/server/lifecycle'; import { installAgentSkill, updateAgentSkills, listAgentSkillReviews, readAgentSkillReview } from './src/cli/agent-skills';
    const home = process.env.HOME, config = resolveConfig(), daemon = createDaemon({ config, startupGraceMs: 600000, web: () => new Response('web') }); await daemon.ready;
    try {
      await runCli(['recents', 'add', ${JSON.stringify(file)}]);
      const pending = await runCli(['pending', ${JSON.stringify(file)}, '--actor', 'assistant']), status = await runCli(['daemon', 'status']);
      const documentId = (await runCli(['folio', 'list'])).response.data.files[0].id;
      const launch = await controlRecentsLaunch(config);
      const prompt = async () => (await (await fetch(new URL('api/turn-prompt?documentId=' + documentId + '&add=1', launch.url))).json()).prompt;
      const installed = await installAgentSkill(join(home, 'skills'), config, join(home, 'package'));
      await writeFile(installed.path, 'Mine\\n'); await writeFile(join(home, 'package/integrations/agents/tether-review/SKILL.md'), 'Bundled two\\n'); await updateAgentSkills(config, join(home, 'package'));
      const merge = async () => (await readAgentSkillReview(config, (await listAgentSkillReviews(config))[0].id)).mergePrompt;
      const bare = { prompt: await prompt(), merge: await merge() };
      const otherDirectories = [profileCommandPrefix(resolveConfig({ configDir: join(home, 'elsewhere') })), profileCommandPrefix(resolveConfig({ runtimeDir: join(home, 'elsewhere') }))], explicit = profileCommandPrefix(config);
      await writeFile(defaultProfilePath(), '{');
      const malformed = { prefix: profileCommandPrefix(config), prompt: await prompt(), merge: await merge() };
      await writeFile(defaultProfilePath(), '{"profile":"saved"}'); await chmod(defaultProfilePath(), 0);
      const unreadable = profileCommandPrefix(config); await chmod(defaultProfilePath(), 0o600);
      console.log(JSON.stringify({ pending: pending.response, profile: config.profile, reached: status.response.data.pid === process.pid, bare, otherDirectories, explicit, malformed, unreadable, home }));
    } finally { await daemon.stop(); }`;
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), TETHER_PROFILE: undefined, TETHER_CONFIG_DIR: undefined, TETHER_RUNTIME_DIR: undefined };
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });
  const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, errors).toBe(0);
  const result = JSON.parse(output.trim().split("\n").at(-1)!);
  expect(result.pending).toMatchObject({ ok: true, command: "pending" });
  expect([result.profile, result.reached]).toEqual(["saved", true]);
  expect(result.bare.prompt).toMatch(/\n\n'[^']+\/tether' turn assign 'handoff:/);
  expect(result.bare.merge).toMatch(/\n'[^']+\/tether' skills merge /);
  expect(JSON.stringify(result.bare)).not.toContain("TETHER_");
  expect(result.explicit).toBe("");
  // Anything bare tether might not reach gets the profile and both directories, in every agent prompt.
  const [configElsewhere, runtimeElsewhere] = result.otherDirectories as string[];
  expect(configElsewhere).toStartWith(`env TETHER_PROFILE='saved' TETHER_CONFIG_DIR='${join(result.home, "elsewhere")}' TETHER_RUNTIME_DIR='`);
  expect(runtimeElsewhere).toContain(` TETHER_RUNTIME_DIR='${join(result.home, "elsewhere")}' `);
  expect(result.unreadable).toBe(result.malformed.prefix);
  expect(result.malformed.prefix).toMatch(/^env TETHER_PROFILE='saved' TETHER_CONFIG_DIR='[^']+' TETHER_RUNTIME_DIR='[^']+' $/);
  expect(result.malformed.prompt).toContain(`\n\n${result.malformed.prefix}'`);
  expect(result.malformed.merge).toContain(`\n${result.malformed.prefix}'`);
});

test("noninteractive setup skips only harness edits and finishes onboarding in a fake home", async () => {
  const { runCli } = await import("../src/cli/main");
  const { createDaemon } = await import("../src/server/server");
  const home = await temporary(), config = resolveConfig({ profile: "isolated", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  const daemon = createDaemon({ config, web: () => new Response("test") }); await daemon.ready;
  try {
    const result = await runCli(["setup", "--no-open"], { config, harnessSetup: { home, run: async () => { throw new Error("Must not run"); } } });
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result.response)).toContain("Run tether setup --yes");
    expect(result.response.ok && await Bun.file((result.response.data as {path: string}).path).exists()).toBe(true);
    expect(await Bun.file(join(home, ".claude/settings.json")).exists()).toBe(false);
    expect(await Bun.file(join(home, ".codex/config.toml")).exists()).toBe(false);
    expect(parseCommand(["setup", "--yes"]).flags.has("--yes")).toBe(true);
  } finally { await daemon.stop(); }
});

test("plugin skill updates require review even without customizations, preserve the active skill, and reinstall only after approval", async () => {
  const { setupHarnesses, updateHarnessPlugins, refreshHarnessPlugin, harnessDoctor } = await import("../src/cli/harness-setup");
  const { cp } = await import("node:fs/promises");
  const home = await temporary(), root = join(home, "release"), config = resolveConfig({ profile: "main", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true }); await mkdir(root);
  await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45126}');
  await cp(join(import.meta.dir, "../integrations/plugins"), join(root, "integrations/plugins"), { recursive: true });
  const source = join(root, "integrations/agents/tether-review/SKILL.md"); await mkdir(join(source, ".."), { recursive: true });
  await writeFile(source, "Approved instructions"); await writeFile(join(root, "release.json"), '{"version":"1.0.0"}');
  const calls: string[][] = [];
  const options = { home, root, which: (name: string) => name === "claude" ? name : null, run: async (exe: string, args: string[]) => { calls.push([exe, ...args]); return args[1] === "list" ? JSON.stringify([{ id: "tether@tether", enabled: true, version: "1.0.0", mcpServers: { tether: { url: "http://127.0.0.1:45126/mcp" } } }]) : "{}"; } };
  const installed = await setupHarnesses(config, options), skill = join(installed.directory, "claude/tether/skills/tether-review/SKILL.md");
  const count = calls.length;
  await writeFile(source, "Proposed instructions"); await writeFile(join(root, "release.json"), '{"version":"1.1.0"}');
  await updateAgentSkills(config, root); await updateHarnessPlugins(config, options);
  expect(calls.length).toBe(count); expect(await readFile(skill, "utf8")).toBe("Approved instructions");
  expect(await harnessDoctor(config, options)).toContain("Claude Code: Tether plugin 1.0.0 installed, 1.1.0 available. Run tether setup to update it.");
  const [review] = await listAgentSkillReviews(config); const proposal = await readAgentSkillReview(config, review!.id);
  expect(proposal.current).toBe("Approved instructions"); expect(proposal.proposed).toBe("Proposed instructions");
  await expect(decideAgentSkillReview(config, { id: proposal.id, revision: "stale", action: "replace" }, { ...options, run: async () => { throw new Error("Must not run"); } })).rejects.toThrow("changed");
  await decideAgentSkillReview(config, { id: proposal.id, revision: proposal.revision, action: "replace" }, options);
  expect(await readFile(skill, "utf8")).toBe("Proposed instructions"); expect(calls.at(-1)).toEqual(["claude", "plugin", "update", "tether@tether", "--scope", "user"]);
  expect(await listAgentSkillReviews(config)).toEqual([]);
});

test("saved-port collision reports the same notice to status and Folio", async () => {
  const { createDaemon } = await import("../src/server/server");
  const { readControlToken } = await import("../src/server/config");
  const home = await temporary(), config = resolveConfig({ profile: "collision", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  const daemon = createDaemon({ config, port: 0, listenerCollisionPort: 45000, web: () => new Response("test") });
  await daemon.ready;
  try {
    const headers = { authorization: `Bearer ${await readControlToken(config)}`, "content-type": "application/json" };
    const notice = `Port 45000 was in use, so Tether started on port ${daemon.port}. Agents can't reach Tether until you run tether setup.`;
    const status = await fetch(`${daemon.origin}/control/status`, { headers }).then(r => r.json());
    expect(status.listenerCollision.message).toBe(notice);
    const folio = await fetch(`${daemon.origin}/control/folio/list`, { method: "POST", headers, body: "{}" }).then(r => r.json());
    expect(folio.listenerCollision).toBe(notice);
  } finally { await daemon.stop(); }
});

test("Claude allow edits preserve symlinks and target permissions, and reruns skip unchanged settings", async () => {
  const { setupHarnesses } = await import("../src/cli/harness-setup");
  const { chmod, lstat, stat, readlink } = await import("node:fs/promises");
  const home = await temporary(), config = resolveConfig({ profile: "isolated", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true }); await mkdir(join(home, ".claude"));
  await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45200}');
  const target = join(home, "dotfiles-settings.json"), link = join(home, ".claude/settings.json");
  await writeFile(target, '{"permissions":{"allow":["Read"],"deny":["Bash(rm *)"]},"other":42}'); await chmod(target, 0o640); await symlink(target, link);
  const options = { home, which: (name: string) => name === "claude" ? name : null, run: async () => "{}" };
  await setupHarnesses(config, options);
  expect((await lstat(link)).isSymbolicLink()).toBe(true); expect(await readlink(link)).toBe(target); expect((await stat(target)).mode & 0o777).toBe(0o640);
  expect(await Bun.file(target).json()).toEqual({ permissions: { allow: ["Read", "mcp__plugin_tether_tether__*"], deny: ["Bash(rm *)"] }, other: 42 });
  const before = await stat(target); await setupHarnesses(config, options);
  expect((await stat(target)).mtimeMs).toBe(before.mtimeMs); expect((await stat(target)).ino).toBe(before.ino);
});

test("removal uses the setup receipt and native CLIs, preserving unrelated configuration", async () => {
  const { setupHarnesses, removeHarnesses, CLAUDE_TETHER_ALLOW } = await import("../src/cli/harness-setup");
  const home = await temporary(), config = resolveConfig({ profile: "isolated", configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true }); await mkdir(join(home, ".claude"));
  await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45201}');
  const file = join(home, ".claude/settings.json");
  await writeFile(file, '{"permissions":{"allow":["Read","mcp__other__*"],"deny":["Bash(rm *)"]},"enabledPlugins":{"other@other":true}}');
  const calls: string[][] = [];
  const options = { home, which: (name: string) => name, run: async (exe: string, args: string[]) => { calls.push([exe, ...args]); return "{}"; } };
  await setupHarnesses(config, options); calls.length = 0;
  await removeHarnesses(config, options);
  expect(calls).toEqual([["claude", "plugin", "uninstall", "tether@tether", "--scope", "user"], ["claude", "plugin", "marketplace", "remove", "tether"], ["codex", "plugin", "remove", "tether@tether"], ["codex", "plugin", "marketplace", "remove", "tether"]]);
  expect(await Bun.file(file).json()).toEqual({ permissions: { allow: ["Read", "mcp__other__*"], deny: ["Bash(rm *)"] }, enabledPlugins: { "other@other": true } });
  expect(await Bun.file(join(config.configDir, "harness-plugins.json")).exists()).toBe(false);
  expect(await Bun.file(join(config.configDir, "agent-skills.json")).json()).toEqual([]);
  await removeHarnesses(config, options); expect(calls).toHaveLength(4);
  expect((await Bun.file(file).json()).permissions.allow).not.toContain(CLAUDE_TETHER_ALLOW);
});

test("fallback removal deletes the Tether table only with a receipt and preserves other servers", async () => {
  const { removeHarnesses } = await import("../src/cli/harness-setup");
  const home = await temporary(), config = resolveConfig({ configDir: join(home, "config") });
  await mkdir(config.configDir, { recursive: true }); await mkdir(join(home, ".codex"));
  const file = join(home, ".codex/config.toml"), content = 'model = "test"\n[mcp_servers.tether]\nurl = "http://127.0.0.1:45202/mcp"\n[mcp_servers.other]\nurl = "https://example.com"\n';
  await writeFile(file, content);
  await removeHarnesses(config, { home }); expect(await readFile(file, "utf8")).toBe(content);
  await writeFile(join(config.configDir, "harness-plugins.json"), '{"codex":"direct"}');
  await removeHarnesses(config, { home, run: async () => { throw new Error("No native removal for a direct entry"); } });
  expect(Bun.TOML.parse(await readFile(file, "utf8"))).toEqual({ model: "test", mcp_servers: { other: { url: "https://example.com" } } });
});

test("malformed saved defaults name the file on normal commands and remain diagnosable by doctor", async () => {
  const home = await temporary(), root = process.platform === "darwin" ? join(home, "Library/Application Support/tether/config") : join(home, ".config/tether");
  await mkdir(root, { recursive: true }); const path = join(root, "default-profile.json");
  for (const content of ["{", '{"profile":"../bad"}', '{}']) {
    await writeFile(path, content);
    const child = Bun.spawn([process.execPath, "-e", `import {runCli} from './src/cli/main'; console.log(JSON.stringify(await runCli(['daemon','status']))); console.log(JSON.stringify(await runCli(['doctor'], {harnessSetup:{which:()=>null}})));`], { cwd: join(import.meta.dir, ".."), env: { ...process.env, HOME: home, TETHER_PROFILE: undefined, XDG_CONFIG_HOME: join(home, ".config"), TETHER_CONFIG_DIR: join(home, "profile"), TETHER_RUNTIME_DIR: join(home, "runtime") }, stdout: "pipe", stderr: "pipe" });
    const [normal, doctor] = (await new Response(child.stdout).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(await child.exited).toBe(0); expect(normal.exitCode).toBe(1); expect(normal.response.error.message).toContain(path);
    expect(doctor.exitCode).toBe(0); expect(doctor.response.data.defaultProfile.path).toBe(path); expect(doctor.response.data.defaultProfile.error).toContain(path);
  }
});

test("doctor reports plugin versions only when an installed plugin is behind", async () => {
  const { setupHarnesses, harnessDoctor } = await import("../src/cli/harness-setup");
  const home = await temporary(), config = resolveConfig({ configDir: join(home, "config"), runtimeDir: join(home, "runtime") });
  await mkdir(config.runtimeDir, { recursive: true }); await writeFile(join(config.runtimeDir, "listener.json"), '{"port":45210}');
  const options = { home, which: () => null }; const installed = await setupHarnesses(config, options);
  for (const host of ["claude", "codex"]) await writeFile(join(installed.directory, host, `tether/.${host}-plugin/plugin.json`), '{"version":"1.1.0"}');
  const file = join(home, ".codex/config.toml"); await mkdir(join(home, ".codex")); await writeFile(file, '[mcp_servers.tether]\nurl="http://127.0.0.1:45210/mcp"\n');
  for (const version of [undefined, "1.1.0", "1.2.0", "1.0.0"]) {
    const lines = await harnessDoctor(config, { home, which: name => name, run: async (exe) => JSON.stringify(exe === "claude" ? version ? [{ id: "tether@tether", enabled: true, version, mcpServers: { tether: { url: "http://127.0.0.1:45210/mcp" } } }] : [] : { installed: [] }) });
    expect(lines.filter(line => line.includes("Tether plugin"))).toEqual(version === "1.0.0" ? ["Claude Code: Tether plugin 1.0.0 installed, 1.1.0 available. Run tether setup to update it."] : []);
    expect(lines[1]).toBe("Codex: Tether server set up at http://127.0.0.1:45210/mcp.");
  }
});
