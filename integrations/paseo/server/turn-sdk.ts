import type { PaseoApi, PaseoAgentListResult, PaseoWorkspaceListResult } from "@getpaseo/client";
import type { ReachInventory } from "../shared/turns";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export type Position = { epoch: string; seq: number };
export type TimelinePage = {
  entries: { seq: number; item: { type: string; text?: string; clientMessageId?: string; messageId?: string } }[];
  endCursor: Position | null; startCursor: Position | null; hasOlder: boolean; hasNewer: boolean; epoch: string;
};
export type AgentSnapshot = { status: string; archivedAt?: string | null; pendingPermissions?: unknown[]; lastError?: unknown; activeTurn?: unknown };
export type TurnAgentHandle = {
  refresh(): Promise<{ agent: AgentSnapshot } | null>;
  send(text: string, options: { messageId: string; activeTurnBehavior: "steer" | "interrupt" }): Promise<void>;
  timeline: { refetch(options?: { direction?: "tail" | "after"; cursor?: Position; limit?: number; projection?: "canonical" }): Promise<TimelinePage> };
  subscribe(fn: () => void): () => void;
};
export type TurnHost = { hostId: string; home: string; agent(id: string): TurnAgentHandle; inventory?(): Promise<ReachInventory>; createAgent?(workspaceId: string, templateId: string | undefined, operationId: string): Promise<string>; disconnected(fn: () => void): () => void; close(): Promise<void> };

function paseoHome(): string {
  const raw = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return resolve(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
}

/** Local daemon identity, shared with the SDK connector and independent of Go leases. */
export async function readPaseoHostId(home = paseoHome()): Promise<string> {
  const hostId = await readFile(join(home, "server-id"), "utf8").then(value => value.trim(), () => "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/.test(hostId)) throw new Error("Paseo host identity is unavailable.");
  return hostId;
}

const processClientId = `cid_tether_${crypto.randomUUID().replace(/-/g, "")}`;
const load = async (runtime: NodeJS.Require, specifier: string) => import(pathToFileURL(runtime.resolve(specifier)).href);
const need = (module: Record<string, unknown>, name: string, specifier: string) => {
  if (typeof module[name] !== "function") throw new Error(`Paseo's ${specifier} has no ${name}.`);
};

/**
 * Paseo's own modules, resolved from `runtimePath` (a file inside the daemon's
 * runtime), never from PATH or a second SDK installation. Paseo 0.14 and later
 * provide a public Node host client; earlier hosts provide their CLI's connector.
 */
export async function loadHostModules(runtimePath: string) {
  const runtime = createRequire(runtimePath);
  const sdk = await load(runtime, "@getpaseo/client");
  need(sdk, "createPaseoApi", "@getpaseo/client");
  let nodeClient: string | undefined;
  try { nodeClient = runtime.resolve("@getpaseo/client/node"); } catch (error) {
    if (!["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes((error as { code?: string })?.code ?? "")) throw error;
  }
  if (nodeClient) {
    const node = await import(pathToFileURL(nodeClient).href);
    need(node, "createHostClient", "@getpaseo/client/node");
    const control = await load(runtime, "@getpaseo/server/daemon-control");
    for (const name of ["waitForDaemonReady", "readLocalCredentialForTarget"]) need(control, name, "@getpaseo/server/daemon-control");
    return { sdk, node, control };
  }
  const connector = await load(runtime, "@getpaseo/cli/dist/utils/client.js");
  need(connector, "connectToDaemon", "CLI connector");
  return { sdk, connector };
}

/** An authenticated connection to the local daemon at `home`. */
export async function connectHostClient(modules: Awaited<ReturnType<typeof loadHostModules>>, home: string, timeout = 10_000) {
  if (modules.connector) return modules.connector.connectToDaemon({ target: { kind: "instance", home }, timeout });
  const { node, control } = modules;
  const { listen } = await control.waitForDaemonReady(home, { timeoutMs: timeout });
  // A client ID of our own: sharing the CLI's would let a `paseo` command take over this session.
  const client = node.createHostClient(listen, {
    clientId: processClientId, clientType: "cli", connectTimeoutMs: timeout, reconnect: { enabled: false },
    localCredential: () => control.readLocalCredentialForTarget(home, listen) ?? undefined,
  });
  try { await client.connect(); } catch (error) { await client.close().catch(() => {}); throw error; }
  return client;
}

/** Paseo's plugin context has no startup API, so the adapter opens its own connection. */
export async function connectTurnHost(): Promise<TurnHost> {
  const modules = await loadHostModules(process.argv[1]!);
  const home = paseoHome();
  const hostId = await readPaseoHostId(home);
  const client = await connectHostClient(modules, home);
  const api: PaseoApi = modules.sdk.createPaseoApi(client);
  return {
    hostId, home,
    agent: id => api.agents.ref(id) as unknown as TurnAgentHandle,
    inventory: async () => {
      const agents: ReachInventory["agents"] = [], workspaces: ReachInventory["workspaces"] = [];
      let cursor: string | undefined;
      do {
        const page: PaseoAgentListResult = await api.agents.list({ filter: { includeArchived: false }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 100, ...(cursor ? { cursor } : {}) } });
        agents.push(...page.entries.map(({ agent }) => ({ id: `paseo:${agent.id}`, name: agent.title || agent.id, workspaceId: agent.workspaceId, projectId: undefined, canCreate: !!agent.provider && !!agent.model })));
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor);
      cursor = undefined;
      do {
        const page: PaseoWorkspaceListResult = await api.workspaces.list({ page: { limit: 100, ...(cursor ? { cursor } : {}) } });
        workspaces.push(...page.entries.map((workspace) => ({ id: workspace.id, projectId: workspace.projectId })));
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor);
      for (const agent of agents) agent.projectId = workspaces.find(w => w.id === agent.workspaceId)?.projectId;
      return { agents, workspaces };
    },
    createAgent: async (workspaceId, templateId, operationId) => {
      let template = templateId ? (await api.agents.ref(templateId.replace(/^paseo:/, "")).refresh())?.agent : undefined;
      if (!template || template.archivedAt || !template.provider || !template.model) {
        let cursor: string | undefined;
        do {
          const page: PaseoAgentListResult = await api.agents.list({ filter: { includeArchived: false }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 100, ...(cursor ? { cursor } : {}) } });
          template = page.entries.map(({ agent }) => agent).find(agent => agent.workspaceId === workspaceId && agent.provider && agent.model);
          cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
        } while (!template && cursor);
      }
      if (!template?.provider || !template.model) throw new Error("No agent in this workspace supplies a provider and model.");
      const agent = await api.workspaces.ref(workspaceId).agents.create({ config: { provider: `${template.provider}/${template.model}` }, idempotencyKey: operationId });
      return `paseo:${agent.id}`;
    },
    disconnected: fn => client.subscribeConnectionStatus((state: { status: string }) => { if (state.status !== "connected") fn(); }),
    close: async () => { try { await api.dispose(); } finally { await client.close(); } },
  };
}
