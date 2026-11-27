import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useRpc, type PluginClientContext, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { getState, useTetherState } from "./state";
import { agentDocumentsRpc, agentMenuRpc, openRpc, type FolioEntry } from "../shared/contracts";
import { parseTurnMessage, type TurnMessage } from "../shared/turn-message";
import { mountSubmittedStyles, renderSubmittedParts } from "../chat/submitted-ui";
import { parseSubmitted } from "../chat/submitted";
import { mountComponentStyles, showComponentNotice } from "../../../src/web/component-styles";
import { agentColor } from "../../../src/web/agent-colors";
import { bindAgentMenu } from "../../../src/web/agent-menu";
import { goBadge } from "./go-docs";
import { openGoAgentMenu } from "./go-agent-menu";
import { isDesktop } from "./web";

function SubmittedAnnotations({ text }: { text: string }) {
  const ref = useRef<View>(null);
  useEffect(() => {
    const root = ref.current as unknown as HTMLElement | null;
    if (!root) return;
    const release = mountSubmittedStyles(), parts = parseSubmitted(text);
    if (parts) root.replaceChildren(renderSubmittedParts(parts));
    else root.textContent = text;
    return () => { root.replaceChildren(); release(); };
  }, [text]);
  return <View ref={ref} />;
}

function TurnChip({ agentId, item, theme }: PluginTimelineItemProps<TurnMessage>) {
  const paseo = usePaseo(), open = useRpc(openRpc), documents = useRpc(agentDocumentsRpc), action = useRpc(agentMenuRpc);
  const [error, setError] = useState("");
  const generation = useTetherState(state => state.connection?.generation);
  const revision = useTetherState(state => state.folioRevision);
  const [assignment, setAssignment] = useState<{ generation: string; agentId: string; document: string; row?: FolioEntry }>();
  const [refresh, setRefresh] = useState(0);
  const ref = useRef<View>(null), turnRef = useRef<View>(null), data = item.data, desktop = isDesktop();
  useEffect(() => {
    const root = turnRef.current as unknown as HTMLElement | null;
    if (!desktop || !root) return;
    root.classList.add('tether-chat-user-turn');
    return () => root.classList.remove('tether-chat-user-turn');
  }, [desktop]);
  const documentKey = data.documentId ?? data.path;
  const row = assignment?.generation === generation && assignment?.agentId === agentId && assignment?.document === documentKey ? assignment.row : undefined;
  useEffect(() => {
    if (!desktop || !generation) { setAssignment(undefined); return; }
    let current = true;
    void documents({ generation, agentId }).then(({ rows }) => {
      if (current) setAssignment({ generation, agentId, document: documentKey, row: rows.find(row => data.documentId ? row.documentId === data.documentId : row.path === data.path) });
    }).catch(() => { if (current) setAssignment(undefined); });
    return () => { current = false; };
  }, [desktop, generation, revision, refresh, agentId, data.documentId, data.path]);
  const reveal = async () => {
    try {
      const connection = getState().connection;
      if (!connection) throw new Error("Tether is reconnecting.");
      const snapshot = await paseo.agents.ref(agentId).refresh();
      const workspaceId = snapshot?.agent.workspaceId;
      if (!workspaceId) throw new Error("This agent has no active workspace.");
      await open({ generation: connection.generation, workspaceId, path: data.path, ...(data.documentId ? { documentId: data.documentId } : {}) });
      setError("");
    } catch { setError("Could not open the document. Check the Tether connection."); }
  };
  useEffect(() => {
    const root = ref.current as unknown as HTMLElement | null;
    if (!desktop || !root) return;
    const release = mountComponentStyles(document);
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'tether-pill tether-pill--turn';
    button.setAttribute('aria-label', `Open Tether document: ${data.path}`);
    const role = row?.agents?.find(role => role.receiverId === `paseo:${agentId}`);
    const label = document.createElement('span'); label.className = 'tether-turn-label';
    const documentName = (row?.name ?? data.path.split('/').pop() ?? data.path).replace(/\.(md|markdown)$/i, '');
    const agentName = document.createElement('strong'); agentName.textContent = role?.name ?? 'Agent';
    const documentLabel = document.createElement('strong'); documentLabel.textContent = documentName;
    label.append(agentName, ' → ', documentLabel);
    if (role) {
      button.style.setProperty('--tether-turn-color', role.colorSlot ? agentColor(role.colorSlot) : 'var(--tether-muted)');
      button.append(goBadge(role));
    }
    button.append(label);
    // A Go with a request becomes a card: each note it carried, in full below the label, unlabeled.
    if (data.requests?.length) {
      button.classList.add('tether-turn-card');
      for (const text of data.requests) {
        const request = document.createElement('span'); request.className = 'tether-turn-request'; request.textContent = text;
        button.append(request);
      }
    }
    button.onclick = () => { void reveal(); };
    const off = role && row ? bindAgentMenu(button, (x, y) => {
      const expectedGeneration = generation;
      void paseo.agents.ref(agentId).refresh().then(snapshot => {
        const workspaceId = snapshot?.agent.workspaceId;
        if (!expectedGeneration || getState().connection?.generation !== expectedGeneration || !workspaceId) throw new Error('Tether connection changed. Reopen the agent menu.');
        openGoAgentMenu({ role, row, rows: [row], x, y, ownChat: true,
          action: input => {
            if (getState().connection?.generation !== expectedGeneration) return Promise.reject(new Error('Tether connection changed. Reopen the agent menu.'));
            return action({ ...input, generation: expectedGeneration, workspaceId });
          },
          changed: () => setRefresh(value => value + 1),
          notice: message => showComponentNotice(document, message),
        });
      }).catch(error => showComponentNotice(document, (error as Error).message));
    }) : () => {};
    root.replaceChildren(button);
    return () => { off(); root.replaceChildren(); release(); };
  }, [desktop, row, data.path, data.documentId, data.requests?.join('\u0000'), agentId, generation]);
  return <View ref={turnRef} style={{ gap: 6 }}>
    {!!data.annotations && (desktop ? <SubmittedAnnotations text={data.annotations} /> : <Text selectable style={{ color: theme.colors.foreground }}>{data.annotations}</Text>)}
    {desktop ? <View ref={ref} /> : <Pressable accessibilityRole="button" accessibilityLabel={`Open Tether document: ${data.path}`} onPress={() => { void reveal(); }}
      style={{ alignSelf: "flex-start", borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground }}>Tether · {data.path.split("/").pop()?.replace(/\.md$/i, "")}</Text>
      {data.requests?.map((text, index) => <Text key={index} style={{ color: theme.colors.foreground, marginTop: 4 }}>{text}</Text>)}
    </Pressable>}
    {!!error && <Text style={{ color: theme.colors.foreground }}>{error}</Text>}
  </View>;
}
export function registerTurnChip(client: PluginClientContext): () => void {
  const renderer = client.addTimelineRenderer({ kind: "turn", version: 1,
    schema: z.object({ path: z.string(), documentId: z.string().optional(), signalId: z.string().optional(), requests: z.array(z.string()).optional(), annotations: z.string() }), Component: TurnChip });
  const transformer = client.addTimelineTransformer({ id: "turn", query: { itemType: "user_message" }, transform: ({ item }) => {
    const data = parseTurnMessage(item.text);
    return data ? { items: [{ type: "plugin", kind: "turn", version: 1, data }] } : undefined;
  } });
  return () => { transformer(); renderer(); };
}
