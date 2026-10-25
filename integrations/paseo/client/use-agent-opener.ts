import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import { ackRpc, agentChatRpc } from "../shared/contracts";
import { getState, lendAgentOpener, sourceKey } from "./state";
import { openAgentChat, type AgentNavigation } from "./agent-chat";

export function useAgentOpener(props: PluginWorkspacePanelProps): void {
  const resolve = useRpc(agentChatRpc), ack = useRpc(ackRpc);
  const openAgent = (props.navigation as AgentNavigation | undefined)?.openAgent;
  const serverId = props.host.id;
  useEffect(() => {
    if (!openAgent) return;
    let mounted = true;
    const release = lendAgentOpener(intent => openAgentChat(intent, resolve, openAgent, serverId,
      () => mounted && intent.generation === getState().connection?.generation && intent.source === sourceKey()),
      intent => { void ack({ ids: [intent.id], generation: intent.generation }).catch(() => {}); });
    return () => { mounted = false; release(); };
  }, [openAgent, serverId, resolve, ack]);
}
