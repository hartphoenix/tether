import { openReader } from "./reader-launch";
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDaemon } from "../src/server/server";
import { resolveConfig } from "../src/server/config";
import { runCli } from "../src/cli/main";
import { TurnHandoffs } from "../src/server/turn-handoffs";
import { nameYourself } from "../src/shared/agent-identity";
import { macAccountCheck } from "./mac-account";

const identity = (f: { daemon: { service: { store: { identities: { find(id: string): any } } } } }, id: string) => f.daemon.service.store.identities.find(id);

async function fixture(options: Partial<Parameters<typeof createDaemon>[0]> = {}) {
  const directory = await mkdtemp("/tmp/tether-handoffs-"), path = join(directory, "doc.md");
  await writeFile(path, "# Garden editor\n\nReview this.\n");
  const config = resolveConfig({ profile: "test", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  let daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600_000, ...options }); await daemon.ready;
  const cli = async (args: string[], session = "agent") => (await runCli(args, { config, env: { PASEO_AGENT_ID: session, TETHER_PASEO_HOST_ID: "host" } })).response as any;
  const lease = () => daemon.hostTurns.lease("local", "host", "plugin");
  async function prompt(role?: string, additional = false) {
    const { cookie, base: base } = await openReader(daemon, (await daemon.service.open(path)).documentId);
    const response = await fetch(new URL(`api/turn-prompt${additional ? "?add=1" : role ? `?agentId=${encodeURIComponent(role)}` : ""}`, base), { headers: { cookie } });
    expect(response.ok).toBe(true);
    const { prompt } = await response.json() as { prompt: string };
    expect(prompt.split("\n\n")).toHaveLength(2);
    const handoff = /handoff:[a-f0-9-]{36}/.exec(prompt)![0];
    return { prompt, handoff };
  }
  return { directory, path, config, cli, lease, prompt, get daemon() { return daemon; },
    async restart() { await daemon.stop(); daemon = createDaemon({ ...macAccountCheck, config, startupGraceMs: 600_000, ...options }); await daemon.ready; },
    async close() { await daemon.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test("one copied join command gives the session its role and its review, and repeats after a restart", async () => {
  const f = await fixture();
  try {
    const { handoff, prompt } = await f.prompt();
    expect(prompt).toEndWith(` join '${handoff}'`);
    expect((await f.cli(["join", handoff])).error.code).toBe("turn_host_unavailable");
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(0);
    f.lease();
    expect((await f.cli(["note", f.path, "--name", "human", "--quote", "Review this.", "--body", "Please review."], "human")).ok).toBe(true);
    const applied = await f.cli(["join", handoff]);
    expect(applied.ok).toBe(true);
    // Not named after the document, and not told to pass the ID Tether already knows.
    const role = identity(f, applied.data.role);
    expect(role.name).toMatch(/^agent-[a-z0-9]{4}$/); expect(role.unnamed).toBe(true);
    expect(applied.data.news).toContain(nameYourself(role.name));
    expect(applied.data.news).not.toContain("agent ID");
    expect(applied.data.review.threads).toHaveLength(1);
    expect(applied.data.review).not.toHaveProperty("changes");
    expect((await f.cli(["join", handoff])).data.role).toBe(applied.data.role);
    expect((await f.cli(["join", handoff], "other")).error.code).toBe("handoff_used");
    await f.restart();
    // Joining again returns the same, even before the host reconnects.
    const again = await f.cli(["join", handoff]);
    expect(again.ok).toBe(true);
    expect(again.data.review).not.toHaveProperty("changes");
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(1);
  } finally { await f.close(); }
});

test("competing empty-slot handoffs cannot replace each other", async () => {
  const f = await fixture();
  try {
    f.lease();
    const a = await f.prompt(), b = await f.prompt();
    const outcomes = await Promise.all([f.cli(["join", a.handoff], "a"), f.cli(["join", b.handoff], "b")]);
    expect(outcomes.filter(r => r.ok)).toHaveLength(1);
    expect(outcomes.find(r => !r.ok).error.code).toBe("turn_slot_filled");
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(1);
  } finally { await f.close(); }
});

test("a takeover is global, preserves identity, and stale or replayed handoffs never restore a retired receiver", async () => {
  const f = await fixture();
  try {
    f.lease();
    const other = join(f.directory, "other.md"); await writeFile(other, "# Other\n");
    await f.cli(["add", f.path, other, "--name", "Original"], "old");
    const before = identity(f, "paseo:old");
    const a = await f.prompt("paseo:old"), stale = await f.prompt("paseo:old");
    expect(a.prompt).toContain("Take over this agent's Go button");
    const applied = await f.cli(["join", a.handoff], "new");
    expect(applied.ok).toBe(true);
    expect(applied.data.news).toStartWith('You took over "Original" with its Go buttons;');
    expect(identity(f, "paseo:old")).toEqual(before);
    expect(f.daemon.hostTurns.subscriptions().map(s => s.recipientId)).toEqual(["paseo:new", "paseo:new"]);
    expect((await f.cli(["join", a.handoff], "new")).ok).toBe(true);
    expect((await f.cli(["join", stale.handoff], "third")).error.code).toBe("agent_role_changed");
    const next = await f.prompt("paseo:old");
    expect((await f.cli(["join", next.handoff], "third")).ok).toBe(true);
    expect((await f.cli(["join", a.handoff], "new")).error.code).toBe("agent_role_changed");
    expect(f.daemon.hostTurns.subscriptions().every(s => s.recipientId === "paseo:third")).toBe(true);
  } finally { await f.close(); }
});

test("a review that can't be read leaves the role applied and says to call review", async () => {
  const f = await fixture();
  try {
    f.lease(); const { handoff } = await f.prompt();
    const source = f.daemon.service.source.bind(f.daemon.service);
    f.daemon.service.source = async () => { throw new Error("File temporarily unavailable"); };
    const result = await f.cli(["join", handoff]);
    expect(result.ok).toBe(true);
    expect(result.data).not.toHaveProperty("review");
    expect(result.data.news).toContain("call `review` for your review");
    f.daemon.service.source = source;
    expect((await f.cli(["join", handoff])).data.review).toEqual({ threads: [] });
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(1);
  } finally { await f.close(); }
});

test("expired handoffs and joins without an agent session fail before anything changes", async () => {
  const f = await fixture();
  try {
    const doc = await f.daemon.service.open(f.path);
    const store = new TurnHandoffs(f.daemon.service.store.db, () => 0);
    const expired = store.create({ documentId: doc.documentId!, kind: "assign" });
    expect((await f.cli(["join", expired.id])).error.code).toBe("handoff_expired");
    const { handoff } = await f.prompt();
    const result = await runCli(["join", handoff], { config: f.config, env: { TETHER_PASEO_HOST_ID: "host" } });
    expect(result.exitCode).toBe(2);
    expect((result.response as any).error.message).toBe("Run join from your own agent session: Paseo, Claude Code or Codex.");
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(0);
  } finally { await f.close(); }
});

test("a lost join response is asked again once, and its durable receipt answers", async () => {
  const f = await fixture(), originalFetch = globalThis.fetch;
  try {
    f.lease(); const { handoff } = await f.prompt(); let requests = 0;
    globalThis.fetch = Object.assign(async (input: any, init?: any) => {
      const response = await originalFetch(input, init);
      if (String(input).endsWith("/control/join") && ++requests === 1) {
        await response.arrayBuffer();
        return new Response('{"news":', { status: 200 });
      }
      return response;
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;
    const applied = await f.cli(["join", handoff]);
    expect(applied.ok).toBe(true);
    expect(requests).toBe(2);
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(1);
    expect(applied.data.review).not.toHaveProperty("changes");
  } finally { globalThis.fetch = originalFetch; await f.close(); }
});

test("a blocked connection is reported without claiming the service is down, and changes nothing", async () => {
  const f = await fixture(), originalFetch = globalThis.fetch;
  try {
    const { handoff } = await f.prompt();
    globalThis.fetch = Object.assign(async (input: any, init?: any) => {
      if (String(input).endsWith("/health")) throw Object.assign(new Error("Blocked socket"), { code: "EPERM" });
      return originalFetch(input, init);
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;
    const result = await f.cli(["join", handoff]);
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("daemon_unreachable");
    expect(result.error).not.toHaveProperty("details.outcome");
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(0);
  } finally { globalThis.fetch = originalFetch; await f.close(); }
});

test("an answer lost twice says the outcome is uncertain, and joining again settles it", async () => {
  const f = await fixture(), originalFetch = globalThis.fetch;
  try {
    f.lease(); const { handoff } = await f.prompt(); let applied = false;
    globalThis.fetch = Object.assign(async (input: any, init?: any) => {
      if (applied && String(input).endsWith("/health")) throw new Error("Connection interrupted");
      const response = await originalFetch(input, init);
      if (String(input).endsWith("/control/join")) {
        await response.arrayBuffer(); applied = true;
        return new Response('{"news":');
      }
      return response;
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;
    const result = await f.cli(["join", handoff]);
    expect(result.ok).toBe(false);
    expect(result.error.details.outcome).toBe("outcome_unknown");
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(1);
    globalThis.fetch = originalFetch;
    expect((await f.cli(["join", handoff])).ok).toBe(true);
  } finally { globalThis.fetch = originalFetch; await f.close(); }
});

test("joining keeps a caller's existing identity from another document", async () => {
  const f = await fixture();
  try {
    f.lease(); const other = join(f.directory, "other.md"); await writeFile(other, "# Other\n");
    await f.cli(["add", other, "--name", "Named by agent"]);
    const before = identity(f, "paseo:agent");
    const { handoff } = await f.prompt();
    const applied = await f.cli(["join", handoff]);
    expect(applied.data.role).toBe("paseo:agent");
    expect(identity(f, "paseo:agent")).toEqual(before);
  } finally { await f.close(); }
});

test("an add-agent handoff creates a separate Go identity without replacing the existing role", async () => {
  const f = await fixture();
  try {
    f.lease();
    await f.cli(["add", f.path, "--name", "Original"]);
    const original = identity(f, "paseo:agent");
    const { prompt, handoff } = await f.prompt(undefined, true);
    expect(prompt).toContain("another agent");
    expect((await f.cli(["join", handoff])).error.code).toBe("agent_already_registered");
    const added = await f.cli(["join", handoff], "second");
    expect(added.ok).toBe(true);
    expect(added.data.role).not.toBe(original.id);
    expect(identity(f, added.data.role).icon).not.toBe(original.icon);
    expect(identity(f, original.id)).toEqual(original);
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(2);
    expect((await f.cli(["join", handoff], "second")).ok).toBe(true);
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(2);
  } finally { await f.close(); }
});

test('reader handoffs require its Paseo host and only the recipient registers after delivery', async () => {
  const f = await fixture();
  try {
    const lease = f.lease();
    f.daemon.hostTurns.reportInventory('local', 'host', lease.token, { agents: [{ id: 'paseo:receiver', name: 'Receiver', workspaceId: 'workspace' }], workspaces: [{ id: 'workspace', projectId: 'project' }] });
    const grant = await f.daemon.service.open(f.path);
    const open = async (target?: Record<string, string>) => {
      const { cookie, base: base } = await openReader(f.daemon, grant.documentId, target);
      return (body?: object) => fetch(new URL('api/agent-reach', base), { method: body ? 'POST' : 'GET', headers: { cookie, origin: f.daemon.origin, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    };
    const browser = await open();
    expect((await (await browser()).json()).create).toBe(false);
    expect((await browser({ agentId: 'paseo:receiver', operationId: 'bad' })).ok).toBe(false);
    const reader = await open({ host: 'paseo', hostId: 'host', workspaceId: 'workspace' });
    expect((await (await reader()).json()).create).toBe(true);
    expect((await reader({ agentId: 'paseo:unknown', operationId: 'bad' })).ok).toBe(false);
    const result = await reader({ agentId: 'paseo:receiver', operationId: 'invite' });
    expect(result.ok).toBe(true);
    const { signalId } = await result.json();
    const signal = f.daemon.hostTurns.signal(signalId)!;
    expect(signal.text).toContain(' join ');
    expect(f.daemon.hostTurns.subscriptions()).toHaveLength(0);
    const handoff = /handoff:[a-f0-9-]{36}/.exec(signal.text)![0];
    expect((await f.cli(['join', handoff], 'receiver')).ok).toBe(true);
    expect(f.daemon.hostTurns.subscriptions()[0]!.recipientId).toBe('paseo:receiver');
  } finally { await f.close(); }
});

test('composer agent-menu bridge reuses document-scoped role actions', async () => {
  const f = await fixture();
  try {
    f.lease();
    const handoff = await f.prompt();
    const assigned = await f.cli(['join', handoff.handoff]);
    const documentId = f.daemon.hostTurns.subscriptions()[0]!.documentId;
    const agentId = assigned.data.role;
    const menu = (input: object) => f.daemon.turnOperation('adapter', { action: 'agent-menu', hostId: 'host', input: { documentId, workspaceId: 'workspace', ...input } }) as Promise<any>;
    const renamed = await menu({ action: 'rename', agentId, name: 'Composer builder' });
    expect(renamed.identity.name).toBe('Composer builder');
    const takeover = await menu({ action: 'prompt', agentId });
    expect(takeover.prompt).toContain(' join ');
    const reach = await menu({ action: 'reach' });
    expect(reach.groups[0].agents[0].name).toBe('Composer builder');
    await expect(menu({ action: 'rename', agentId: 'paseo:unknown', name: 'Unknown' })).rejects.toThrow('not registered');
    const registration = f.daemon.hostTurns.subscriptions().find(s => s.agentId === agentId)!;
    f.daemon.service.store.ensureLocation(registration.machineId, '/another-document.md', 0, 'another-document');
    f.daemon.hostTurns.register({ ...registration, documentId: 'another-document' });
    f.daemon.hostTurns.register({ ...registration, agentId: 'paseo:other-role' });
    const go = await menu({ action: 'go', agentId, operationId: 'composer-go' });
    expect(f.daemon.hostTurns.signal(go.signalId)).toMatchObject({ agentId, documentId });
    expect(f.daemon.hostTurns.agents('another-document')[0]!.state).toBe('ready');
    expect(await menu({ action: 'remove', agentId })).toEqual({ removed: true });
    expect(f.daemon.hostTurns.agents(documentId).map(a => a.agentId)).toEqual(['paseo:other-role']);
    expect(f.daemon.hostTurns.agents('another-document').map(a => a.agentId)).toEqual([agentId]);
    expect(await menu({ action: 'remove', agentId })).toEqual({ removed: false });
  } finally { await f.close(); }
});


test('Go-docs document bridge allowlists actions and ignores client paths and targets', async () => {
  const revealed: string[] = [], opened: string[] = []; let picks = 0;
  const f = await fixture({ pickFiles: async () => { picks++; return []; }, hostAdapter: {
    id: 'paseo', detect: async () => true,
    capabilities: () => ({ embeddedBrowser: true, fileNavigatorHook: false, revealFile: true }),
    openView: async () => {}, revealFile: async path => { revealed.push(path); }, openExternal: async path => { opened.push(path); },
  } });
  try {
    expect((await runCli(['add', f.path], { config: f.config, env: {} })).response.ok).toBe(true);
    const listed = await f.cli(['folio', 'list', '--view', 'all']);
    const documentId = listed.data.files[0].id;
    const menu = (input: object) => f.daemon.turnOperation('adapter', { action: 'document-menu', hostId: 'host', input: { documentId, workspaceId: 'workspace', ...input } }) as Promise<any>;
    for (const action of ['pin', 'unpin', 'export', 'delete-conversation', 'trash', 'delete', 'settings', 'service', 'add', '__proto__', 'constructor']) {
      await expect(menu({ action, confirmed: true })).rejects.toThrow('Unknown document menu action');
    }
    await expect(menu({ action: 'copy-path', documentId: crypto.randomUUID() })).rejects.toThrow('no longer exists');
    await expect(menu({ action: 'copy-path', documentId: undefined, path: f.path })).rejects.toThrow('document ID');
    expect(await menu({ action: 'copy-path', path: '/unregistered.md', documentIds: [crypto.randomUUID()], target: '/elsewhere' })).toEqual({ copiedPath: listed.data.files[0].path });
    await menu({ action: 'reveal', path: '/unregistered.md' });
    await menu({ action: 'default', path: '/unregistered.md' });
    expect(revealed).toEqual([listed.data.files[0].path]); expect(opened).toEqual(revealed);
    await menu({ action: 'locate', target: '/unregistered.md' }); expect(picks).toBe(1);
    await menu({ action: 'archive' });
    expect((await f.cli(['folio', 'list', '--view', 'all'])).data.files.find((file: any) => file.id === documentId).view).toBe('archive');
    await menu({ action: 'restore' });
    expect((await f.cli(['folio', 'list', '--view', 'all'])).data.files.find((file: any) => file.id === documentId).view).toBe('active');
    const { controlRequest } = await import('../src/server/lifecycle');
    await controlRequest(f.config, '/control/folio/settings', { retention: { mode: 'immediate' }, confirmed: true });
    expect(await menu({ action: 'archive' })).toEqual({ confirmationRequired: true });
    expect((await f.cli(['folio', 'list', '--view', 'all'])).data.files.find((file: any) => file.id === documentId).view).toBe('active');
    await menu({ action: 'remove-entry' });
    expect((await f.cli(['folio', 'list', '--view', 'all'])).data.files.some((file: any) => file.id === documentId)).toBe(false);
  } finally { await f.close(); }
});


test('Go-docs cannot remove a conversation and immediate archive requires confirmation', async () => {
  const f = await fixture();
  try {
    const note = join(f.directory, 'note.txt'); await writeFile(note, 'Keep this conversation.');
    expect((await f.cli(['note', f.path, '--name', 'human', '--quote', 'Review this.', '--body-file', note], 'human')).ok).toBe(true);
    const documentId = (await f.cli(['folio', 'list', '--view', 'all'])).data.files[0].id;
    const menu = (action: string, confirmed = false) => f.daemon.turnOperation('adapter', { action:'document-menu', hostId:'host', input:{ documentId, workspaceId:'workspace', action, confirmed } });
    await expect(menu('remove-entry', true)).rejects.toThrow('conversation history');
    const { controlRequest } = await import('../src/server/lifecycle');
    await controlRequest(f.config, '/control/folio/settings', { retention:{mode:'immediate'}, confirmed:true });
    expect(await menu('archive')).toEqual({confirmationRequired:true});
    expect((await f.cli(['folio', 'list', '--view', 'all'])).data.files).toHaveLength(1);
    await menu('archive', true);
    expect((await f.cli(['folio', 'list', '--view', 'all'])).data.files).toHaveLength(0);
  } finally { await f.close(); }
});

test("joined sessions keep MCP review under the Go role, known from the plugin URL", async () => {
  const f = await fixture();
  try {
    f.lease();
    const { handoff } = await f.prompt();
    const assigned = await f.cli(["join", handoff], "original");
    expect(assigned.ok).toBe(true);
    const role = assigned.data.role;
    const call = async (name: string, args: Record<string, unknown>, query = "") => {
      const response = await fetch(`${f.daemon.origin}/mcp${query}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { doc: f.path, ...args } } }) });
      const { result } = await response.json() as any;
      return { isError: result.isError, text: result.content[0].text as string };
    };
    expect((await call("review", { name: "Doc agent" }, "?callerAgentId=original")).isError).toBeUndefined();
    expect((await call("note", { name: "human", quote: "Review this", body: "Please review" })).text).toMatch(/^Started thread /);
    const threadId = JSON.parse((await call("review", { all: true }, "?callerAgentId=original")).text).threads[0].id;
    const missing = await call("review", { name: "Doc agent" });
    expect(JSON.parse(missing.text).error).toEqual({ code: "agent_name_taken", message: 'Another agent is named "Doc agent". Pass a different name.' });
    const review = async (session: string) => {
      const plugin = `?callerAgentId=${session}`;
      expect((await call("review", {}, plugin)).isError).toBeUndefined();
      expect((await call("reply", { thread: threadId, body: `Reviewed by ${session}` }, plugin)).isError).toBeUndefined();
      expect((await call("acknowledge", {}, plugin)).isError).toBeUndefined();
      expect(JSON.parse((await call("thread", { thread: threadId }, plugin)).text).messages.at(-1).author).toBe("Doc agent");
      const grant = await f.daemon.service.open(f.path);
      expect(f.daemon.service.store.acknowledgement({ documentId: grant.documentId }, role)).toMatchObject({ bodyRevision: expect.any(String) });
    };
    await review("original");
    const takeover = await f.prompt(role);
    expect((await f.cli(["join", takeover.handoff], "replacement")).data.role).toBe(role);
    await review("replacement");
    const retired = await call("review", { agent: role });
    expect(JSON.parse(retired.text).error.code).toBe("agent_role_reassigned");
  } finally { await f.close(); }
});
