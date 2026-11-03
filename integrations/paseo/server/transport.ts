import type { FolioView, SharedReader } from "../shared/contracts";
import type { TetherRunner } from "./tether-cli";
import type { WaitBatch } from "./hub";
import { readPaseoHostId } from "./turn-sdk";

export type LibraryTransport = {
  pull(cursor: number, folio: number, timeout: number, agentChatHost?: string): Promise<WaitBatch>;
  agentChat?(documentId: string, roleId: string, hostId: string): Promise<{ agentId: string; hostId: string }>;
  acknowledge(ids: string[]): Promise<unknown>;
  list(view?: "active" | "all"): Promise<{ files: Array<Record<string, unknown>> }>;
  open(path: string, workspaceId: string, openThreads?: boolean): Promise<SharedReader | void>;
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
    list: (view = "active") => run(["folio", "list", "--view", view, "--sort", "opened"], { TETHER_AUTOMATIC: "1" }) as ReturnType<LibraryTransport["list"]>,
    open: async (path, workspaceId, openThreads) => { await run(["open", path, "--host", "paseo", ...(openThreads ? ["--open-threads"] : [])], await routing(workspaceId)); },
    pin: (path, pinned) => run(["folio", "pin", path, ...(pinned ? [] : ["--off"])]),
    theme: (id, theme) => run(["paseo", "theme", id, theme ?? "unknown"]),
    folio: async workspaceId => run(["folio", "--url", "--host", "paseo"], await routing(workspaceId)) as Promise<FolioView>,
  };
}

/** Credential parsing and HTTPS stay in Tether; the plugin receives no bearer. */
export function sharedTransport(run: TetherRunner, connection: string): LibraryTransport {
  let binding: Promise<{clientId:string;origin:string}> | undefined;
  const call = async <T>(operation: string, input: object = {}): Promise<T> => {
    binding ??= run(["remote", "call", "plugin.connection", "--input", "{}", "--connection", connection]) as Promise<{clientId:string;origin:string}>;
    let expected: {clientId:string;origin:string};
    try { expected = await binding; } catch (cause) { binding = undefined; throw cause; }
    if (new URL(expected.origin).protocol !== "https:" || !expected.clientId) throw new Error("Invalid shared connection.");
    return run(["remote", "call", operation, "--input", JSON.stringify(input), "--connection", connection, "--expected-origin", expected.origin, "--expected-client", expected.clientId]) as Promise<T>;
  };
  const documentId = (path: string) => {
    if (!/^id:[a-f0-9-]{36}$/i.test(path)) throw new Error("Select a shared document by its ID.");
    return path.slice(3);
  };
  return {
    pull: (cursor, folio, timeout) => call("plugin.poll", { cursor, folio, timeout }),
    acknowledge: ids => call("reader.acknowledge", { ids }),
    list: (view = "active") => call("folio.list", { view, sort: "opened" }),
    open: path => call("plugin.open", { documentId: documentId(path) }),
    pin: (path, pinned) => call("folio.pin", { documentIds: [documentId(path)], pinned }),
    theme: (clientId, theme) => call("plugin.theme", { clientId, theme }),
    folio: workspaceId => call("plugin.folio", { workspaceId }),
  };
}
