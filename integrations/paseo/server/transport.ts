import type { FolioView } from "../shared/contracts";
import type { TetherConnection } from "./connection";
import { readPaseoHostId } from "./turn-sdk";

export type LibraryTransport = {
  agentChat(documentId: string, roleId: string, hostId: string): Promise<{ agentId: string; hostId: string }>;
  /** Show agent-chat intents to this plugin while a composer shows a chat on `hostId`, or stop with null. */
  agentChatHost(hostId: string | null): Promise<unknown>;
  acknowledge(ids: string[]): Promise<unknown>;
  /** The Folio, or with `agentId` only the documents that agent has a role on. */
  list(view?: "active" | "all", agentId?: string): Promise<{ files: Array<Record<string, unknown>> }>;
  open(path: string, workspaceId: string, openThreads?: boolean): Promise<void>;
  pin(path: string, pinned: boolean): Promise<unknown>;
  theme(clientId: string, theme: string | null): Promise<unknown>;
  folio(workspaceId: string): Promise<FolioView>;
};

/** `id:<document>` names a document by ID, as the CLI's arguments did; anything else is a path. */
function selection(path: string): { documentId: string } | { path: string } {
  return path.startsWith("id:") ? { documentId: path.slice(3) } : { path };
}

export function localTransport(connection: Pick<TetherConnection, "request" | "instance">, hostId: () => Promise<string> = readPaseoHostId): LibraryTransport {
  const target = async (workspaceId: string) => {
    // Never mint a permanently unbound session while the turn adapter reconnects.
    const id = await hostId();
    if (!id) throw new Error("Paseo host identity is unavailable.");
    return { host: "paseo", hostId: id, workspaceId };
  };
  const host = (operation: string, body: unknown, person = false) => connection.request(`/control/hosts/paseo/${operation}`, body, { person });
  // A person's action starts a quit Tether, as their CLI command did; the rest is automatic.
  const person = { person: true };
  return {
    agentChat: (documentId, roleId, hostId) => host("agent-chat", { documentId, roleId, hostId }, true) as Promise<{ agentId: string; hostId: string }>,
    agentChatHost: hostId => host("agent-chat-host", { instance: connection.instance, agentChatHost: hostId }),
    acknowledge: ids => host("ack", { ids }),
    list: (view = "active", agentId) => connection.request("/control/folio/list", { view, sort: "opened", ...(agentId ? { agentId } : {}) }),
    open: async (path, workspaceId, openThreads) => { await host("launch", { ...selection(path), target: await target(workspaceId), ...(openThreads ? { openThreads: true } : {}) }, true); },
    pin: (path, pinned) => {
      const chosen = selection(path);
      return connection.request("/control/folio/pin", { ...("documentId" in chosen ? { documentIds: [chosen.documentId] } : { paths: [chosen.path] }), pinned }, person);
    },
    theme: (clientId, theme) => host("theme", { clientId, theme }),
    folio: async workspaceId => connection.request("/control/recents/launch", { target: await target(workspaceId) }, person) as Promise<FolioView>,
  };
}
