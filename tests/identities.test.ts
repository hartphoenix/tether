import { openReader, readerSocket } from "./reader-launch";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli, sessionAgent } from "../src/cli/main";
import { readControlToken, resolveConfig } from "../src/server/config";
import { createDaemon, type TetherDaemon } from "../src/server/server";
import { PrivateStore } from "../src/storage/private-store";
import { ACTIVE_AGENT_MS, AGENT_COLOR_COUNT, AGENT_ICON_NAMES, nameYourself, type Identity } from "../src/shared/agent-identity";

const directories: string[] = [];
const daemons: TetherDaemon[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(join("/tmp", "tether-identities-"));
  directories.push(directory);
  const path = join(directory, "document.md");
  await writeFile(path, "A unique passage for agents.\n");
  const config = resolveConfig({ profile: "identities", runtimeDir: join(directory, "runtime"), configDir: join(directory, "config") });
  const daemon = createDaemon({ config, startupGraceMs: 600_000, web: () => new Response("web") });
  daemons.push(daemon);
  await daemon.ready;
  const view = await openReader(daemon, (await daemon.service.open(await realpath(path))).documentId), { location, cookie } = view;
  const api = (pathname: string, init: RequestInit = {}) => fetch(new URL(pathname, `${daemon.origin}${location}`).href, {
    ...init, headers: { cookie, origin: daemon.origin, "content-type": "application/json", ...init.headers },
  });
  const cli = async (args: string[], env: Record<string, string> = {}, body = "A note.") => (await runCli(args, { config, env, readBody: async () => body })).response as { ok: boolean; data?: any; error?: { code: string; message: string } };
  return { path: await realpath(path), config, daemon, api, cli, view };
}

const agentA = { CLAUDE_CODE_SESSION_ID: "session-a" };
const agentB = { CLAUDE_CODE_SESSION_ID: "session-b" };

test("a taken-over role preserves its identity and name and rejects the retired session", () => {
  const store = new PrivateStore();
  const before = store.identities.claim("paseo:old", "Builder", 1000, "flame").identity;
  expect(store.identities.takeOver("paseo:old", "paseo:new", "paseo:old", 2000)).toEqual(before);
  expect(store.identities.signingId("paseo:new")).toBe("paseo:old");
  expect(() => store.identities.signingId("paseo:old")).toThrow("taken over");
  expect(store.identities.claim("paseo:old", "Different name", 2001).identity).toEqual(before);
  expect(() => store.identities.takeOver("paseo:old", "paseo:third", "paseo:old")).toThrow("changed receivers");
  expect(store.identities.takeOver("paseo:old", "paseo:new", "paseo:old")).toEqual(before);
});
test("new agents choose a free icon and receive the next color; occupied icons and recoloring are refused", () => {
  const store = new PrivateStore();
  const now = 1000;
  const first = store.identities.claim("first", "First", now, "flame").identity;
  const second = store.identities.claim("second", "Second", now + 1, "blender").identity;
  expect(first.icon).toBe("flame");
  expect(first.colorSlot).toBe(1);
  expect(second.colorSlot).toBe(2);
  expect(store.identities.availableIcons(now)).not.toContain("flame");
  expect(() => store.identities.claim("third", "Third", now, "flame")).toThrow("held");
  expect(() => store.identities.claim("first", "First", now, "cake-slice")).toThrow("keeps its icon");
  expect(() => store.identities.claim("fourth", "Fourth", now, "missing")).toThrow("Choose an icon");
  expect(store.identities.availableIcons(now + ACTIVE_AGENT_MS + 1)).toContain("flame");
});

test("the CLI's session is Paseo's, then Claude Code's, then Codex's; without one the service issues an ID", () => {
  expect(sessionAgent({ PASEO_AGENT_ID: "p1", CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" })).toBe("paseo:p1");
  expect(sessionAgent({ CLAUDE_CODE_SESSION_ID: "c1", CODEX_THREAD_ID: "x1" })).toBe("claude:c1");
  expect(sessionAgent({ CODEX_THREAD_ID: " x1 " })).toBe("codex:x1");
  expect(sessionAgent({ PASEO_AGENT_ID: " ", CLAUDE_CODE_SESSION_ID: "" })).toBeUndefined();
});

test("Codex signs reviews and registers for Go with one session identity", async () => {
  const { cli, path, daemon } = await fixture();
  const env = { CODEX_THREAD_ID: "reviewer" };
  expect((await cli(["review", path, "--name", "Codex reviewer"], env)).ok).toBe(true);
  const added = await cli(["add", path], env);
  expect(added).toMatchObject({ ok: true, data: { go: [{ registered: true, name: "Codex reviewer" }] } });
  expect(daemon.hostTurns.agents(daemon.service.store.documentForPath(path)!.id).map(agent => agent.agentId)).toEqual(["codex:reviewer"]);
  expect(daemon.service.store.lastObservation(path, "codex:reviewer")).toStartWith("r-");
});

test("icons go least recently used to agents without one; an exhausted pool reuses the oldest with a new color", () => {
  const store = new PrivateStore();
  let now = 1_000_000;
  const claimed = AGENT_ICON_NAMES.map((_, index) => store.identities.claim(`agent-${index}`, `Agent ${index}`, now += 1_000).identity);
  expect(new Set(claimed.map(identity => identity.icon)).size).toBe(AGENT_ICON_NAMES.length);
  expect(claimed.slice(0, AGENT_COLOR_COUNT).map(identity => identity.colorSlot)).toEqual(Array.from({ length: AGENT_COLOR_COUNT }, (_, index) => index + 1));
  // All 28 are active: the next agent takes the least recently used icon, in a color unlike its holder's.
  const extra = store.identities.claim("extra", "Extra", now += 1_000).identity;
  expect(extra.icon).toBe(claimed[0]!.icon);
  expect(extra.colorSlot).not.toBe(claimed[0]!.colorSlot);
  // Keep every agent but #5 active; 24 hours after #5 was last seen, its icon is the only free one.
  now += ACTIVE_AGENT_MS + 1;
  claimed.forEach((identity, index) => { if (index !== 5) store.identities.touch(identity.id, now); });
  store.identities.touch("extra", now);
  const returned = store.identities.claim("late", "Late", now).identity;
  expect(returned.icon).toBe(claimed[5]!.icon);
  // Old identities keep what they were given.
  expect(store.identities.resolve(["agent-5"])[0]).toEqual(claimed[5]!);
});

test("names are unique among active agents, case-insensitively, and free again after 24 hours", () => {
  const store = new PrivateStore();
  const now = 5_000_000;
  store.identities.claim("a", "Go button design", now);
  expect(() => store.identities.claim("b", " go BUTTON design ", now)).toThrow('Another agent is named "Go button design". Pass a different name.');
  expect(() => store.identities.claim("b", "human", now)).toThrow(/reserved/);
  expect(store.identities.claim("b", "Go button review", now).identity.name).toBe("Go button review");
  expect(() => store.identities.rename("b", "go button design", now)).toThrow(/easy to tell apart/);
  expect(store.identities.claim("c", "Go button design", now + ACTIVE_AGENT_MS + 1).identity.name).toBe("Go button design");
  // A refused name is never suffixed into another.
  expect(store.identities.find("b")!.name).toBe("Go button review");
  expect(store.identities.find("c")!.name).toBe("Go button design");
});

test("an agent's first name sticks; a human rename still wins", () => {
  const store = new PrivateStore();
  expect(store.identities.claim("a", "First", 1).identity.name).toBe("First");
  expect(store.identities.claim("a", "Second", 2)).toMatchObject({ identity: { name: "First" }, nameKept: false });
  store.identities.rename("a", "Hart's choice", 3);
  expect(store.identities.claim("a", "Third", 4)).toMatchObject({ identity: { name: "Hart's choice" }, nameKept: true });
});

test("the resolver registers unknown IDs and legacy strings, and identityRevision follows renames", async () => {
  const { api } = await fixture();
  const revision = async () => (await (await api("api/turns")).json() as { identityRevision: number }).identityRevision;
  const before = await revision();
  const resolved = await (await api("api/identities?ids=assistant,claude%3Aunknown,human")).json() as { identities: any[]; identityRevision: number };
  expect(resolved.identities).toEqual([
    { id: "assistant", name: "assistant", icon: expect.any(String), colorSlot: expect.any(Number), kind: "agent" },
    { id: "claude:unknown", name: "claude:unknown", icon: expect.any(String), colorSlot: expect.any(Number), kind: "agent" },
    { id: "human", name: "human", icon: null, colorSlot: null, kind: "human" },
  ]);
  expect(resolved.identities[0].icon).not.toBe(resolved.identities[1].icon);
  const registered = await revision();
  expect(registered).toBeGreaterThan(before);
  // A second lookup registers nothing new.
  await api("api/identities?ids=assistant");
  expect(await revision()).toBe(registered);
  // Lazily registered legacy strings don't hold their name.
  expect((await api("api/identities/rename", { method: "POST", body: JSON.stringify({ id: "claude:unknown", name: "assistant" }) })).status).toBe(200);
  expect(await revision()).toBeGreaterThan(registered);
  expect((await api("api/identities/rename", { method: "POST", headers: { origin: "http://evil.invalid" }, body: JSON.stringify({ id: "assistant", name: "x" }) })).status).toBe(403);
});

test("a rename reaches an open reader's socket without a request from the reader", async () => {
  const { api, daemon, view } = await fixture();
  await api("api/identities?ids=claude%3Aunknown");
  const socket = await readerSocket(daemon, view);
  const first = await socket.next(event => event.type === "document");
  // Renamed through another route, as the CLI or an agent would.
  expect((await api("api/identities/rename", { method: "POST", body: JSON.stringify({ id: "claude:unknown", name: "Planner" }) })).status).toBe(200);
  const document = await socket.next(event => event.type === "document");
  const turns = await socket.next(event => event.type === "turns" && event.identityRevision === document.identityRevision);
  expect(document.identityRevision).toBeGreaterThan(first.identityRevision);
  expect(turns.identityRevision).toBe(document.identityRevision);
  socket.close();
});

test("agents sign with their IDs; review and acknowledgement key on the ID; a human rename outranks name", async () => {
  const { path, api, cli } = await fixture();
  const note = await cli(["note", path, "--name", "Reviewer", "--quote", "unique passage", "--body", "A note."], agentA);
  expect(note.ok).toBe(true);
  expect(note.data).not.toHaveProperty("agent");
  // Another active agent can't take the name.
  const clash = await cli(["review", path, "--name", "reviewer"], agentB);
  expect(clash.error).toMatchObject({ code: "agent_name_taken" });
  const reviewB = await cli(["review", path, "--name", "Editor"], agentB);
  expect(reviewB.data.threads).toEqual([expect.objectContaining({ messages: [{ author: "Reviewer", body: "A note." }] })]);
  // Own events are excluded by ID.
  expect((await cli(["review", path], agentA)).data.threads).toEqual([]);
  expect((await cli(["acknowledge", path], agentB)).ok).toBe(true);
  expect((await cli(["review", path], agentB)).data.threads).toEqual([]);
  // Hart renames agent A; A's own name no longer changes it, and every message shows the new name.
  const renamed = await (await api("api/identities/rename", { method: "POST", body: JSON.stringify({ id: "claude:session-a", name: "Security sweep" }) })).json() as { identity: { name: string } };
  expect(renamed.identity.name).toBe("Security sweep");
  const reply = await cli(["reply", path, note.data.thread, "--name", "Reviewer", "--body", "More."], agentA);
  expect(reply.data.news).toBe(`Replied in thread ${note.data.thread}. ` + 'The human named you "Security sweep"; Tether shows that name instead of yours.');
  expect((await (await api("api/identities?ids=claude%3Asession-a")).json() as { identities: Array<{ name: string }> }).identities[0]!.name).toBe("Security sweep");
  // The human's own CLI notes stay the human's.
  expect((await cli(["note", path, "--name", "human", "--quote", "unique passage", "--body", "From Hart."], agentA)).ok).toBe(true);
  const threads = (await cli(["review", path], agentB)).data.threads as Array<{ messages: Array<{ author: string }> }>;
  expect(threads.map(thread => thread.messages.at(-1)!.author)).toEqual(["Security sweep", "you"]);
});

test("a route call that names no agent is issued an ID", async () => {
  const { path, config, daemon } = await fixture();
  const token = await readControlToken(config);
  const review = await fetch(`${daemon.origin}/control/review`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ doc: path, name: "Route caller" }) }).then(response => response.json() as Promise<any>);
  expect(review.agent).toMatch(/^tether:[a-f0-9]{12}$/);
  // The tools' sentence names their `agent` argument; the CLI's names its flag.
  expect(review.news).toStartWith("Tether couldn't tell which agent you are, so it issued you the ID in `agent`. Pass it as agent on every later call.");
  expect(daemon.service.store.identities.find(review.agent)!.name).toBe("Route caller");
});

test("an agent without a session is issued an ID, told to pass it back, and keeps its name with it", async () => {
  const { path, cli } = await fixture();
  const first = await cli(["review", path, "--name", "Plain terminal"]);
  const id = first.data.agent as string;
  expect(id).toMatch(/^tether:[a-f0-9]{12}$/);
  expect(first.data.news).toBe("Tether couldn't tell which agent you are, so it issued you the ID in `agent`. Pass it as `--agent` on every later command.");
  const again = await cli(["review", path, "--agent", id]);
  expect(again.ok).toBe(true);
  expect(again.data).not.toHaveProperty("agent");
  // Forgetting the ID is refused rather than silently splitting the agent in two.
  expect((await cli(["review", path, "--name", "Plain terminal"])).error).toMatchObject({ code: "agent_name_taken" });
  // An issued identity whose command failed is discarded, so its name stays free.
  expect((await cli(["review", join(path, "..", "missing.md"), "--name", "Fresh name"])).ok).toBe(false);
  expect((await cli(["review", path, "--name", "Fresh name", "--agent", "claude:other"])).ok).toBe(true);
});

test("waits are keyed by agent ID and the reader presses one agent by ID", async () => {
  const { path, daemon, api, cli } = await fixture();
  await cli(["review", path, "--name", "Builder"], agentA);
  await cli(["review", path, "--name", "Checker"], agentB);
  const waitA = cli(["wait", path], agentA);
  const waitB = cli(["wait", path, "--timeout", "2"], agentB);
  const agents = async () => (await (await api("api/turns")).json() as { agents: Array<{ agentId: string; state: string }> }).agents;
  for (let i = 0; i < 100 && (await agents()).filter(agent => agent.state === "ready").length < 2; i++) await Bun.sleep(20);
  expect((await agents()).sort((a, b) => a.agentId.localeCompare(b.agentId))).toMatchObject([{ agentId: "claude:session-a", state: "ready" }, { agentId: "claude:session-b", state: "ready" }]);
  const identities = (await (await api("api/identities?ids=claude%3Asession-a,claude%3Asession-b")).json() as { identities: Array<{ name: string; icon: string }> }).identities;
  expect(identities.map(identity => identity.name)).toEqual(["Builder", "Checker"]);
  expect(identities[0]!.icon).not.toBe(identities[1]!.icon);
  expect(await (await api("api/turn", { method: "POST", body: JSON.stringify({ agentId: "claude:session-a" }) })).json()).toMatchObject({ signalId: expect.any(String), agentId: "claude:session-a" });
  expect((await waitA).data).toMatchObject({ turn: { doc: path, cursor: expect.any(String) } });
  expect((await waitB).data).toMatchObject({ turn: null });
});

test("a reply without a name lands under a placeholder, and the agent's first name replaces it on that message", async () => {
  const { path, api, cli } = await fixture();
  const note = await cli(["note", path, "--name", "human", "--quote", "unique passage", "--body", "From Hart."], agentA);
  const reply = await cli(["reply", path, note.data.thread, "--body", "Unnamed reply."], agentA);
  expect(reply.ok).toBe(true);
  const shown = async () => (await (await api("api/identities?ids=claude%3Asession-a")).json() as { identities: Identity[] }).identities[0]!;
  const placeholder = (await shown()).name;
  expect(placeholder).toMatch(/^agent-[a-z0-9]{4}$/);
  expect(reply.data.news).toEndWith(nameYourself(placeholder));
  expect(reply.data).not.toHaveProperty("agent");
  expect(await shown()).toMatchObject({ name: placeholder, unnamed: true });
  // Another agent's placeholder differs; a name shaped like a placeholder doesn't count as naming.
  const other = await cli(["review", path, "--name", placeholder], agentB);
  const otherName = /"(agent-[a-z0-9]{4})"/.exec(other.data.news)![1];
  expect(otherName).not.toBe(placeholder);
  // The first call with a name names the agent; the reader's earlier message now shows it.
  const named = await cli(["review", path, "--name", "Naming research"], agentA);
  expect(named.data).not.toHaveProperty("news");
  expect(await shown()).toEqual({ id: "claude:session-a", name: "Naming research", icon: expect.any(String), colorSlot: expect.any(Number), kind: "agent" });
  const thread = (await cli(["thread", path, note.data.thread], agentA)).data;
  expect(thread.messages.at(-1).author).toBe("Naming research");
  // Later names are ignored without an error, and a longer name is kept whole.
  expect((await cli(["review", path, "--name", "Something else"], agentA)).data).not.toHaveProperty("news");
  expect((await shown()).name).toBe("Naming research");
  const long = "A deliberately long name for an agent that explains its whole task";
  expect((await cli(["review", path, "--name", long], { CLAUDE_CODE_SESSION_ID: "session-c" })).ok).toBe(true);
  expect((await (await api("api/identities?ids=claude%3Asession-c")).json() as { identities: Identity[] }).identities[0]!.name).toBe(long);
});

test("registering for Go names nobody after the document", async () => {
  const { path, cli } = await fixture();
  await writeFile(path, "# Garden planner\n\nA unique passage for agents.\n");
  const added = await cli(["add", path], agentB);
  expect(added.data.go).toMatchObject([{ registered: true, unnamed: true }]);
  expect(added.data.go[0].name).toMatch(/^agent-[a-z0-9]{4}$/);
  expect(added.data.news).toContain(nameYourself(added.data.go[0].name));
});
