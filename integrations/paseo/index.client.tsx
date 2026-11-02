import { startGoDocuments } from "./client/go-docs-pill";
import { registerTurnChip } from "./client/turn-chip";
import { createComposerCollections } from "./chat/pill";
import { getState } from "./client/state";
import { startChatAnnotations } from "./chat/client";
import { clearThemeReports } from "./client/theme-sync";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FolioPanel } from "./client/folio-panel";
import { startHeaderButtons } from "./client/header-buttons";
import { FOLIO_PANEL, startPump } from "./client/pump";
import { readerPanelComponent } from "./client/reader-panel";
import { startReaderPanels } from "./client/reader-panels";
import { SettingsScreen } from "./client/settings-screen";
import { startSidebarSelection } from "./client/sidebar-selection";
import { tetherThemes } from "./client/themes";
import { startPaseoThemes } from "./client/paseo-theme";
import { disposeFolioViews } from "./client/web-folio";

export default function contribute(client: PluginClientContext) {
  const stopGoDocuments = startGoDocuments(client);
  const stopTurnChip = registerTurnChip(client);
  const removeThemes = tetherThemes.map(theme => client.addTheme(theme));
  const stopPaseoThemes = startPaseoThemes(client);
  const stopSidebarSelection = startSidebarSelection();
  client.addWorkspacePanel({ id: FOLIO_PANEL, title: "Folio", icon: "BookOpen", context: "workspace", locations: ["explorer"], Component: FolioPanel });
  client.addSettingsScreen({ id: "tether", title: "Settings", icon: "BookOpen", Component: SettingsScreen });
  // Before the pump, so restored reader tabs resolve and the first batch finds the panel opener.
  const stopReaders = startReaderPanels(client, readerPanelComponent);
  const stopPump = startPump(client);
  const stopButtons = startHeaderButtons(client);
  const stopChat = startChatAnnotations(client, () => getState().connection?.generation ?? null, createComposerCollections(client), () => {
    const connection = getState().connection;
    return connection ? JSON.stringify([connection.tetherPath, connection.profile, connection.libraryId, connection.sharedOrigin]) : null;
  });
  return () => {
    for (const removeTheme of removeThemes) removeTheme();
    stopPaseoThemes();
    stopSidebarSelection();
    disposeFolioViews();
    clearThemeReports();
    stopTurnChip();
    stopGoDocuments();
    stopChat();
    stopButtons();
    stopPump();
    stopReaders();
  };
}
