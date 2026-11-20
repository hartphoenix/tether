import { homedir } from "node:os";
import { join } from "node:path";
import type { TetherConfig } from "../../server/config";
import type { HostSignal, HostTurns } from "../../server/host-turns";
import { prepareCmuxBridgeRestart, sendThroughCmuxBridge, cmuxBridgeHealthy, cmuxInputBlocker } from "../cmux-bridge";
import { codexCapabilityKey, codexOnDaemon, queueCodexTurn } from "./codex-runtime";
import { LocalTurnDelivery, LOCAL_HOSTS, cmuxSession, deliveryOf, isSessionIdentity, type LocalTurnOptions } from "./local";
import { PaseoRoute } from "./paseo";

/** Eligibility errors precede route selection; they are not delivery instructions. */
export const sessionRequirements = {
  registration: "Automatic Go delivery requires an agent session: Paseo, Claude Code or Codex.",
  assignment: "Go assignment requires your own agent session: Paseo, Claude Code or Codex.",
  creation: "Automatic Go delivery requires an agent session: Paseo, Claude Code or Codex. Use the document's assignment prompt to add one.",
};

export type TurnRouteOptions = {
  cmuxHookDir?: string;
  localTurns?: Partial<Omit<LocalTurnOptions, "hookDir">>;
};
export function registerTurnRoutes(turns: HostTurns, config: TetherConfig, options: TurnRouteOptions, capture?: (signal: HostSignal) => string) {
  const hookDir = options.cmuxHookDir ?? join(homedir(), ".cmuxterm");
  const codexReady = options.localTurns?.codexReady ?? ((pid: number) => codexOnDaemon(pid));
  const local = new LocalTurnDelivery(turns, {
    hookDir, send: ticket => sendThroughCmuxBridge(config, ticket), sendReady: () => cmuxBridgeHealthy(config),
    inputBlocker: target => cmuxInputBlocker(config, target), codexQueue: (threadId, text) => queueCodexTurn(threadId, text),
    codexReady, capabilityKey: codexCapabilityKey, ...options.localTurns,
  });
  const paseo = new PaseoRoute(turns, capture);
  return {
    local,
    /** A press, carrying the agent's review where its route can. */
    async request(documentId: string, agentId: string, operationId: string, review?: string, name?: string): Promise<HostSignal> {
      const signal = turns.prepare(documentId, agentId, operationId, review, name);
      if (paseo.supports(signal.recipientId ?? signal.agentId, signal.hostId)) return (await paseo.deliver(signal)).signal;
      return turns.enqueue(signal);
    },
    prepareRestart: (instanceId: string) => prepareCmuxBridgeRestart(config, instanceId),
    signedPullSession: (id: unknown): id is string => isSessionIdentity(id) && id.startsWith("codex:"),
    async report(hostId: string, recipientId: string, reference: string, name: string) {
      const mode = deliveryOf(hostId);
      if (mode === "paseo") return { mode, instruction: paseo.instruction() };
      const surface = mode === "cmux" ? await cmuxSession(hookDir, recipientId) : undefined;
      if (surface) {
        const queue = recipientId.startsWith("codex:") && surface.pid !== undefined && await codexReady(surface.pid);
        const route = local.route(recipientId, hostId, queue);
        return { mode: "cmux" as const, instruction: route.instruction() };
      }
      // An agent not yet named names itself with this command's --actor.
      const wait = ["turn", "wait", reference, "--actor", name || "YOUR_NAME"];
      const pull = local.route(recipientId, LOCAL_HOSTS.terminal);
      return { mode: "pull" as const, wait,
        ...(mode === "cmux" ? { reason: "cmux has no surface recorded for this session; run `cmux hooks setup` for push delivery." } : {}),
        instruction: pull.instruction(wait) };
    },
  };
}
