import { homedir } from "node:os";
import { join } from "node:path";
import type { TetherConfig } from "../../server/config";
import type { HostSignal, HostTurns } from "../../server/host-turns";
import { prepareCmuxBridgeRestart, sendThroughCmuxBridge, cmuxBridgeHealthy, cmuxInputBlocker, focusCmuxSurface } from "../cmux-bridge";
import { codexCapabilityKey, codexOnDaemon, queueCodexTurn } from "./codex-runtime";
import { LocalTurnDelivery, LOCAL_HOSTS, cmuxSession, deliveryOf, type LocalTurnOptions } from "./local";
import { PaseoRoute } from "./paseo";
import { waitInstruction } from "./pull";

/** Eligibility errors precede route selection; they are not delivery instructions. */
export const sessionRequirements = {
  assignment: "Run join from your own agent session: Paseo, Claude Code or Codex.",
};

export type TurnRouteOptions = {
  cmuxHookDir?: string;
  localTurns?: Partial<Omit<LocalTurnOptions, "hookDir">>;
};
export function registerTurnRoutes(turns: HostTurns, config: TetherConfig, options: TurnRouteOptions, capture?: (signal: HostSignal) => string) {
  const hookDir = options.cmuxHookDir ?? join(homedir(), ".cmuxterm");
  const codexReady = options.localTurns?.codexReady ?? ((pid: number) => codexOnDaemon(pid));
  const local = new LocalTurnDelivery(turns, {
    hookDir, bridgeRecord: config.cmuxBridgePath, send: ticket => sendThroughCmuxBridge(config, ticket), sendReady: () => cmuxBridgeHealthy(config),
    inputBlocker: target => cmuxInputBlocker(config, target), focus: target => focusCmuxSurface(config, target), codexQueue: (threadId, text) => queueCodexTurn(threadId, text),
    codexReady, capabilityKey: codexCapabilityKey, ...options.localTurns,
  });
  const paseo = new PaseoRoute(turns, capture);
  return {
    local,
    /** A press, carrying the agent's review where its route can. */
    async request(documentId: string, agentId: string, operationId: string, review?: string, seen?: HostSignal["seen"], name?: string, forwards?: string[], title?: string): Promise<HostSignal> {
      const signal = turns.prepare(documentId, agentId, operationId, review, seen, name, forwards, title);
      if (paseo.supports(signal.recipientId ?? signal.agentId, signal.hostId)) return (await paseo.deliver(signal)).signal;
      return turns.enqueue(signal);
    },
    prepareRestart: (instanceId: string) => prepareCmuxBridgeRestart(config, instanceId),
    /** Where a Claude Code or Codex session that didn't say receives Go: its cmux surface, else a terminal it pulls from. */
    async sessionHost(recipientId: string): Promise<string> {
      return await cmuxSession(hookDir, recipientId) ? LOCAL_HOSTS.cmux : LOCAL_HOSTS.terminal;
    },
    /** How Go reaches this session. Only a session that must pull is told something: the command that waits. */
    async report(hostId: string, recipientId: string, reference: string) {
      const mode = deliveryOf(hostId);
      if (mode === "paseo") return { mode };
      if (mode === "cmux" && await cmuxSession(hookDir, recipientId)) return { mode };
      return { mode: "pull" as const, instruction: waitInstruction(reference) };
    },
  };
}
