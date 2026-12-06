import type { FolioView } from "../shared/contracts";
import type { TetherRunner } from "./tether-cli";
import type { WaitBatch } from "./hub";
import { readPaseoHostId } from "./turn-sdk";

export type LibraryTransport = {
  pull(cursor: number, folio: number, timeout: number, agentChatHost?: string): Promise<WaitBatch>;
  agentChat(documentId: string, roleId: string, hostId: string): Promise<{ agentId: string; hostId: string }>;
  acknowledge(ids: string[]): Promise<unknown>;
  /** The Folio, or with `agentId` only the documents that agent has a role on. */
  list(view?: "active" | "all", agentId?: string): Promise<{ files: Array<Record<string, unknown>> }>;
  open(path: string, workspaceId: string, openThreads?: boolean): Promise<void>;
  pin(path: string, pinned: boolean): Promise<unknown>;
  theme(clientId: string, theme: string | null): Promise<unknown>;
  folio(workspaceId: string): Promise<FolioView>;
};

export function localTransport(run: TetherRunner, hostId: () => Promise<string> = readPaseoHostId): LibraryTransport {
  const routing = async (workspaceId: string) => {
    // Never mint a permanently unbound session while the turn adapter reconnects.
    const id = await hostId();
    if (!id) throw new Error("Paseo host identity is unavailable.");
    return { TETHER_PASEO_WORKSPACE_ID: workspaceId, TETHER_PASEO_ORIGIN: "user", TETHER_PASEO_HOST_ID: id };
  };
  return {
    pull: (cursor, folio, timeout, agentChatHost) => run(["paseo", "wait", "--after", String(cursor), "--folio", String(folio), "--timeout", String(timeout), ...(agentChatHost ? ["--agent-chat-host", agentChatHost] : [])]) as Promise<WaitBatch>,
    agentChat: (documentId, roleId, hostId) => run(["paseo", "agent-chat", documentId, roleId, "--host-id", hostId]) as Promise<{ agentId: string; hostId: string }>,
    acknowledge: ids => run(["paseo", "ack", ...ids]),
    list: (view = "active", agentId) => run(["folio", "list", "--view", view, "--sort", "opened", ...(agentId ? ["--agent-id", agentId] : [])], { TETHER_AUTOMATIC: "1" }) as ReturnType<LibraryTransport["list"]>,
    open: async (path, workspaceId, openThreads) => { await run(["open", path, "--host", "paseo", ...(openThreads ? ["--open-threads"] : [])], await routing(workspaceId)); },
    pin: (path, pinned) => run(["folio", "pin", path, ...(pinned ? [] : ["--off"])]),
    theme: (id, theme) => run(["paseo", "theme", id, theme ?? "unknown"]),
    folio: async workspaceId => run(["folio", "--url", "--host", "paseo"], await routing(workspaceId)) as Promise<FolioView>,
  };
}
