import { isViewPath } from "../../../src/shared/view-path";
import { observePaneVisibility } from "./view-visibility";
import { nativePasteScript } from "./native-paste";
import { paseoThemeWriter, setPaseoTheme, subscribePaseoThemeWriter } from "./paseo-theme";
import type { FolioView } from "../shared/contracts";
import { RETRY_DELAYS_MS } from "../shared/retry";
import { RefusedLaunch, refuseTicketLaunch } from "./theme-sync";

// Experimental desktop adapter: Paseo has no public embedded-browser component.
// Keep DOM access here, without adding DOM/Electron dependencies to the plugin.
type GuestEvent = { message?: string; sourceId?: string; url?: string; httpResponseCode?: number; isMainFrame?: boolean; isInPlace?: boolean; errorCode?: number };
type Listener = (event: GuestEvent) => void;
type Guest = {
  style: { width: string; height: string; display: string; flex: string };
  setAttribute(name: string, value: string): void;
  addEventListener(name: string, listener: Listener): void;
  removeEventListener(name: string, listener: Listener): void;
  remove(): void;
  executeJavaScript?(script: string): Promise<unknown>;
  paste?(): void | Promise<void>;
  getWebContentsId?(): number;
  dispatchEvent?(event: Event): boolean;
};
declare const document: { createElement(name: "webview"): Guest } | undefined;
type BrowserRegistration = { browserId: string; workspaceId: string; webContentsId: number; partition: string; serverId: string };
declare const window: { paseoDesktop?: { browser?: { registerAttachedBrowser?: (input: BrowserRegistration) => unknown } } } | undefined;

type Container = { appendChild(guest: Guest): unknown };
/**
 * "refused": Tether sent a ticket launch, so the view says why and does not retry.
 * When loading stops failing, the view says why Tether can't be reached (requirement change 36): "quit" offers
 * Start Tether, "unresponsive" offers Restart Tether, and "waiting" keeps the ring, with no instruction, until the
 * pane is shown again. "failed" is any other failure, with Tether running.
 */
export type FolioViewState = "loading" | "ready" | "failed" | "refused" | "quit" | "unresponsive" | "waiting";
export type ServiceAction = "status" | "start" | "restart";
type ServiceCause = "running" | "quit" | "unresponsive" | "unknown";
/** Begins each panel's refusal text. */
export const refusedLaunchText = "Tether in Paseo needs a current Tether on macOS";
/** Folio sessions live under `/r/`, reader sessions under `/s/`. */
export type ViewKind = "folio" | "reader";
type MountOptions = {
  kind?: ViewKind;
  cacheKey: string;
  /** Lets Paseo forward its shortcuts from this view; see `registerShortcuts`. */
  workspaceId?: string;
  /** The Paseo host the panel belongs to (`props.host.id`); Paseo 0.20 requires it to register the view. */
  serverId?: string;
  launch: () => Promise<FolioView>;
  onState: (state: FolioViewState) => void;
  onOpenBrowser?: (url: string) => void;
  /** A session saved by the caller, tried when this client has none cached. */
  saved?: string;
  /** Reports the cached session as it is committed or discarded. */
  onSession?: (url: string | undefined) => void;
  /** Launch fresh, skipping any cached session. */
  fresh?: boolean;
  launchTimeoutMs?: number;
  loadTimeoutMs?: number;
  /** Waits before each automatic retry of a failed load; phase B's one-shot terms unless a test shortens them. */
  retryDelaysMs?: readonly number[];
  /** Asks the plugin why Tether can't be reached, or starts or restarts it; also answers the loaded page's requests. */
  service?: (action: ServiceAction) => Promise<ServiceCause>;
};
const isSessionPath = (path: string, kind: ViewKind) => isViewPath(path, kind === "reader" ? "document" : "recents");

/** Only the committed page or its surface's boot asset may use the bounded opener. */
export function isFolioBridgeSource(source: URL, current: URL, kind: ViewKind): boolean {
  if (source.origin !== current.origin || source.username || source.password) return false;
  return source.pathname === current.pathname || (!source.search && !source.hash &&
    (source.pathname === "/assets/folio-browser.js" || (kind === "folio" && source.pathname === "/assets/folio.js")));
}

const sessions = new Map<string, string>();
const mounts = new Set<() => void>();

/** Connection settings and workspace are both part of a Folio session's identity. */
export function folioViewKey(hostId: string, tetherPath: string, profile: string, workspaceId: string): string {
  return JSON.stringify([hostId, tetherPath, profile, workspaceId]);
}

/** Called on plugin teardown; late RPCs cannot repopulate the next installation's cache. */
export function disposeFolioViews(): void {
  for (const dispose of [...mounts]) dispose();
  sessions.clear();
}

// A reader launch may target a heading; Folio URLs never carry a fragment.
function localUrl(value: string, kind: ViewKind): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.username || url.password || (url.hash && kind !== "reader")) throw new Error("Invalid Tether URL");
  return url;
}

function sessionUrl(value: string, origin: string, kind: ViewKind): string {
  const url = localUrl(value, kind);
  // A heading belongs to one launch, not to the session a later mount reloads.
  url.hash = "";
  if (url.origin !== origin || !isSessionPath(url.pathname, kind)
    || [...url.searchParams.keys()].some(key => key !== "instance" && key !== "embedded")) throw new Error("Invalid Tether session");
  return url.href;
}

function launchUrl(value: string, kind: ViewKind): URL {
  const url = localUrl(value, kind);
  refuseTicketLaunch(url);
  const themeClient = url.searchParams.get("themeClient");
  const surfaces = url.searchParams.getAll("surface");
  const allowed = kind === "reader" ? ["themeClient", "surface"] : ["themeClient", "embedded", "instance"];
  const embedded = url.searchParams.getAll("embedded");
  // A launch is the view itself.
  if (!isSessionPath(url.pathname, kind)
    || url.searchParams.getAll("themeClient").length > 1
    || (themeClient !== null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(themeClient))
    || surfaces.length > 1 || surfaces.some(surface => surface !== "panel")
    || embedded.length > 1 || embedded.some(value => value !== "1")
    || [...url.searchParams.keys()].some(key => !allowed.includes(key))) throw new Error("Invalid Tether launch");
  return url;
}

/** Paseo's default browser profile, admitted for guests since Paseo 0.9.2. */
const browserPartition = "persist:paseo-browser";

// Paseo forwards its app shortcuts, and reloads the view on ⌘R, only for webviews registered as its
// browsers. Its private bridge accepts any webview in its window using its browser profile (from Paseo 0.19,
// only when the registration names the guest's partition; from 0.20, only when it also names the panel's host
// as `serverId`; earlier versions ignore both fields), and drops
// the registration when the webview is destroyed. Without it, the view keeps every shortcut and ⌘R
// reloads the whole app. Registration also lists the view in agents' browser tools, as Paseo's own
// browser tabs already are.
function registerShortcuts(guest: Guest, browserId: string, workspaceId: string | undefined, serverId: string | undefined): void {
  const register = typeof window === "undefined" ? undefined : window.paseoDesktop?.browser?.registerAttachedBrowser;
  if (!workspaceId || !serverId || typeof register !== "function" || typeof guest.getWebContentsId !== "function") return;
  try { void Promise.resolve(register({ browserId, workspaceId, webContentsId: guest.getWebContentsId(), partition: browserPartition, serverId })).catch(refusedRegistration); }
  catch (error) { refusedRegistration(error); }
}

let registrationRefused = false;
/** A refused registration loses Paseo's shortcuts and browser tools for the view; say so once, in the plugin's console. */
function refusedRegistration(error: unknown): void {
  if (registrationRefused) return;
  registrationRefused = true;
  console.warn("[tether] Paseo refused to register a Tether view as a browser, so its shortcuts and browser tools are off:", error instanceof Error ? error.message : String(error));
}

/** One guest per mount; cache only final session URLs. */
export function mountFolioWebview(container: unknown, options: MountOptions): () => void {
  const kind = options.kind ?? "folio";
  let disposed = false;
  let stopAttempt = () => {};
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Automatic retries spent on this load; after the last, the failure shows with its manual retry. */
  let retries = 0;
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  let paneVisible = true;
  let retryPending = false;
  let retrySession: string | undefined;
  const scheduleRetry = () => {
    clearTimeout(retryTimer);
    if (disposed || !paneVisible || !retryPending) return;
    retryTimer = setTimeout(() => {
      retryPending = false;
      begin(retrySession);
    }, retryDelays[retries++]);
  };
  const stopPaneVisibility = observePaneVisibility(container, value => {
    paneVisible = value;
    if (!value) clearTimeout(retryTimer);
    else if (retryPending && !disposed) { clearTimeout(retryTimer); retryPending = false; begin(retrySession); }
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(retryTimer);
    stopPaneVisibility();
    stopAttempt();
    mounts.delete(dispose);
  };
  mounts.add(dispose);

  function begin(cached?: string): void {
    stopAttempt();
    options.onState("loading");
    let active = true;
    let guest: Guest | undefined;
    let finalUrl: string | undefined;
    let committedUrl: string | undefined;
    let directUrl: string | undefined;
    let domReady = false;
    let pasteChannel: string | undefined;
    let pasteSequence = 0;
    const listeners = new Map<string, Listener>();
    let visible = true;
    let lastHostState = "";
    let stopVisibility = () => {};
    let stopWriter = () => {};
    // Reader pages ask for Paseo's theme on this per-mount channel; only Tether's own page receives it.
    const themeChannel = kind === "reader" ? `tether:paseo-theme:${crypto.randomUUID()}:` : undefined;
    // The page asks why Tether can't be reached, and for Start or Restart, on this per-mount channel.
    const serviceChannel = options.service ? `tether:service:${crypto.randomUUID()}:` : undefined;
    let serviceRequest: Promise<void> | undefined;
    const answerService = (action: ServiceAction) => {
      // Identical work never stacks: a request while one runs joins it.
      serviceRequest ??= options.service!(action).catch((): ServiceCause => "unknown").then(cause => {
        serviceRequest = undefined;
        if (!live() || !guest?.executeJavaScript) return;
        try { void guest.executeJavaScript(`window.__tetherService = ${JSON.stringify({ cause })}; window.dispatchEvent(new Event("tether-service"));`).catch(() => {}); }
        catch { /* A destroyed guest has no page to tell. */ }
      });
    };
    const sendHostState = () => {
      if (!live() || !domReady || !finalUrl || !guest?.executeJavaScript) return;
      // Only whether the panel shows the page, and Paseo's theme for a reader. The page hears of changes over its own socket.
      const writer = themeChannel ? paseoThemeWriter() : undefined;
      const payload = JSON.stringify({ visible, ...(writer ? { paseoTheme: { channel: themeChannel, writer } } : {}), ...(serviceChannel ? { service: serviceChannel } : {}) });
      if (payload === lastHostState) return;
      lastHostState = payload;
      const retryOnNextState = () => { if (lastHostState === payload) lastHostState = ""; };
      try {
        void guest.executeJavaScript(`window.__tetherHostState = ${payload}; window.dispatchEvent(new Event("tether-host-state"));`).catch(retryOnNextState);
      } catch { retryOnNextState(); }
    };
    let timer: ReturnType<typeof setTimeout>;
    const live = () => active && !disposed;
    const stop = () => {
      active = false;
      clearTimeout(timer);
      stopVisibility();
      stopWriter();
      if (guest) {
        for (const [name, listener] of listeners) guest.removeEventListener(name, listener);
        guest.remove();
      }
    };
    stopAttempt = stop;
    const fail = () => {
      if (!live()) return;
      // Reuse a committed scoped session after renderer/navigation failure.
      // A shell awaiting authorization owns its retries; never relaunch it to
      // obtain new authority.
      retrySession = committedUrl ?? cached ?? directUrl;
      stop();
      // A hidden pane retries when shown again; after the last retry the view says why Tether can't be reached.
      retryPending = retries < retryDelays.length;
      if (retryPending) { options.onState("loading"); scheduleRetry(); return; }
      if (!options.service) { options.onState("failed"); return; }
      void options.service("status").catch((): ServiceCause => "unknown").then(cause => {
        if (disposed || stopAttempt !== stop) return;
        // Can't tell: keep waiting, and try again when the pane is shown again.
        if (cause === "unknown") { retries = 0; retryPending = true; options.onState("waiting"); return; }
        options.onState(cause === "running" ? "failed" : cause);
      });
    };
    const refuse = () => {
      if (!live()) return;
      stop();
      options.onState("refused");
    };
    const failOrRefuse = (cause: unknown) => cause instanceof RefusedLaunch ? refuse() : fail();
    timer = setTimeout(fail, cached ? options.loadTimeoutMs ?? 5_000 : options.launchTimeoutMs ?? 15_000);

    const attach = (value: string) => {
      if (!live()) return;
      try {
        const url = cached ? localUrl(value, kind) : launchUrl(value, kind);
        if (cached) {
          if (isSessionPath(url.pathname, kind) && (url.searchParams.has("surface") || url.searchParams.has("themeClient"))) launchUrl(value, kind);
          else sessionUrl(value, url.origin, kind);
        }
        if (typeof document === "undefined" || !container || typeof (container as Container).appendChild !== "function") throw new Error("Webview unavailable");
        if (isSessionPath(url.pathname, kind)) directUrl = url.href;
        guest = document.createElement("webview");
        const listen = (name: string, listener: Listener) => {
          listeners.set(name, listener);
          guest!.addEventListener(name, listener);
        };
        const ready = () => {
          if (!live() || !domReady || !finalUrl) return;
          clearTimeout(timer);
          retries = 0;
          retryPending = false;
          sessions.set(options.cacheKey, finalUrl);
          committedUrl = finalUrl;
          options.onSession?.(finalUrl);
          options.onState("ready");
          sendHostState();
          if (!pasteChannel && guest?.paste && guest.executeJavaScript) {
            const channel = `tether:native-paste:${crypto.randomUUID()}:`;
            pasteChannel = channel;
            pasteSequence = 0;
            try {
              void guest.executeJavaScript(nativePasteScript(channel)).catch(() => {
                if (pasteChannel === channel) pasteChannel = undefined;
              });
            } catch { pasteChannel = undefined; }
          }
        };
        // webview will-navigate cannot be cancelled. The page emits a bounded
        // console-message request instead; no preload or Node access is needed.
        listen("console-message", event => {
          if (live() && domReady && committedUrl === finalUrl && pasteChannel && event.message?.startsWith(pasteChannel)) {
            const value = event.message.slice(pasteChannel.length);
            const sequence = Number(value);
            if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(sequence) || sequence <= pasteSequence) return;
            pasteSequence = sequence;
            // The guest cancelled this key's default action. Invoke native paste once,
            // bypassing Paseo's mutable menu gate; never retry an uncertain insertion.
            try { void Promise.resolve(guest?.paste?.()).catch(() => {}); }
            catch { /* A destroyed guest cannot accept a paste. */ }
            return;
          }
          if (live() && domReady && committedUrl === finalUrl && serviceChannel && event.message?.startsWith(serviceChannel)) {
            const action = event.message.slice(serviceChannel.length);
            if (action === "status" || action === "start" || action === "restart") answerService(action);
            return;
          }
          if (live() && domReady && committedUrl === finalUrl && themeChannel && event.message?.startsWith(themeChannel)) {
            try { setPaseoTheme(JSON.parse(event.message.slice(themeChannel.length))); } catch { /* Ignore a malformed request. */ }
            return;
          }
          const prefix = "tether:open-browser:";
          if (!live() || !domReady || !committedUrl || !options.onOpenBrowser || !event.message?.startsWith(prefix)) return;
          try {
            const current = new URL(committedUrl), source = new URL(event.sourceId ?? "");
            if (!isFolioBridgeSource(source, current, kind)) return;
            const target = localUrl(event.message.slice(prefix.length), kind);
            if (target.origin !== current.origin || target.pathname !== current.pathname + (kind === "reader" ? "folio/settings" : "settings") || target.search || target.hash) return;
            options.onOpenBrowser(target.href);
          } catch { /* Ignore unrelated or invalid guest messages without replacing Folio. */ }
        });
        listen("did-start-navigation", event => {
          if (!live() || !event.isMainFrame || event.isInPlace) return;
          domReady = false;
          pasteChannel = undefined;
          lastHostState = "";
          finalUrl = undefined;
          clearTimeout(timer);
          timer = setTimeout(fail, options.loadTimeoutMs ?? 5_000);
        });
        listen("did-frame-navigate", event => {
          if (!live() || !event.isMainFrame) return;
          try {
            if (!event.httpResponseCode || event.httpResponseCode < 200 || event.httpResponseCode >= 300) throw new Error("Tether navigation failed");
            finalUrl = sessionUrl(event.url ?? "", url.origin, kind);
            ready();
          } catch { fail(); }
        });
        listen("dom-ready", () => { if (live()) { domReady = true; ready(); } });
        listen("did-fail-load", event => {
          if (!live() || !event.isMainFrame) return;
          if (event.errorCode !== -3) { fail(); return; }
          // A cancelled navigation leaves the previously committed page usable.
          // With no ready page yet, retain the initial-load deadline.
          if (committedUrl) {
            clearTimeout(timer);
            finalUrl = committedUrl;
            domReady = true;
          }
        });
        listen("render-process-gone", fail);
        // A reattached guest gets a new WebContents, so each attachment registers again under the same ID.
        const browserId = crypto.randomUUID();
        listen("did-attach", () => { if (live()) registerShortcuts(guest!, browserId, options.workspaceId, options.serverId); });
        // Paseo marks a pane focused on a bubbling `focusin`; focusing a guest doesn't produce one, so focus mode
        // and pane commands would act on the previously focused pane. Paseo's browser tabs mark their pane themselves.
        const markPaneFocused = () => { if (live()) guest!.dispatchEvent?.(new Event("focusin", { bubbles: true })); };
        listen("focus", markPaneFocused);
        listen("mousedown", markPaneFocused);
        listen("destroyed", fail);
        guest.setAttribute("partition", browserPartition);
        Object.assign(guest.style, { width: "100%", height: "100%", display: "flex", flex: "1" });
        guest.setAttribute("src", url.href);
        clearTimeout(timer);
        timer = setTimeout(fail, options.loadTimeoutMs ?? 5_000);
        (container as Container).appendChild(guest);
        stopVisibility = observePaneVisibility(container, value => { visible = value; sendHostState(); });
        stopWriter = subscribePaseoThemeWriter(sendHostState);
      } catch (cause) { failOrRefuse(cause); }
    };
    if (cached) attach(cached);
    else {
      void Promise.resolve().then(() => live() ? options.launch() : undefined).then(launch => {
        if (live() && launch) attach(launch.url);
      }).catch(failOrRefuse);
    }
  }

  if (options.fresh) sessions.delete(options.cacheKey);
  begin(options.fresh ? undefined : sessions.get(options.cacheKey) ?? options.saved);
  return dispose;
}
