import { useAgentOpener } from "./use-agent-opener";
import { useThemeReport } from "./use-theme-report";
import { themedLaunch, intentBrowserUrl } from "./theme-sync";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useTetherSettings } from "./use-tether-settings";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ackRpc, folioViewRpc, serviceRpc, type TetherSettings } from "../shared/contracts";
import { ServiceState } from "./service-state";
import { FolioList } from "./folio-list";
import { lendOpener, useTetherState } from "./state";
import { isDesktop } from "./web";
import { folioViewKey, mountFolioWebview, refusedLaunchText, type FolioViewState } from "./web-folio";

function EmbeddedFolio({ settings, cacheKey, generation, ...props }: PluginWorkspacePanelProps & { settings: TetherSettings; cacheKey: string; generation: string }) {
  const launch = useRpc(folioViewRpc);
  const serviceRequest = useRpc(serviceRpc);
  const service = useMemo(() => async (action: "status" | "start" | "restart") => (await serviceRequest({ action, generation })).cause, [serviceRequest, generation]);
  const [attempt, setAttempt] = useState(0);
  const themeReady = useThemeReport(props);
  const container = useRef<View>(null);
  const [state, setState] = useState<FolioViewState>("loading");
  const { workspaceId, theme } = props;
  const { tetherPath, profile } = settings;
  useEffect(() => {
    let disposed = false, cleanup = () => {};
    setState("loading");
    const timer = setTimeout(() => { disposed = true; setState("failed"); }, 15000);
    void themeReady.current.then(() => {
      clearTimeout(timer);
      if (disposed) return;
      cleanup = mountFolioWebview(container.current, {
        cacheKey,
        workspaceId,
        serverId: props.host.id,
        launch: async () => {
          await themeReady.current;
          const result = await launch({ workspaceId, tetherPath, profile, generation });
          const url = new URL(themedLaunch(result.url));
          url.searchParams.set("embedded", "1");
          return { ...result, url: url.href };
        },
        onState: setState,
        service,
        onOpenBrowser: url => { void props.navigation?.openBrowser?.({ url, workspaceId }); },
      });
    }, () => { clearTimeout(timer); if (!disposed) setState("failed"); });
    return () => { disposed = true; clearTimeout(timer); cleanup(); };
  }, [cacheKey, workspaceId, props.host.id, tetherPath, profile, launch, attempt, generation, service]);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {state === "loading" ? <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>Loading Folio…</Text> : null}
      <View ref={container} style={{ flex: 1, display: state === "ready" || state === "loading" ? "flex" : "none" }} />
      {state === "quit" || state === "unresponsive" || state === "waiting" ? <ServiceState state={state} theme={theme} service={service} onDone={() => setAttempt(value => value + 1)} /> : null}
      {state === "refused" ? <>
        <Text style={{ color: theme.colors.foregroundMuted, padding: 10 }}>{refusedLaunchText}, so the full Folio can't open here.</Text>
        <FolioList {...props} />
      </> : null}
      {state === "failed" ? <>
        <View style={{ padding: 10, gap: 6 }}>
          <Text style={{ color: theme.colors.foregroundMuted }}>Full Folio is unavailable. Showing the document list.</Text>
          <Pressable accessibilityRole="button" onPress={() => setAttempt(value => value + 1)}>
            <Text style={{ color: theme.colors.accent }}>Retry full Folio</Text>
          </Pressable>
        </View>
        <FolioList {...props} />
      </> : null}
    </View>
  );
}

/** The executor remains mounted through web loading, recovery, and native fallback. */
export function FolioPanel(props: PluginWorkspacePanelProps) {
  useAgentOpener(props);
  const connection = useTetherState(state => state.connection);
  const ack = useRpc(ackRpc);
  const settings = useTetherSettings();
  const openBrowser = props.navigation?.openBrowser;
  useEffect(() => {
    if (!openBrowser) return;
    return lendOpener(
      intent => openBrowser({ url: intentBrowserUrl(intent), workspaceId: intent.workspaceId }),
      intent => { void ack({ ids: [intent.id], generation: intent.generation }).catch(() => {}); },
    );
  }, [openBrowser, ack]);

  if (!connection) return <FolioList {...props} />;
  if (!isDesktop() || !openBrowser || (settings.status !== "ready" && settings.status !== "loading")) return <FolioList {...props} />;
  if (settings.status === "loading") return <Text style={{ color: props.theme.colors.foregroundMuted, padding: 12 }}>Loading Folio…</Text>;
  if (connection.tetherPath !== settings.values.tetherPath || connection.profile !== settings.values.profile) return <Text style={{ color: props.theme.colors.foregroundMuted, padding: 12 }}>Connecting to Tether…</Text>;
  const key = folioViewKey(props.host.id, settings.values.tetherPath, settings.values.profile, props.workspaceId);
  return <EmbeddedFolio key={`${key}:${connection.generation}`} cacheKey={`${key}:${connection.generation}`} generation={connection.generation} settings={settings.values} {...props} />;
}
