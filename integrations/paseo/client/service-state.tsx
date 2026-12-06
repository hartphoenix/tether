import { useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { QUIT_MESSAGE, RESTART_ACTION, START_ACTION, UNRESPONSIVE_MESSAGE } from "../../../src/shared/errors";
import type { ServiceAction } from "./web-folio";

type Theme = { colors: { foregroundMuted: string; accent: string } };
/** A ring with its one status line, on hover where the host shows titles, and for assistive technology. */
export function Ring({ label, theme }: { label: string; theme: Theme }) {
  return <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
    <ActivityIndicator color={theme.colors.foregroundMuted} accessibilityLabel={label} {...({ title: label } as object)} />
  </View>;
}

/**
 * Why a view can't reach Tether (requirement change 36): quit, with Start Tether; not answering, with Restart Tether;
 * or can't tell, with only the ring until the pane is shown again. After Start or Restart the view loads again.
 */
export function ServiceState({ state, theme, service, onDone }: { state: "quit" | "unresponsive" | "waiting"; theme: Theme; service: (action: ServiceAction) => Promise<unknown>; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  if (busy) return <Ring theme={theme} label={state === "quit" ? "Starting Tether…" : "Restarting Tether…"} />;
  if (state === "waiting") return <Ring theme={theme} label="Waiting for Tether…" />;
  const quit = state === "quit";
  const act = () => {
    setBusy(true);
    void service(quit ? "start" : "restart").catch(() => {}).finally(() => { setBusy(false); onDone(); });
  };
  return <View style={{ padding: 12, gap: 8 }}>
    <Text style={{ color: theme.colors.foregroundMuted }}>{quit ? QUIT_MESSAGE : UNRESPONSIVE_MESSAGE}</Text>
    <Pressable accessibilityRole="button" onPress={act}><Text style={{ color: theme.colors.accent }}>{quit ? START_ACTION : RESTART_ACTION}</Text></Pressable>
  </View>;
}
