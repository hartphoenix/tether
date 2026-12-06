import { configureFolioDocumentMenu } from "./folio-menu";
import { createFolioFileButton, bindFolioRow, createFolioAgentControls, appendFolioThreads, createRelinkCandidate } from "./folio-row";
import type { RelinkCandidate } from "../recents/relink-candidates";
import { interfaceScaleFactor } from '../shared/interface-scale';
import { createTurnControls, type TurnAgent, type TurnPress } from "./turn-button";
import { createAgentMenu } from "./agent-menu";
import { pasteTextInput } from "./text-paste";
import { viewIsVisible } from "./view-activity";
import { formatMachinePath } from "../shared/machine-path";
import { installPageFind } from "./page-find";
import { createHeightDisclosure, installMenuMotion } from "./motion";
import { iconSvg } from "./icons";
import { mountUpdateNotice, type UpdateNotice } from "./update-notice";
import { createSetupNotice, type SetupNotice } from "./setup-notice";
import { readerEvents, type ReaderEvent } from "./reader-events";
import { createReconnectLoop } from "./reconnect";
import { createProgress, setProgressStatus } from "./progress";
import { copyAction, createOutage, noteCommand, noteQuit, serviceCommand, type CauseNotice } from "./service-cause";
import { renderRelaunchNotice } from "./relaunch-notice";
import { contrastRatio } from "../shared/themes";

import "./folio.css";
import "./components.css";
import { folioMarkup } from "./folio-markup";
import type { FolioPageOptions } from "./folio-options";
import type {
  FolioEntry,
  FolioRetention,
  SavedFilter,
} from "../recents/registry";

import type { FolioSnapshot } from "../recents/service";
import { DOCTOR_FIX, FOLIO_SLOW_FIX, FOLIO_SLOW_MESSAGE, FOLIO_UNAVAILABLE_FIX, describeError, errorCategory } from "../shared/errors";
import { answered, responseFailure } from "./api-error";
import type { folioTheme } from "./folio-page";
type Preferences = ReturnType<typeof folioTheme> & {
  uiScale?: number;
  committedUiScale?: number;
  defaultDocumentZoom?: number;
  noteTextSize?: number;
};
type Snapshot = FolioSnapshot & {
  listenerCollision?: string;
  /** The setup command the collision notice names, to copy. */
  listenerCollisionCommand?: string;
  instanceId?: string;
  preferences?: Preferences;
  hostUpdates?: boolean;
};
type ActionError = Error & { code?: string; status?: number };
const failure = (cause: unknown): ActionError =>
  cause instanceof Error ? cause : new Error(String(cause));

/** Each surface supplies its authenticated API and workspace state scope. */
export type FolioOptions = FolioPageOptions & {
  initialSnapshot?: Record<string, any>;
  /** The reader owns appearance and opens destinations in another tab. */
  drawer?: boolean;
  /** Document displayed by this reader; never shared through workspace view state. */
  currentDocumentId?: string;
  onClose?: () => void;
  openBrowser?: (url: string) => void;
  /** Standalone uses an empty prefix; embedded mounts default to unique IDs. */
  idPrefix?: string;
  /** Standalone uses the document element; a drawer can keep appearance on its container. */
  themeRoot?: HTMLElement;
  /**
   * The page learns its options, appearance and files from the service's snapshot answer, which it asks for
   * on mount. Until then the Folio is usable with what it has, and offers nothing it may not support.
   */
  optionsFromService?: boolean;
};

function folioCapabilities(options: FolioPageOptions) {
  return {
    settingsOnly: options.settingsOnly === true,
    embedded: options.embedded === true,
    pickFiles: options.pickFiles ?? options.pickerAvailable ?? true,
    locateFiles: options.locateFiles ?? true,
    revealFiles: options.revealFiles ?? true,
    importPackages: options.importPackages ?? true,
    exportPackages: options.exportPackages ?? true,
    serviceControls: options.serviceControls ?? true,
  };
}

/** Render a Folio into its own root. The caller owns shared theme state. */
export function mountFolio(
  root: HTMLElement,
  options: FolioOptions = {},
): () => void {
  root.classList.add("tether-folio");
  root.innerHTML = folioMarkup(options);
  if (options.onClose) {
    const close = document.createElement("button");
    close.className = "icon"; close.innerHTML = iconSvg("x");
    close.title = "Hide Folio"; close.setAttribute("aria-label", close.title);
    close.onclick = options.onClose;
    root.querySelector(".header-actions")!.append(close);
  }
  const idPrefix = options.idPrefix ?? `folio-${crypto.randomUUID()}-`;
  const idMap = new Map<string, string>();
  for (const node of root.querySelectorAll<HTMLElement>("[id]")) {
    const original = node.id, id = idPrefix + original;
    const existing = document.getElementById(id);
    if (existing && !root.contains(existing)) throw new Error(`Folio ID already mounted: ${id}`);
    idMap.set(original, id); node.dataset.folioId = original; node.id = id;
  }
  for (const node of root.querySelectorAll<HTMLElement>("[for],[list],[aria-labelledby],[aria-describedby],[aria-controls]")) {
    for (const attribute of ["for", "list", "aria-labelledby", "aria-describedby", "aria-controls"]) {
      const value = node.getAttribute(attribute);
      if (value) node.setAttribute(attribute, value.split(/\s+/).map(id => idMap.get(id) ?? id).join(" "));
    }
  }
  const themeRoot = options.themeRoot ?? root;
  if (options.uiScale !== undefined || !getComputedStyle(root).getPropertyValue("--wm-ui-scale")) {
    themeRoot.style.setProperty("--wm-ui-scale", String(interfaceScaleFactor(options.uiScale)));
  }
  const lifecycle = new AbortController();
  const disposers: Array<() => void> = [];
  const listen = <
    K extends keyof (WindowEventMap &
      DocumentEventMap & { "tether-host-state": Event }),
  >(
    target: Window | Document | HTMLElement,
    type: K,
    listener: (
      event: (WindowEventMap &
        DocumentEventMap & { "tether-host-state": Event })[K],
    ) => void,
  ) => {
    target.addEventListener(type, listener as EventListener);
    disposers.push(() =>
      target.removeEventListener(type, listener as EventListener),
    );
  };
  root.addEventListener("paste", pasteTextInput);
  disposers.push(installMenuMotion(document, root));
  const installFind = (pageFind?: boolean) => {
    if (pageFind) disposers.push(installPageFind({ roots: () => [root.querySelector('[data-folio-id="list"]')!] }));
  };
  if (!options.optionsFromService) installFind(options.pageFind);
  const api = options.apiBase ?? "./api";
  let caps = folioCapabilities(options.optionsFromService ? { pickerAvailable: false, locateFiles: false, revealFiles: false, ...options } : options);
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) =>
    root.querySelector<T>(selector.replace(/#([\w-]+)/g, '[data-folio-id="$1"]'))!;
  const list = $("#list"),
    status = $("#status"),
    freshness = $("#freshness"),
    filter = $<HTMLInputElement>("#filter"),
    sort = $<HTMLSelectElement>("#sort"),
    group = $<HTMLSelectElement>("#group"),
    rowMenu = $("#row-menu"),
    appMenu = $("#app-menu"),
    confirmDialog = $("#confirm-dialog"),
    confirmMessage = $("#confirm-message"),
    confirmAction = $<HTMLButtonElement>("#confirm-action"),
    settingsDialog = $("#settings-dialog"),
    packageInput = $<HTMLInputElement>("#package-input");
  let files: FolioEntry[] = [],
    retention: FolioRetention = { mode: "forever" },
    view = "active",
    selectedPath: string | null = null,
    selectionMode = false,
    busy = false,
    /** The Folio can act on its rows: files have loaded and access holds. Rows stay usable while a refresh or reconnect is under way or failed. */
    verified = false,
    /** Files have arrived at least once. */
    loaded = false,
    lastSequence = -1,
    lastInstance: string | null = null,
    pendingConfirm: (() => void | Promise<void>) | null = null,
    statusTimer: ReturnType<typeof setTimeout> | undefined;
  const selected = new Set<string>(),
    rows = new Map<string, HTMLDivElement>();
  const agentControls = new Map<string, ReturnType<typeof createTurnControls>>();
  const identity = (id: string) => {
    const agent = files.flatMap(file => file.agents ?? []).find(agent => agent.agentId === id);
    return agent ? { ...agent, id, kind: "agent" as const } : undefined;
  };
  let savedFilters: SavedFilter[] = [],
    filterBusy = false,
    filtersVisible = true;
  let activeFilters: string[] | undefined;
  let committedScale = options.uiScale ?? 1,
    previewQueue = Promise.resolve();
  /**
   * The scale this page previews to every reader, or null. The service keeps a preview while this page's
   * event socket stays open and drops it when the socket closes, so it is sent on change and again on reconnecting.
   */
  let previewing: number | null = null;
  const previewOwner = crypto.randomUUID();
  /**
   * Settings show a value only once the service has said it. Appearance comes first, on connecting; the archive
   * setting comes with the files. Until then that field waits beside the loading animation.
   */
  let preferencesKnown = !options.optionsFromService, retentionKnown = false, savingSettings = false;
  /** The Folio's event socket: connecting, open, retrying, or stopped after a refusal or retries that kept failing. */
  let socketState: "connecting" | "open" | "retrying" | "stopped" = "connecting";
  /** The socket opened and the service is listing the files for it. */
  let awaitingFolio = false;
  /** The snapshot request: on mount when the options come from the service, and after a change made here. */
  let listState: "idle" | "busy" | "failed" = "idle";
  /** Why the files or the socket stopped trying; shown until they succeed or the user retries. */
  let listFailure: ActionError | undefined, connectionFailure: ActionError | undefined;
  /** While Tether can't be reached: why, when the page or Paseo knows (shown as a notice), else the ring's status line. */
  let outageNotice: CauseNotice | undefined, outageRing: string | undefined;
  // A known cause stays on screen while retrying continues, without the ring beside it.
  const working = () => !outageNotice && (outageRing !== undefined || listState === "busy" || socketState === "connecting" || socketState === "retrying" || awaitingFolio);
  const listProgress = createProgress("Loading documents");
  listProgress.classList.add("folio-list-progress");
  const headerProgress = createProgress("Loading");
  headerProgress.hidden = true;
  if (!options.settingsOnly) $(".tabs").after(headerProgress);
  let noteTextSize = options.noteTextSize ?? 16;
  const noteSizeInput = $<HTMLInputElement>("#note-text-size");
  const showNoteSize = () =>
    ($("#note-text-size-value").textContent = noteSizeInput.value + "px");
  noteSizeInput.oninput = showNoteSize;
  let defaultDocumentZoom = options.defaultDocumentZoom ?? 100;
  const zoomInput = $<HTMLInputElement>("#default-document-zoom");
  const showDefaultZoom = () => {
    $("#default-document-zoom-value").textContent = zoomInput.value + "%";
  };
  zoomInput.oninput = showDefaultZoom;
  let settingsScale = committedScale;
  const scaleInput = $<HTMLInputElement>("#ui-scale");
  const setScale = (value: number) =>
    themeRoot.style.setProperty("--wm-ui-scale", String(interfaceScaleFactor(value)));
  const preview = (value: number | null) => {
    previewing = value;
    if (socketState !== "open") return previewQueue;
    previewQueue = previewQueue
      .catch(() => {})
      .then(() =>
        jsonPost("preferences-preview", {
          owner: previewOwner,
          uiScale: value,
        }),
      );
    return previewQueue;
  };
  const showScale = () => {
    const value = Math.round(settingsScale * 100);
    scaleInput.value = String(value);
    $("#ui-scale-value").textContent = value + "%";
    return settingsScale;
  };
  const showSettingsState = () => {
    for (const input of [scaleInput, zoomInput, noteSizeInput]) input.disabled = !preferencesKnown;
    $<HTMLSelectElement>("#retention-mode").disabled = $<HTMLInputElement>("#retention-days").disabled = !retentionKnown;
    // An archive setting the service hasn't said shows no value rather than a guess.
    if (!retentionKnown) { $<HTMLSelectElement>("#retention-mode").selectedIndex = -1; $<HTMLInputElement>("#retention-days").hidden = true; }
    $<HTMLButtonElement>("#settings-save").disabled = !preferencesKnown || savingSettings;
  };
  const cancelSettings = () => {
    if (!settingsDialog.classList.contains("open")) return;
    if (!caps.settingsOnly) settingsDialog.classList.remove("open");
    setScale(committedScale);
    void preview(null).catch((error) => showError(error.message));
    if (caps.settingsOnly) resetSettings();
    $("#settings-feedback").textContent = "Changes discarded.";
  };
  scaleInput.oninput = () => {
    settingsScale = Number(scaleInput.value) / 100;
    const value = showScale();
    setScale(value);
    void preview(value).catch((error) => showError(error.message));
  };
  let appliedTheme = "";
  const applyTheme = (value: Preferences) => {
    if (lifecycle.signal.aborted || options.drawer) return;
    const serialized = JSON.stringify(value);
    if (serialized === appliedTheme) return;
    appliedTheme = serialized;
    const {
      palette,
      border,
      colorScheme,
      uiScale,
      committedUiScale,
      defaultDocumentZoom: nextDefaultZoom,
      noteTextSize: nextNoteSize,
    } = value;
    if (typeof nextNoteSize === "number") noteTextSize = nextNoteSize;
    if (typeof nextDefaultZoom === "number")
      defaultDocumentZoom = nextDefaultZoom;
    if (typeof committedUiScale === "number") committedScale = committedUiScale;
    if (typeof uiScale === "number") setScale(uiScale);
    if (!preferencesKnown) {
      preferencesKnown = true;
      if (settingsDialog.classList.contains("open")) fillAppearance();
      showSettingsState();
    }
    const style = themeRoot.style;
    const colors = {
      bg: "background",
      panel: "surface",
      panel2: "surface-low",
      line: "outline",
      text: "on-background",
      muted: "on-surface-variant",
      accent: "primary",
      danger: "error",
      hover: "hover",
      selected: "selected",
    };
    for (const [name, key] of Object.entries(colors))
      style.setProperty("--" + name, palette[key as keyof typeof palette]);
    for (const [key, value] of Object.entries(palette))
      style.setProperty("--wm-color-" + key, value);
    // "initial" overrides the page's initial :root value, so var() falls back to the outline mix.
    style.setProperty("--wm-border", border ?? "initial");
    style.setProperty(
      "--wm-annotation-ink",
      contrastRatio(palette.annotation, "#18212b") >=
        contrastRatio(palette.annotation, "#ffffff")
        ? "#18212b"
        : "#ffffff",
    );
    themeRoot.dataset.wmScheme = colorScheme;
    style.colorScheme = colorScheme;
  };
  /** Unknown until the service's options arrive, when they come from the service; nothing is stored under a guessed key. */
  let viewStateKey: string | undefined = options.optionsFromService ? undefined : options.stateKey ?? "tether.folio.view.v1";
  /** The person changed the view before the key arrived: their changes win over the saved view, and are saved once it does. */
  let viewChangedEarly = false;
  const restoreView = (raw: string | null) => {
    try {
      const saved = JSON.parse(raw || "{}");
      if (!saved || typeof saved !== "object") return;
      if ([...sort.options].some(option => option.value === saved.sort)) sort.value = saved.sort;
      if ([...group.options].some(option => option.value === saved.group)) group.value = saved.group;
      if (typeof saved.filter === "string") filter.value = saved.filter;
      if (typeof saved.filtersVisible === "boolean") filtersVisible = saved.filtersVisible;
      if (["active", "archive"].includes(saved.view)) view = saved.view;
      if (typeof saved.selectionMode === "boolean") selectionMode = saved.selectionMode;
      if (Array.isArray(saved.selected)) { selected.clear(); for (const id of saved.selected) if (typeof id === "string") selected.add(id); }
      if (Array.isArray(saved.activeFilters)) activeFilters = saved.activeFilters.filter((text: unknown) => typeof text === "string");
      $("#attention").setAttribute("aria-pressed", String(saved.attention === true));
    } catch { /* Storage is optional. */ }
  };
  const restoreSavedView = (key: string) => {
    try {
      const own = localStorage.getItem(key);
      restoreView(own ?? localStorage.getItem("tether.folio.view.v1"));
      // A new workspace starts with no filters active.
      if (own === null) activeFilters = [];
    } catch {}
  };
  if (viewStateKey) restoreSavedView(viewStateKey);
  const updateFilterStyle = () => {
    if (lifecycle.signal.aborted) return;
    filter.classList.toggle("has-filter", filter.value.length > 0);
    $<HTMLButtonElement>("#filter-save").hidden = $<HTMLButtonElement>(
      "#filter-clear",
    ).hidden = !filter.value.length;
    $<HTMLButtonElement>("#filter-save").disabled =
      filterBusy || !verified || !filter.value.trim();
    $<HTMLButtonElement>("#filter-clear").disabled = !filter.value;
  };
  const persistView = () => {
    updateFilterStyle();
    if (!viewStateKey) { viewChangedEarly = true; return; }
    try {
      localStorage.setItem(
        viewStateKey,
        JSON.stringify({
          sort: sort.value,
          group: group.value,
          filter: filter.value,
          filtersVisible, view, selectionMode, selected: [...selected],
          activeFilters, attention: $("#attention").getAttribute("aria-pressed") === "true",
        }),
      );
      window.dispatchEvent(new CustomEvent("tether-folio-state", { detail: { key: viewStateKey, root } }));
    } catch {
      /* Filtering remains usable when browser storage is unavailable. */
    }
  };
  const updateFilterVisibility = () => {
    $(".toolbar").hidden =
      $("#filter-entry").hidden =
      $("#filter-bank").hidden =
        !filtersVisible;
    const toggle = $<HTMLButtonElement>("#filter-toggle");
    toggle.setAttribute("aria-expanded", String(filtersVisible));
    toggle.setAttribute("aria-pressed", String(filtersVisible));
    toggle.title = filtersVisible ? "Hide filters" : "Show filters";
    toggle.setAttribute("aria-label", toggle.title);
  };
  $<HTMLButtonElement>("#filter-toggle").onclick = () => {
    filtersVisible = !filtersVisible;
    updateFilterVisibility();
    persistView();
  };
  updateFilterVisibility();
  updateFilterStyle();
  const setStatus = (message: string) => {
    clearTimeout(statusTimer);
    status.textContent = message;
    statusTimer = message
      ? setTimeout(() => (status.textContent = ""), 10000)
      : undefined;
  };
  const compactPath = (path: string) =>
    path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
  const time = (value: number | null) => {
    if (value == null) return "Unknown";
    const date = new Date(value),
      today = new Date();
    return date.toDateString() === today.toDateString()
      ? String(date.getHours()).padStart(2, "0") +
          ":" +
          String(date.getMinutes()).padStart(2, "0")
      : date.getMonth() + 1 + "/" + date.getDate();
  };
  const timestamp = (file: FolioEntry) =>
    sort.value === "modified"
      ? file.modifiedAt
      : sort.value === "activity"
        ? file.activityAt
        : sort.value === "added"
          ? file.addedAt
          : sort.value === "created"
            ? file.fileCreatedAt
            : file.openedAt;
  const errorPopup = $<HTMLDialogElement>("#error-popup");
  let errorFocus: HTMLElement | null = null;
  const showError = (message: string) => {
    if (lifecycle.signal.aborted) return;
    clearTimeout(statusTimer);
    status.textContent = "";
    if (renderRelaunchNotice(status, message)) return;
    const text = $("#error-message");
    if (errorPopup.open) {
      if (text.textContent !== message) text.textContent += "\n\n" + message;
      return;
    }
    errorFocus = document.activeElement as HTMLElement | null;
    text.textContent = message;
    errorPopup.showModal();
    $<HTMLButtonElement>("#error-dismiss").focus({ preventScroll: true });
  };
  $<HTMLButtonElement>("#error-dismiss").onclick = () => errorPopup.close();
  errorPopup.addEventListener("cancel", (event) => {
    event.preventDefault();
    errorPopup.close();
  });
  errorPopup.addEventListener("close", () => {
    if (errorFocus?.isConnected) errorFocus.focus({ preventScroll: true });
  });
  let updates: UpdateNotice | undefined;
  let setupNotice: ReturnType<typeof createSetupNotice> | undefined;
  if (caps.serviceControls) {
    const setup = setupNotice = createSetupNotice(api);
    disposers.push(() => setup.dispose());
    const notice = updates = mountUpdateNotice(
      $("#update-notice"),
      api,
      showError,
      undefined,
      true,
      $<HTMLButtonElement>("#check-updates"),
      $<HTMLButtonElement>("#update-package"),
      serviceCommand,
    );
    disposers.push(() => notice.dispose());
  }
  $<HTMLButtonElement>("#check-updates").addEventListener("click", () =>
    closeMenus(),
  );
  const fileKey = (file: FolioEntry) => file.id;
  const post = async (endpoint: string, body: Record<string, unknown> = {}) => {
    if (endpoint !== "pick") {
      body = {
        ...body,
        ...(body.path ? { documentId: body.path, path: undefined } : {}),
        ...(body.paths ? { documentIds: body.paths, paths: undefined } : {}),
      };
    }
    // An action that gets no answer says so plainly; it is not retried, since it may have applied.
    const response = await answered(api + "/" + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: lifecycle.signal,
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => ({}))).error || {};
      throw Object.assign(new Error(failure.message || "Action failed"), {
        code: failure.code,
      });
    }
    return response;
  };
  const jsonPost = async (
    endpoint: string,
    body: Record<string, unknown> = {},
  ) => (await post(endpoint, body)).json();
  const closeMenus = () => {
    rowMenu.classList.remove("open");
    appMenu.classList.remove("open");
    $("#more").setAttribute("aria-expanded", "false");
    selectedPath = null;
  };
  const position = (element: HTMLElement, x: number, y: number) => {
    element.classList.add("open");
    const bounds = element.getBoundingClientRect();
    element.style.left =
      Math.max(5, Math.min(x, innerWidth - bounds.width - 5)) + "px";
    element.style.top =
      Math.max(5, Math.min(y, innerHeight - bounds.height - 5)) + "px";
    element.dataset.wmMenuOrigin =
      x -
      parseFloat(element.style.left) +
      "px " +
      (y - parseFloat(element.style.top)) +
      "px";
  };
  const matches = (file: FolioEntry) => {
    const queries = [
      filter.value,
      ...savedFilters.filter((item) => item.active).map((item) => item.text),
    ]
      .map((text) => text.trim().toLocaleLowerCase())
      .filter(Boolean);
    return (
      file.view === view &&
      queries.every((query) =>
        (file.name + "\n" + file.path).toLocaleLowerCase().includes(query),
      ) &&
      ($<HTMLButtonElement>("#attention").getAttribute("aria-pressed") !==
        "true" ||
        file.needsAttention)
    );
  };
  const groupKey = (file: FolioEntry) =>
    group.value === "repository"
      ? file.repository || "Outside a repository"
      : group.value === "directory"
        ? file.directory
        : "";
  const ordered = () =>
    files.filter(matches).sort((a, b) => {
      const grouped = groupKey(a).localeCompare(groupKey(b));
      if (grouped) return grouped;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (sort.value === "name")
        return a.name.localeCompare(b.name) || a.path.localeCompare(b.path);
      const left = timestamp(a),
        right = timestamp(b);
      return (
        (left == null
          ? right == null
            ? 0
            : 1
          : right == null
            ? -1
            : right - left) ||
        a.name.localeCompare(b.name) ||
        a.path.localeCompare(b.path)
      );
    });
  let visiblePaths: string[] = [];
  const batchMotion = createHeightDisclosure($("#batch-bar"));
  const selectAllMotion = createHeightDisclosure($("#select-all-row"));
  disposers.push(() => { batchMotion.dispose(); selectAllMotion.dispose(); });
  const renderControls = () => {
    if (lifecycle.signal.aborted) return;
    root.classList.toggle("selecting", selectionMode);
    root.querySelectorAll<HTMLElement>(".tab").forEach(tab => {
      tab.classList.toggle("active", tab.dataset.view === view);
      tab.setAttribute("aria-pressed", String(tab.dataset.view === view));
    });
    updateFilterStyle();
    const count = selected.size;
    $<HTMLButtonElement>("#add").hidden = !caps.pickFiles || selectionMode;
    $("#select .menu-label").textContent = selectionMode
      ? "Finish selecting"
      : "Select documents";
    const batchBar = $("#batch-bar");
    if (!selectionMode && batchBar.contains(document.activeElement)) $("#more").focus({ preventScroll: true });
    batchMotion.set(selectionMode);
    const selectAll = $<HTMLInputElement>("#select-all"),
      chosen = visiblePaths.filter((path) => selected.has(path)).length;
    selectAllMotion.set(selectionMode && visiblePaths.length > 0);
    selectAll.checked = chosen > 0 && chosen === visiblePaths.length;
    selectAll.indeterminate = chosen > 0 && chosen < visiblePaths.length;
    selectAll.disabled = busy || !verified;
    $<HTMLButtonElement>("#batch-pin").disabled = busy || !verified || !count;
    $<HTMLButtonElement>("#batch-unpin").disabled = busy || !verified || !count;
    $<HTMLButtonElement>("#batch-move").disabled = busy || !verified || !count;
    $<HTMLButtonElement>("#batch-export").disabled =
      busy || !verified || !count || !caps.exportPackages;
    $<HTMLButtonElement>("#batch-move").innerHTML =
      view === "active" ? iconSvg("archive") : iconSvg("archive-restore");
    $<HTMLButtonElement>("#batch-move").title =
      view === "active"
        ? "Archive selected documents"
        : "Restore selected documents";
    $<HTMLButtonElement>("#batch-move").setAttribute(
      "aria-label",
      $<HTMLButtonElement>("#batch-move").title,
    );
    $<HTMLButtonElement>("#select").disabled = busy || !verified;
    $<HTMLButtonElement>("#add").disabled = busy || !verified;
  };
  const render = () => {
    if (lifecycle.signal.aborted) return;
    // A restored selection waits for the files; only files that have arrived can show it to be stale.
    const known = new Set(files.map((file) => fileKey(file)));
    if (loaded) for (const path of selected) if (!known.has(path)) selected.delete(path);
    $("#active-count").textContent = loaded ? String(
      files.filter((file) => file.view === "active").length,
    ) : "";
    const visible = ordered(),
      next: Element[] = [];
    visiblePaths = visible.map((file) => fileKey(file));
    // Before the files arrive, the list shows only the loading animation, or nothing once loading has failed.
    if (!loaded) { if (working()) next.push(listProgress); }
    else if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = files.some((file) => file.view === view)
        ? "No matching documents."
        : view === "active"
          ? "No active documents."
          : "Archive is empty.";
      next.push(empty);
    }
    let priorGroup = null;
    for (const file of visible) {
      const key =
        group.value === "repository"
          ? file.repository || "Outside a repository"
          : group.value === "directory"
            ? file.directory
            : null;
      if (key !== null && key !== priorGroup) {
        const heading = document.createElement("h2");
        heading.className = "group";
        heading.textContent = compactPath(key);
        next.push(heading);
        priorGroup = key;
      }
      let row = rows.get(fileKey(file));
      if (!row) {
        row = document.createElement("div");
        row.className = "file-row";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.className = "file-check";
        row.append(input);
        rows.set(fileKey(file), row);
      }
      const checkbox = row.querySelector<HTMLInputElement>(".file-check")!;
      row.querySelector(".file")?.remove();
      row.querySelector(".folio-threads")?.remove();
      checkbox.checked = selected.has(fileKey(file));
      checkbox.setAttribute("aria-label", "Select " + file.name);
      checkbox.onchange = () => {
        checkbox.checked
          ? selected.add(fileKey(file))
          : selected.delete(fileKey(file));
        persistView(); renderControls();
      };
      const button = createFolioFileButton({
        name: file.name,
        path: file.missing || !file.fileIssue ? compactPath(file.path) : file.fileIssue.message,
        pinned: file.pinned, missing: !!file.fileIssue, lost: file.missing,
        count: file.attentionCount ?? (file.needsAttention ? 1 : 0), time: time(timestamp(file)),
      });
      row.dataset.documentId = file.id;
      row.classList.toggle("is-current", options.drawer === true && file.id === options.currentDocumentId);
      const openFile = async () => {
        if (selectionMode) {
          checkbox.click();
          return;
        }
        if (file.missing) {
          showRelink(file);
          return;
        }
        if (file.fileIssue) {
          showRecovery(
            fileKey(file),
            file.fileIssue?.message ||
              "The file could not be found at its saved location.",
          );
          return;
        }
        if (file.view === "archive") {
          requestConfirm(
            "This document has been archived. Restore it?",
            async () => {
              await runAction("restore", [fileKey(file)], false);
              await action("open", fileKey(file));
            },
          );
          return;
        }
        await action("open", fileKey(file));
      };
      const showMenu = (x: number, y: number) => {
        closeMenus();
        selectedPath = fileKey(file);
        configureFolioDocumentMenu(rowMenu, file, caps);
        position(rowMenu, x, y);
        rowMenu
          .querySelector<HTMLButtonElement>("button:not([hidden])")
          ?.focus();
      };
      bindFolioRow(row, button, { unread: file.unread, open: openFile, menu: showMenu });
      row.insertBefore(button, row.querySelector(".folio-agents"));
      if (file.agents?.length) {
        let controls = agentControls.get(file.id);
        if (!controls) {
          controls = createFolioAgentControls({
            identity,
            documentLabel: () => files.find(entry => entry.id === file.id)?.name ?? file.name,
            request: async agentId => {
              const result: TurnPress = await jsonPost("turn", { documentId: file.id, agentId, operationId: crypto.randomUUID() });
              return result;
            },
            agentMenu: (id, x, y) => agentMenu.open(id, x, y, file.id),
            held: {
              cancel: async (agentId, signalId) => { await jsonPost("turn-cancel", { agentId, signalId, documentId: file.id }); refreshList(); },
              chat: {
                available: async roleId => (await (await fetch(`${api}/agent-chat?${new URLSearchParams({ roleId, documentId: file.id })}`, { signal: lifecycle.signal })).json()).available === true,
                open: async roleId => { await jsonPost("agent-chat", { roleId, documentId: file.id }); },
              },
            },
            notice: setStatus,
          });
          agentControls.set(file.id, controls);
        }
        controls.update(file.agents.map(agent => ({ ...agent, state: agent.state as TurnAgent["state"] })));
        if (!controls.root.isConnected) row.append(controls.root);
      } else { agentControls.get(file.id)?.root.remove(); agentControls.delete(file.id); }
      appendFolioThreads(row, button, file.name, () => { if (selectionMode) checkbox.click(); else void action('open', fileKey(file), true); });
      next.push(row);
    }
    for (const child of [...list.children])
      if (!next.includes(child)) child.remove();
    next.forEach((child, index) => {
      if (list.children[index] !== child)
        list.insertBefore(child, list.children[index] ?? null);
    });
    for (const [path, row] of rows) if (!row.isConnected) { rows.delete(path); agentControls.delete(path); }
    list.inert = loaded && !verified;
    list.setAttribute("aria-busy", String(working()));
    renderControls();
  };
  const agentMenu = createAgentMenu({
    go: {
      send: async (id, documentId) => { await agentControls.get(documentId!)?.send(id); },
      queuedSignal: (id, documentId) => files.find(file => file.id === documentId)?.agents.find(agent => agent.agentId === id && agent.cancellable)?.signalId,
      status: (id, documentId) => files.find(file => file.id === documentId)?.agents.find(agent => agent.agentId === id) as TurnAgent | undefined,
      cancel: async (id, signalId, documentId) => { await jsonPost('turn-cancel', { agentId: id, signalId, documentId }); refreshList(); },
      doubleClickHint: true,
    },
    identity,
    remove: async (agentId, documentId) => { await jsonPost("agent-remove", { agentId, documentId }); refreshList(); },
    reach: {
      list: async documentId => {
        const response = await fetch(`${api}/agent-reach?${new URLSearchParams({ documentId: documentId! })}`, { signal: lifecycle.signal });
        const value = await response.json();
        if (!response.ok) throw new Error(value.error?.message ?? "Cannot list agents");
        return value;
      },
      send: async input => { await jsonPost("agent-reach", input); },
    },
    hasGo: (id, documentId) => !!files.find(file => file.id === documentId)?.agents.some(agent => agent.agentId === id),
    saveName: async (id, name, documentId) => {
      await jsonPost("identities/rename", { id, name, documentId });
      refreshList();
    },
    prompt: async ({ agentId, documentId, additional }) => {
      const query = new URLSearchParams({ documentId: documentId! });
      if (agentId) query.set("agentId", agentId);
      if (additional) query.set("add", "1");
      const response = await fetch(`${api}/turn-prompt?${query}`, { signal: lifecycle.signal });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error?.message ?? "Cannot copy agent prompt");
      return value.prompt;
    },
    chat: {
      available: async (roleId, documentId) => (await (await fetch(`${api}/agent-chat?${new URLSearchParams({ roleId, documentId: documentId! })}`, { signal: lifecycle.signal })).json()).available === true,
      open: async (roleId, documentId) => { await jsonPost("agent-chat", { roleId, documentId }); },
    },
    notice: setStatus,
  });
  const syncState = () => {
    try { if (viewStateKey) restoreView(localStorage.getItem(viewStateKey)); } catch {}
    savedFilters = savedFilters.map(item => ({ ...item, active: activeFilters?.some(text => text.toLocaleLowerCase() === item.text.toLocaleLowerCase()) ?? item.active }));
    updateFilterVisibility(); renderFilterBank(); render();
  };
  listen(window, "storage", event => { if (event.key === viewStateKey) syncState(); });
  const stateChanged = (event: Event) => { const detail = (event as CustomEvent).detail; if (detail.key === viewStateKey && detail.root !== root) syncState(); };
  window.addEventListener("tether-folio-state", stateChanged);
  disposers.push(() => window.removeEventListener("tether-folio-state", stateChanged));
  let lastSnapshotContent = "";
  /** The service a restart asked from; the first files from another one confirm the restart. */
  let restartingFrom: string | null | undefined;
  const applySnapshot = (snapshot: Snapshot) => {
    if (lifecycle.signal.aborted) return;
    if (
      !snapshot ||
      !Number.isSafeInteger(snapshot.sequence) ||
      !Array.isArray(snapshot.files)
    )
      return;
    if (
      typeof snapshot.instanceId === "string" &&
      lastInstance &&
      snapshot.instanceId !== lastInstance
    )
      lastSequence = -1;
    if (typeof snapshot.instanceId === "string") {
      if (restartingFrom !== undefined && snapshot.instanceId !== restartingFrom) {
        restartingFrom = undefined;
        setStatus("Service restarted.");
      }
      lastInstance = snapshot.instanceId;
    }
    const collision = $("#listener-collision");
    collision.textContent = snapshot.listenerCollision ?? "";
    if (snapshot.listenerCollision && snapshot.listenerCollisionCommand) {
      const copy = copyAction(snapshot.listenerCollisionCommand), action = document.createElement("button");
      action.type = "button"; action.textContent = copy.label; action.onclick = copy.run;
      collision.append(" ", action);
    }
    collision.hidden = !snapshot.listenerCollision;
    if (snapshot.sequence < lastSequence) return;
    lastSequence = snapshot.sequence;
    listFailure = undefined;
    showProblem();
    if (snapshot.retention && !retentionKnown) {
      retentionKnown = true;
      retention = snapshot.retention;
      if (settingsDialog.classList.contains("open")) fillRetention();
      showSettingsState();
    }
    const content = JSON.stringify([
      snapshot.files,
      snapshot.filters,
      snapshot.retention, activeFilters,
    ]);
    if (verified && lastSnapshotContent === content) return;
    lastSnapshotContent = content;
    files = snapshot.files;
    if (Array.isArray(snapshot.filters)) {
      activeFilters ??= [];
      savedFilters = snapshot.filters.map(item => ({ ...item, active: activeFilters!.some(text => text.toLocaleLowerCase() === item.text.toLocaleLowerCase()) }));
      renderFilterBank();
    }
    retention = snapshot.retention || retention;
    verified = loaded = true;
    render();
  };
  let serviceOptionsApplied = !options.optionsFromService;
  /** The service's options for this page; the page's own win. */
  const applyServiceOptions = (value: FolioPageOptions) => {
    if (serviceOptionsApplied) return;
    serviceOptionsApplied = true;
    const merged = { ...value, ...options };
    caps = folioCapabilities(merged);
    installFind(merged.pageFind);
    viewStateKey = merged.stateKey ?? "tether.folio.view.v1";
    if (viewChangedEarly) persistView(); else restoreSavedView(viewStateKey);
    savedFilters = savedFilters.map(item => ({ ...item, active: activeFilters?.some(text => text.toLocaleLowerCase() === item.text.toLocaleLowerCase()) ?? item.active }));
    updateFilterVisibility(); renderFilterBank(); render();
  };
  /** A snapshot the service sent or answered: the files, and with an answer the appearance. */
  const accept = (snapshot: any) => {
    if (
      !snapshot ||
      !Number.isSafeInteger(snapshot.sequence) ||
      !Array.isArray(snapshot.files)
    )
      throw new Error("Invalid Folio snapshot");
    if (lifecycle.signal.aborted) return;
    if (snapshot.preferences) applyTheme(snapshot.preferences);
    applySnapshot(snapshot);
  };
  /**
   * The files as the service answers for them: on mount when this page's options come from the service, and
   * after the user changed them here (the socket tells of every other change). A request made while one is
   * under way runs once after it. A failure that may pass retries on the request terms, then shows.
   */
  const listLoop = createReconnectLoop({
    kind: () => "request",
    run: async signal => {
      if (!viewIsVisible()) return;
      listState = "busy";
      showWork();
      const response = await answered(api + "/snapshot", {
        signal: AbortSignal.any([signal, lifecycle.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw await responseFailure(response);
      const snapshot = await response.json();
      // Only the service's answer carries this page's options; the socket's files never do.
      if (snapshot && typeof snapshot === "object") applyServiceOptions(snapshot.options ?? {});
      accept(snapshot);
      listState = "idle";
      showWork();
    },
    onError: cause => {
      if (lifecycle.signal.aborted) return;
      listState = "failed";
      const error = failure(cause);
      // Unreachable is an outage; a list that timed out while the socket is open is a slow Tether.
      const slow = (error.cause as Error | undefined)?.name === "TimeoutError" && socketState === "open";
      if (errorCategory(error) === "connection" && !slow) outage.stopped();
      else listFailure = error;
      showProblem();
      showWork();
    },
  });
  disposers.push(() => listLoop.dispose());
  const refreshList = () => { if (!lifecycle.signal.aborted && viewIsVisible()) listLoop.refresh(); };
  const renderFilterBank = () => {
    if (lifecycle.signal.aborted) return;
    const bank = $("#filter-bank"),
      scroll = bank.scrollLeft;
    const focused = document.activeElement,
      focusText = focused?.closest<HTMLElement>(".filter-pill")?.dataset.text,
      focusDelete = focused?.classList.contains("filter-delete");
    bank.replaceChildren();
    for (const item of [...savedFilters].sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || a.text.localeCompare(b.text),
    )) {
      const pill = document.createElement("span");
      pill.className =
        "filter-pill tether-pill tether-pill--filter" +
        (item.active ? " active" : "");
      pill.dataset.text = item.text;
      const toggle = document.createElement("button");
      toggle.textContent = item.text;
      toggle.setAttribute("aria-pressed", String(item.active));
      toggle.title = item.active ? "Deactivate filter" : "Activate filter";
      toggle.disabled = filterBusy;
      toggle.onclick = () =>
        changeFilter("set-active", item.text, !item.active);
      const remove = document.createElement("button");
      remove.className = "filter-delete";
      remove.setAttribute("aria-label", "Delete filter " + item.text);
      remove.title = "Delete filter";
      remove.innerHTML = iconSvg("x");
      remove.disabled = filterBusy;
      remove.onclick = () => changeFilter("delete", item.text);
      pill.append(toggle, remove);
      bank.append(pill);
      if (item.text === focusText)
        (focusDelete ? remove : toggle).focus({ preventScroll: true });
    }
    bank.scrollLeft = scroll;
  };
  const changeFilter = async (
    action: string,
    text: string,
    active?: boolean,
  ) => {
    if (filterBusy) return;
    if (action === "set-active") {
      activeFilters = active ? [...new Set([...(activeFilters ?? []), text])] : (activeFilters ?? []).filter(value => value.toLocaleLowerCase() !== text.toLocaleLowerCase());
      savedFilters = savedFilters.map(item => ({ ...item, active: activeFilters!.some(text => text.toLocaleLowerCase() === item.text.toLocaleLowerCase()) }));
      persistView(); renderFilterBank(); render(); return;
    }
    filterBusy = true;
    updateFilterStyle();
    renderFilterBank();
    try {
      const snapshot = await jsonPost("filters", { action, text, active });
      activeFilters = action === "save" ? [...new Set([...(activeFilters ?? []), text])] : (activeFilters ?? []).filter(value => value.toLocaleLowerCase() !== text.toLocaleLowerCase());
      persistView();
      applySnapshot(snapshot);
      if (action === "save" && filter.value.trim() === text) {
        filter.value = "";
        persistView();
        render();
      }
      if (action === "save" || action === "delete") filter.focus();
    } catch (cause) {
      if (lifecycle.signal.aborted) return;
      const error = failure(cause);
      showError("Filter was not saved: " + error.message);
    } finally {
      if (lifecycle.signal.aborted) return;
      filterBusy = false;
      updateFilterStyle();
      renderFilterBank();
      if (action === "set-active") {
        for (const pill of $("#filter-bank").querySelectorAll<HTMLElement>(
          ".filter-pill",
        ))
          if (pill.dataset.text === text)
            pill
              .querySelector<HTMLElement>("button")!
              .focus({ preventScroll: true });
      }
    }
  };
  const saveFilter = () => {
    const text = filter.value.trim();
    if (text && verified) void changeFilter("save", text);
  };
  $<HTMLButtonElement>("#filter-save").onclick = saveFilter;
  $<HTMLButtonElement>("#filter-clear").onclick = () => {
    filter.value = "";
    persistView();
    render();
    filter.focus();
  };
  filter.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      saveFilter();
    }
  });
  const saveDownload = async (response: Response) => {
    const blob = await response.blob(),
      url = URL.createObjectURL(blob),
      anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "tether-review.tether";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  const requestConfirm = (
    message: string,
    run: () => void | Promise<void>,
    danger = false,
  ) => {
    pendingConfirm = run;
    confirmMessage.textContent = message;
    confirmAction.classList.toggle("danger", danger);
    confirmDialog.classList.add("open");
    confirmAction.focus();
  };
  const closeConfirm = () => {
    pendingConfirm = null;
    confirmDialog.classList.remove("open");
  };
  const relinkList = $<HTMLOListElement>("#relink-candidates");
  let relinkSearch = 0;
  const closeRecovery = () => {
    relinkSearch++;
    relinkList.hidden = true;
    $("#recovery-dialog").classList.remove("open");
  };
  /** A lost file's candidates, best first. Choosing one relinks; nothing relinks without that click. */
  const showRelink = (file: FolioEntry) => {
    showRecovery(fileKey(file), "The file could not be found at its saved location.");
    // showRecovery focused its first action; the best candidate takes focus unless the user moved it.
    const search = ++relinkSearch, initialFocus = document.activeElement;
    relinkList.replaceChildren();
    relinkList.setAttribute("aria-busy", "true");
    void jsonPost("action", { path: fileKey(file), action: "candidates" }).then(
      (result: { candidates: RelinkCandidate[] }) => {
        if (search !== relinkSearch) return;
        relinkList.replaceChildren(...result.candidates.map(candidate => createRelinkCandidate(candidate, compactPath(candidate.path.slice(0, candidate.path.lastIndexOf("/")) || "/"), () => {
          closeRecovery();
          void action("locate", fileKey(file), false, candidate.path);
        })));
        relinkList.hidden = !result.candidates.length;
        relinkList.removeAttribute("aria-busy");
        if (document.activeElement === initialFocus) relinkList.querySelector<HTMLElement>("button")?.focus();
      },
      (cause) => {
        if (search !== relinkSearch || lifecycle.signal.aborted) return;
        relinkList.removeAttribute("aria-busy");
        setStatus(failure(cause).message);
      },
    );
  };
  const showRecovery = (path: string, message: string) => {
    closeMenus();
    const file = files.find((file) => fileKey(file) === path),
      actions = $("#recovery-actions");
    $("#recovery-message").textContent = message;
    relinkList.hidden = true;
    actions.replaceChildren();
    const choice = (label: string, run: () => void) => {
      const button = document.createElement("button");
      button.className = "tether-button";
      button.textContent = label;
      button.onclick = () => {
        closeRecovery();
        run();
      };
      actions.append(button);
    };
    if (file) {
      if (file.hasConversation && caps.locateFiles)
        choice("Locate file", () => action("locate", path));
      if (file.view === "active")
        choice("Archive", () => action("archive", path));
      if (!file.hasConversation)
        choice("Remove from Folio", () => action("remove-entry", path));
    }
    choice("Close", () => {});
    $("#recovery-dialog").classList.add("open");
    actions.querySelector<HTMLElement>("button")!.focus();
  };
  const actionError = async (error: ActionError, path: string | null, openThreads = false) => {
    if (lifecycle.signal.aborted) return;
    if (error.code === "restore_required" && path) {
      requestConfirm(
        "This document has been archived. Restore it?",
        async () => {
          await runAction("restore", [path], false);
          await action("open", path, openThreads);
        },
      );
      return;
    }
    if (
      error.code === "conversation_present" ||
      error.code === "folio_entry_missing"
    ) {
      refreshList();
    }
    if (
      path &&
      (error.code?.startsWith("folio_") ||
        [
          "path_changed",
          "path_not_found",
          "file_access_denied",
          "conversation_present",
        ].includes(error.code ?? ""))
    )
      showRecovery(path, error.message);
    else showError(error.message);
  };
  // Embedded hosts receive an explicit open request; the Folio page never navigates away.
  const openBrowser = (url: string) =>
    options.openBrowser?.(new URL(url, location.href).href);
  const action = async (name: string, path: string, openThreads = false, target?: string) => {
    if (busy) {
      showError("Another action is still in progress.");
      return;
    }
    // Before the files load, or after access is lost, there is no row to act on.
    if (!verified) return;
    if (name === "copy-path") {
      try {
        // WebKit only honors the click's activation if the clipboard write starts synchronously,
        // so the write receives a promise. The socket keeps the loaded path current.
        const resolvePath = async () => {
          const file = files.find((file) => fileKey(file) === path);
          if (!file?.machine)
            throw new Error(
              "The file machine’s copy preference is unavailable. Reconnect before copying its path.",
            );
          return formatMachinePath(file.path, file.machine);
        };
        if (typeof ClipboardItem === "undefined")
          await navigator.clipboard.writeText(await resolvePath());
        else
          await navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": resolvePath().then(
                (text) => new Blob([text], { type: "text/plain" }),
              ),
            }),
          ]);
        setStatus("File path copied.");
      } catch (cause) {
        if (lifecycle.signal.aborted) return;
        const error = failure(cause);
        showError(
          error.message || "Could not copy the file path to the clipboard.",
        );
      }
      return;
    }
    if (name === "open") {
      busy = true;
      setStatus("Opening…");
      try {
        await jsonPost("open", { path, ...(openThreads ? { openThreads: true } : {}) });
        setStatus("Opened.");
      } catch (cause) {
        if (lifecycle.signal.aborted) return;
        const error = failure(cause);
        await actionError(error, path, openThreads);
      } finally {
        busy = false;
        renderControls();
      }
      return;
    }
    if (
      name === "archive" &&
      retention.mode === "immediate" &&
      files.find((file) => fileKey(file) === path)?.hasConversation === false
    )
      return runAction(name, [path], true);
    if (name === "archive" && retention.mode === "immediate")
      return requestConfirm(
        "Delete this Folio entry and its conversation?",
        () => runAction(name, [path], true),
        true,
      );
    if (name === "delete-conversation" || name === "trash")
      return requestConfirm(
        name === "trash"
          ? "Move this Markdown file to Trash?"
          : "Delete this conversation?",
        () => runAction(name, [path], true),
        true,
      );
    await runAction(name, [path], false, target);
  };
  const runAction = async (
    name: string,
    paths: string[],
    confirmed: boolean,
    target?: string,
  ) => {
    busy = true;
    closeConfirm();
    closeMenus();
    renderControls();
    try {
      if (name === "export") {
        await saveDownload(await post("batch", { paths, action: "export" }));
        setStatus("Exported.");
      } else if (name === "locate") {
        const result = await jsonPost("action", {
          path: paths[0],
          action: name,
          ...(target ? { target } : {}),
        });
        setStatus(result.cancelled ? "Locate cancelled." : "File located.");
      } else if (paths.length === 1)
        await jsonPost("action", { path: paths[0], action: name, confirmed });
      else {
        const result = await jsonPost("batch", {
          paths,
          action: name,
          confirmed,
        });
        if (result.failed?.length)
          showError(
            result.completed.length +
              " completed; " +
              result.failed
                .map(
                  (item: { path: string; message: string }) =>
                    item.path + ": " + item.message,
                )
                .join("; "),
          );
      }
      selected.clear();
      selectionMode = false;
      persistView();
      refreshList();
    } catch (cause) {
      if (lifecycle.signal.aborted) return;
      const error = failure(cause);
      await actionError(error, paths.length === 1 ? paths[0] : null);
    } finally {
      busy = false;
      renderControls();
    }
  };
  root.querySelectorAll<HTMLButtonElement>(".tab").forEach(
    (tab) =>
      (tab.onclick = () => {
        view = tab.dataset.view!;
        root.querySelectorAll<HTMLButtonElement>(".tab").forEach((item) => {
          item.classList.toggle("active", item === tab);
          item.setAttribute("aria-pressed", String(item === tab));
        });
        selected.clear();
        selectionMode = false;
        closeMenus();
        persistView(); render();
      }),
  );
  for (const control of [filter, sort, group])
    control.addEventListener(control === filter ? "input" : "change", () => {
      persistView();
      render();
    });
  for (const id of ["attention"])
    $("#" + id).onclick = (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      button.setAttribute(
        "aria-pressed",
        String(button.getAttribute("aria-pressed") !== "true"),
      );
      persistView(); render();
    };
  $<HTMLButtonElement>("#select").onclick = () => {
    closeMenus();
    selectionMode = !selectionMode;
    selected.clear();
    persistView(); render();
  };
  $<HTMLInputElement>("#select-all").onchange = (event) => {
    if ((event.target as HTMLInputElement).checked)
      for (const path of visiblePaths) selected.add(path);
    else selected.clear();
    persistView(); render();
  };
  $<HTMLButtonElement>("#batch-unpin").onclick = () =>
    runAction("unpin", [...selected], false);
  $<HTMLButtonElement>("#finish-selection").onclick = () => {
    selectionMode = false;
    selected.clear();
    persistView(); render();
  };
  $<HTMLButtonElement>("#batch-pin").onclick = () =>
    runAction("pin", [...selected], false);
  $<HTMLButtonElement>("#batch-move").onclick = () => {
    const name = view === "active" ? "archive" : "restore";
    if (
      name === "archive" &&
      retention.mode === "immediate" &&
      files.some(
        (file) => selected.has(fileKey(file)) && file.hasConversation !== false,
      )
    )
      requestConfirm(
        "Delete " +
          selected.size +
          " selected Folio entries and conversations?",
        () => runAction(name, [...selected], true),
        true,
      );
    else runAction(name, [...selected], retention.mode === "immediate");
  };
  $<HTMLButtonElement>("#batch-export").onclick = () =>
    runAction("export", [...selected], false);
  $<HTMLButtonElement>("#add").onclick = async () => {
    closeMenus();
    busy = true;
    renderControls();
    try {
      const result = await jsonPost("pick");
      if (!result.cancelled) {
        refreshList();
        setStatus(
          "Added " +
            result.added +
            " document" +
            (result.added === 1 ? "" : "s") +
            ".",
        );
      }
    } catch (cause) {
      if (lifecycle.signal.aborted) return;
      const error = failure(cause);
      showError(error.message);
    } finally {
      busy = false;
      renderControls();
    }
  };
  rowMenu.onclick = (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-action]",
    );
    if (button && selectedPath) {
      const name = button.dataset.action;
      const path = selectedPath;
      closeMenus();
      if (button.hasAttribute("data-pin")) button.dataset.action = "pin";
      action(name!, path);
    }
  };
  $(".organization>summary").onclick = () => closeMenus();
  $<HTMLButtonElement>("#more").onclick = (event) => {
    event.stopPropagation();
    const wasOpen = appMenu.classList.contains("open");
    closeMenus();
    $<HTMLDetailsElement>(".organization").open = false;
    if (!wasOpen) {
      if (options.drawer) { const rect = $("#more").getBoundingClientRect(); position(appMenu, rect.left, rect.bottom); }
      else appMenu.classList.add("open");
      $("#more").setAttribute("aria-expanded", "true");
      appMenu.querySelector<HTMLButtonElement>('button:not([hidden]):not(:disabled)')?.focus({ preventScroll: true });
    }
  };
  const fillAppearance = () => {
    settingsDialog.style.setProperty("--wm-ui-scale", String(interfaceScaleFactor(committedScale)));
    settingsScale = committedScale;
    showScale();
    zoomInput.value = String(defaultDocumentZoom);
    showDefaultZoom();
    noteSizeInput.value = String(noteTextSize);
    showNoteSize();
  };
  const fillRetention = () => {
    const mode = $<HTMLSelectElement>("#retention-mode"),
      days = $<HTMLInputElement>("#retention-days");
    mode.value = retention.mode;
    days.value = String(retention.mode === "days" ? retention.days : 30);
    days.hidden = mode.value !== "days";
  };
  const resetSettings = () => {
    if (lifecycle.signal.aborted) return;
    if (preferencesKnown) fillAppearance();
    if (retentionKnown) fillRetention();
    showSettingsState();
    settingsDialog.classList.add("open");
  };
  appMenu.onclick = async (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-app-action]",
    );
    if (!button) return;
    const name = button.dataset.appAction;
    closeMenus();
    if (name === "settings") {
      if (!caps.settingsOnly) {
        const url = options.settingsUrl ?? new URL("settings", location.href).href;
        if (caps.embedded) openBrowser(url);
        else window.open(url, "tether-settings");
        return;
      }
      resetSettings();
      return;
    }
    if (name === "import") {
      packageInput.click();
      return;
    }
    if (name === "restart" || name === "quit")
      requestConfirm(
        name === "quit" ? "Quit Tether?" : "Restart Tether service?",
        async () => {
          closeConfirm();
          try {
            const previous = lastInstance;
            await jsonPost("service", { action: name });
            // The socket drops as the service stops and reconnects to the new one, whose files confirm the restart.
            if (name === "restart") {
              restartingFrom = previous ?? undefined;
              setStatus("Restarting…");
            } else setStatus("Tether stopped.");
          } catch (cause) {
            if (lifecycle.signal.aborted) return;
            const error = failure(cause);
            showError(error.message);
          }
        },
        name === "quit",
      );
  };
  packageInput.onchange = async () => {
    const file = packageInput.files?.[0];
    if (!file) return;
    try {
      if (file.size > 32 * 1024 * 1024)
        throw new Error("Package exceeds 32 MiB.");
      const value = JSON.parse(await file.text());
      const result = await jsonPost("import", { package: value });
      refreshList();
      if (result.failed?.length)
        showError(
          result.completed.length +
            " imported; " +
            result.failed.length +
            " failed. " +
            result.failed[0].message +
            " Retry the same package after fixing destinations.",
        );
      else if (result.registration?.code)
        showError("Imported; Folio registration needs retry.");
      else
        setStatus(
          result.cancelled ? "Import cancelled." : "Imported annotations.",
        );
    } catch (cause) {
      if (lifecycle.signal.aborted) return;
      const error = failure(cause);
      showError(error.message);
    } finally {
      packageInput.value = "";
    }
  };
  $<HTMLSelectElement>("#retention-mode").onchange = (event) =>
    ($<HTMLInputElement>("#retention-days").hidden =
      (event.target as HTMLInputElement).value !== "days");
  $<HTMLButtonElement>("#settings-cancel").onclick = cancelSettings;
  $<HTMLButtonElement>("#settings-save").onclick = () => {
    const mode = $<HTMLSelectElement>("#retention-mode").value;
    const next =
      mode === "days"
        ? { mode, days: Number($<HTMLInputElement>("#retention-days").value) }
        : { mode };
    if (
      retentionKnown &&
      mode === "days" &&
      (!Number.isSafeInteger(next.days) || (next.days ?? 0) < 1)
    ) {
      showError("Enter at least one day.");
      return;
    }
    const deletes = retentionKnown && files.some(
      (file) =>
        file.view === "archive" &&
        (mode === "immediate" ||
          (mode === "days" &&
            (file.archivedAt ?? 0) + (next.days ?? 0) * 86400000 <=
              Date.now())),
    );
    const save = async () => {
      closeConfirm();
      savingSettings = true;
      showSettingsState();
      $("#settings-feedback").textContent = "Saving…";
      try {
        // The archive setting is saved only once the service has said what it is.
        if (retentionKnown) await jsonPost("settings", { retention: next, confirmed: true });
        await previewQueue.catch(() => {});
        const value = await jsonPost("preferences", {
          uiScale: showScale(),
          defaultDocumentZoom: Number(zoomInput.value),
          noteTextSize: Number(noteSizeInput.value),
          owner: previewOwner,
        });
        defaultDocumentZoom = value.defaultDocumentZoom ?? 100;
        noteTextSize = value.noteTextSize ?? 16;
        committedScale = value.uiScale ?? 1;
        previewing = null;
        setScale(committedScale);
        if (!caps.settingsOnly) settingsDialog.classList.remove("open");
        refreshList();
        $("#settings-feedback").textContent = "Preferences saved.";
      } catch (cause) {
        if (lifecycle.signal.aborted) return;
        const error = failure(cause);
        $("#settings-feedback").textContent = "Could not save preferences.";
        showError(error.message);
      } finally {
        savingSettings = false;
        if (!lifecycle.signal.aborted) showSettingsState();
      }
    };
    deletes
      ? requestConfirm(
          "This retention change will delete archived conversations now. Continue?",
          save,
          true,
        )
      : save();
  };
  $<HTMLButtonElement>("#confirm-cancel").onclick = closeConfirm;
  confirmAction.onclick = () => pendingConfirm?.();
  for (const type of ["pointerdown", "contextmenu", "focusin"] as const) listen(document, type, event => {
    if (!root.contains(event.target as Node)) { closeMenus(); $<HTMLDetailsElement>(".organization").open = false; }
  });
  listen(document, "click", (event) => {
    if (!(event.target as HTMLElement).closest<HTMLElement>(".organization"))
      $<HTMLDetailsElement>(".organization").open = false;
    if (
      !rowMenu.contains(event.target as Node) &&
      !(event.target as HTMLElement).closest<HTMLElement>(".row-menu")
    )
      rowMenu.classList.remove("open");
    if (
      !appMenu.contains(event.target as Node) &&
      event.target !== $<HTMLButtonElement>("#more")
    ) {
      appMenu.classList.remove("open");
      $("#more").setAttribute("aria-expanded", "false");
    }
  });
  listen(root, "keydown", (event) => {
    if (root.closest("[hidden],[inert]")) return;
    const menu = root.querySelector<HTMLElement>(".menu.open");
    if (menu && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const buttons = [
          ...menu.querySelectorAll<HTMLButtonElement>(
            "button:not([hidden]):not(:disabled)",
          ),
        ],
        index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
              buttons.length
      ]?.focus();
    }
    if (event.key === "Escape") {
      if (menu) {
        event.preventDefault();
        event.stopPropagation();
        closeMenus();
        if (menu === appMenu) $("#more").focus({ preventScroll: true });
        return;
      }
      closeMenus();
      closeConfirm();
      closeRecovery();
      if (!caps.settingsOnly) cancelSettings();
      $<HTMLDetailsElement>(".organization").open = false;
    }
  });
  if (!caps.importPackages) $('[data-app-action="import"]').hidden = true;
  if (!caps.serviceControls) {
    $('[data-app-action="restart"]').hidden = true;
    $('[data-app-action="quit"]').hidden = true;
  }
  /** The loading animation shows wherever the work's result will appear: in the list before files arrive, else beside the tabs. */
  const showWork = () => {
    if (lifecycle.signal.aborted) return;
    headerProgress.hidden = !working() || (!loaded && !caps.settingsOnly);
    const status = outageRing ?? (socketState === "retrying" ? "Reconnecting to Tether…"
      : caps.settingsOnly && !retentionKnown ? "Loading the archive setting…"
      : !loaded ? "Loading documents…"
      : listState === "busy" ? "Updating documents…"
      : socketState === "connecting" ? "Connecting to Tether…"
      : "Checking files…");
    setProgressStatus(listProgress, status);
    setProgressStatus(headerProgress, status);
    // Settings show it beside what is still loading: the archive setting, until it arrives.
    if (caps.settingsOnly) $(retentionKnown ? "#settings-title" : "#archive-title").append(headerProgress);
    if (!loaded) render();
    else list.setAttribute("aria-busy", String(working()));
  };
  /** What stopped, in plain words, then what to do, with one action that tries again. Loaded rows stay usable. */
  const outage = createOutage(view => {
    outageNotice = view.notice; outageRing = view.ring;
    showProblem(); showWork();
  }, () => { connection.wake(); if (listState === "failed") listLoop.wake(); });
  disposers.push(() => outage.dispose());
  /** What stopped, in plain words, then what to do, with one action. Loaded rows stay usable. */
  const showProblem = () => {
    if (lifecycle.signal.aborted) return;
    const problem = connectionFailure ?? listFailure;
    freshness.hidden = !outageNotice && !problem;
    freshness.replaceChildren();
    const stale = (access: boolean) => loaded && !access ? " The documents shown may be out of date." : "";
    const button = (label: string, run: () => void) => {
      const action = document.createElement("button");
      action.type = "button";
      action.textContent = label;
      action.onclick = () => { if (viewIsVisible()) run(); };
      freshness.append(" ", action);
    };
    if (outageNotice) {
      freshness.append([outageNotice.message + stale(false), outageNotice.fix, outageNotice.command].filter(Boolean).join(" "));
      if (outageNotice.action) button(outageNotice.action.label, outageNotice.action.run);
      if (outageNotice.command) { const copy = copyAction(outageNotice.command); button(copy.label, copy.run); }
      return;
    }
    if (!problem) return;
    const shown = describeError(problem, "folio");
    // A connection failure reaches here only as a list that timed out while Tether otherwise answers.
    const slow = shown.category === "connection";
    const message = slow ? FOLIO_SLOW_MESSAGE : shown.message;
    const fix = slow ? (caps.serviceControls ? FOLIO_SLOW_FIX : FOLIO_UNAVAILABLE_FIX) : shown.fix;
    // When Tether couldn't list them, its doctor can say why; the page names the command in full, to copy.
    const doctor = !slow && fix === FOLIO_UNAVAILABLE_FIX ? serviceCommand("doctor") : undefined;
    freshness.append([message + stale(shown.category === "access"), fix, ...doctor ? [DOCTOR_FIX, doctor] : []].filter(Boolean).join(" "));
    if (slow || shown.actions.includes("retry")) button("Retry", () => {
      const reconnect = connectionFailure !== undefined, relist = listFailure !== undefined;
      connectionFailure = listFailure = undefined;
      showProblem();
      if (reconnect) connection.wake();
      if (relist) listLoop.wake();
    });
    if (doctor) { const copy = copyAction(doctor); button(copy.label, copy.run); }
  };
  const receive = (event: ReaderEvent) => {
    if (event.type === "folio") { awaitingFolio = false; accept(event.snapshot); showWork(); }
    else if (event.type === "quit") noteQuit();
    // A failure shown before the command was known gains it now.
    else if (event.type === "service") { noteCommand(event.command); showProblem(); }
    else if (event.type === "preferences") applyTheme(event.preferences as Preferences);
    else if (event.type === "updates") { updates?.receive(event.status); setupNotice?.render((event.status as { setupNotice?: SetupNotice | null } | undefined)?.setupNotice); }
    else if (event.type === "error") throw Object.assign(new Error(event.error.message), { status: event.status, code: event.error.code, details: event.error.details });
  };
  /**
   * The Folio holds a socket open while it is visible. On each connection the service scans its files afresh,
   * so opening or returning to the Folio shows what moved meanwhile; while it stays open the service sends changes.
   * A hidden Folio closes the socket. A lost connection retries on the live-connection terms, then stops and says so;
   * any other failure stops at once. Either waits for the user, who retries by looking again or with the action.
   * The settings page names itself on the socket, so the service drops its scale preview when the socket closes.
   */
  const eventsUrl = api + "/events" + (caps.settingsOnly ? "?" + new URLSearchParams({ previewOwner }) : "");
  const connection = createReconnectLoop({
    run: async signal => {
      if (!viewIsVisible()) return;
      socketState = "connecting";
      awaitingFolio = false;
      showWork();
      await readerEvents(eventsUrl, signal, {
        opened: () => {
          connection.connected();
          socketState = "open";
          awaitingFolio = true;
          connectionFailure = undefined;
          outage.connected();
          outageNotice = outageRing = undefined;
          showProblem();
          showWork();
          if (previewing !== null) void preview(previewing).catch(() => {});
        },
        receive,
      });
    },
    onRetrying: () => { socketState = "retrying"; awaitingFolio = false; showWork(); outage.retrying(); },
    onError: (cause) => {
      if (lifecycle.signal.aborted) return;
      socketState = "stopped";
      awaitingFolio = false;
      if (errorCategory(failure(cause)) === "connection") { showWork(); outage.stopped(); return; }
      connectionFailure = failure(cause);
      if (errorCategory(connectionFailure) === "access") { verified = false; render(); }
      showProblem();
      showWork();
    },
  });
  /** The user is looking again: reconnect at once, and finish loading what hasn't loaded. */
  const wake = () => {
    if (!viewIsVisible()) return;
    connection.wake();
    if (!serviceOptionsApplied || listState !== "idle") { listFailure = undefined; showProblem(); listLoop.wake(); }
  };
  const visibility = () => {
    if (!viewIsVisible()) { connection.pause(); listLoop.pause(); return; }
    wake();
  };
  let hostVisible = viewIsVisible();
  listen(window, "tether-host-state", () => {
    const visible = viewIsVisible();
    if (visible !== hostVisible) visibility();
    hostVisible = visible;
  });
  listen(window, "pageshow", wake);
  listen(window, "online", wake);
  listen(window, "focus", wake);
  listen(document, "visibilitychange", visibility);
  listen(window, "pagehide", (event) => {
    if (settingsDialog.classList.contains("open") && previewing !== null) {
      setScale(committedScale);
      previewing = null;
      void fetch(api + "/preferences-preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: previewOwner, uiScale: null }),
        keepalive: true,
      }).catch(() => {});
    }
    if (!caps.settingsOnly) settingsDialog.classList.remove("open");
    connection.pause();
    listLoop.pause();
    if (!event.persisted) {
      connection.dispose();
    }
  });
  if (options.initialSnapshot) accept(options.initialSnapshot);
  wake();
  if (caps.settingsOnly) {
    $("#general-settings").addEventListener(
      "input",
      () => ($("#settings-feedback").textContent = "Unsaved changes"),
    );
    settingsDialog.prepend(freshness);
    document.title = "Tether Settings";
    settingsDialog.removeAttribute("aria-modal");
    settingsDialog.setAttribute("role", "region");
    resetSettings();
  }

  return () => {
    lifecycle.abort();
    if (previewing !== null) {
      setScale(committedScale);
      void previewQueue
        .catch(() => {})
        .then(() =>
          fetch(api + "/preferences-preview", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ owner: previewOwner, uiScale: null }),
            keepalive: true,
          }),
        )
        .catch(() => {});
    }
    connection.dispose();
    clearTimeout(statusTimer);
    disposers.forEach((dispose) => dispose());
    root.removeEventListener("paste", pasteTextInput);
    root.replaceChildren();
    root.classList.remove("tether-folio", "selecting");
  };
}
