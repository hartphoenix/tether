import { homedir } from "node:os";
import { resolve } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { TetherConnection } from "../server/connection";
import { chatRpc, reconcileRpc } from "./contracts";
import type { ChatRequest, ChatState } from "./model";
import { hasCompletedReceipt } from "./receipts";

export function registerChat(server: PluginServerContext, run: (request: ChatRequest) => Promise<ChatState>) {
  server.handle(chatRpc, input => run(input));
  server.handle(reconcileRpc, async ({ generation, host, agent }) => {
    let state = await run({ generation, host, agent, operation: { kind: "read" } });
    const pending = state.submission;
    const raw = process.env.PASEO_HOME ?? "~/.paseo";
    const home = resolve(raw.startsWith("~/") ? `${homedir()}/${raw.slice(2)}` : raw);
    const accepted = !!pending && await hasCompletedReceipt(home, host, agent, pending);
    if (accepted) state = await run({ generation, host, agent, operation: { kind: "accepted", id: pending!.id, messageId: pending!.messageId! } });
    let batchAccepted = false;
    for (const batch of state.batches ?? []) if (await hasCompletedReceipt(home, host, agent, batch)) {
      state = await run({ generation, host, agent, operation: { kind: "finishBatch", id: batch.id } });
      batchAccepted = true;
    }
    return { accepted: accepted || batchAccepted, state };
  });
}
/** A composer's chat over the plugin's connection. A wait holds until the stream says the chat changed, then reads it. */
export async function runChat(tether: TetherConnection, input: ChatRequest): Promise<ChatState> {
  if (input.operation.kind === "wait") {
    // Nothing changed: the renderer learns so without Tether being asked.
    if (!await tether.waitForChat(input.host, input.agent, input.operation.after)) return { revision: input.operation.after, drafts: [], submission: null };
    return tether.request("/control/chat", { ...input, operation: { kind: "read" } }, { timeoutMs: 30_000 });
  }
  // A save or send is a person's: it restarts a connection that gave up retrying (it never starts a quit Tether, as before).
  return tether.request("/control/chat", input, { timeoutMs: 30_000, ...(input.operation.kind === "read" ? {} : { reconnect: true }) });
}
