import { markdownTitle } from "../core/markdown-title";
import { isViewPath } from "../shared/view-path";
import { secureReaderHtml } from "./csp";
import { listenerCollisionMessage } from "../shared/listener-collision";
import { pastableCommand } from "./command";
import { handleMcp } from "./mcp";
import { hostContactRecorder } from "./host-contacts";
import { RECOVERY_INVENTORY_LIMIT, RECOVERY_BATCH_SIZE, type RecoveryKey } from "../hosts/recovery";
import { goDocumentActions } from "../shared/folio-document-actions";
import { formatMachinePath } from "../shared/machine-path";
import { validTableLayouts } from '../shared/table-layout';
import { agentChoices } from "./agent-reach";
import type { ReachInventory } from "../../integrations/paseo/shared/turns";
import { interfaceScale } from '../shared/interface-scale';
import { isApplicationAsset, isFolioAsset, type WebResponder } from "../web/bundle";
import { readImageUpload } from "../documents/image-upload";
import { imageResponse, ImageAssets } from "../documents/image-assets";
import { ChatStateError } from "../../integrations/paseo/chat/model";
import { ChatStore } from "../chat/store";
import { HostThemes, isThemeClient } from "./host-themes";
import { setDeliberateStop } from "./start-policy";
import { themedReaderHtml } from "./reader-theme";
import { linkFragment } from '../shared/link-fragment';
import { version as sourceVersion } from "../../package.json";
import { diagnosticText, diagnosticValue, errorDetails } from "../shared/diagnostics";
import { agentError, withErrorFacts, type AgentError } from "../shared/errors";
import { isPaseoThemeMode, preferencesFrom, storedPreferencesFrom, updatePreferences, type PaseoThemeMode } from "../shared/themes";
import { runtimeRoot } from "../runtime-paths";
import { releaseNotesDocument, seedReleaseNotes, seedWelcome } from "../onboarding";
import { HostTurns, type HostSignal } from "./host-turns";
import { BodyAttribution } from "./body-attribution";
import { ReaderEvents, type ReaderSocket } from "./reader-events";
import { DocumentObserver, type ObserverOptions } from "../documents/observation";
import { captureTurnAnnotations } from "./turn-annotations";
import { UpdateService, writeUpdateState } from "./updates";
import { dismissSetupNotice } from "./setup-notice";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { PrivateStore, type DocumentReference, type PrivateDocumentRow } from "../storage/private-store";
import { validAgentId } from "../storage/identities";
import { TurnHandoffs, handoffFailure } from "./turn-handoffs";
import { turnAssignmentPrompt } from "./turn-prompt";
import { profileCommandPrefix } from "./config";
import { isHumanId, HUMAN_ID, nameYourself } from "../shared/agent-identity";
import { ViewStore, type StoredView, type ViewDrawer, cookieVerifier, verifiesCookie } from "./view-store";
import { stopHostBridges } from "./stop-hosts";
import { anchorForQuote } from "./quote-anchor";
import { AgentReads, NO_SUCH_THREAD, REPEAT_WINDOW_MS } from "../documents/agent-reads";
import { INPUT_LIMITS, invalidRequest, validateControlInput } from "../shared/control-input";
import { checkArguments, verbRoute, type Verb } from "../shared/operations";
import { EDIT_DIRECTLY, ISSUED_AGENT, REPEATED, SHORTCUTS_NOT_UPDATED, UNSEEN, joinNews, noted, renamedByHuman, replied } from "./agent-news";
import { AnnotationLedgerError, bodyRevision } from "../core/index";
import { PrivateStoreConflictError, PrivateStoreDocumentNotFoundError } from "../storage/private-store";
import type { FolioPageOptions } from "../web/folio-options";
import { folioHtml, folioTheme } from "../web/folio-page";
import { readFile, realpath, stat } from "node:fs/promises";
import {
  PROTOCOL_VERSION,
  SERVICE_ID,
  sessionRoutes,
  type AppPreferences,
} from "../shared/contracts";
import type { HostAdapter, HostTarget } from "../hosts/host-adapter";
import { createBrowserHost } from "../hosts/browser";
import { HostGateway } from "../hosts/host-gateway";
import { PullQueue } from "../hosts/pull-queue";
import { waitInstruction } from "../hosts/routes/pull";
import { PASEO_HOST, PaseoHostAdapter } from "../hosts/paseo";
import { paseoEventStream } from "./paseo-events";
import { PASEO_PLUGIN_RELOAD, PASEO_PLUGIN_VERSION } from "../../integrations/paseo/shared/plugin-version";
import { registerTurnRoutes, sessionRequirements, type TurnRouteOptions } from "../hosts/routes/registration";
import { LOCAL_HOSTS, isLocalHost, isSessionIdentity } from "../hosts/routes/local";
import { checkAccounts, type AccountCheck } from "./account-check";
import { connectionAccountGate, accountRefused, type ConnectionOwnerReader, type ConnectionOwner } from "./connection-owner";
import { claudeSession } from "./caller";
import { readerHost, readerPlacement, nativeFileTarget } from "../hosts/reader-policy";
import { DocumentService, DocumentConflictError, DocumentNotFoundError, DocumentReadOnlyError, type AnnotationEventInput, type MutationDocumentSnapshot, type OpenedDocument } from "../documents/document-service";
import { chooseImportDirectory, chooseMoveDirectory } from "./directory-picker";
import { requireFolioFile } from "../recents/file-availability";
import { RecentsRegistry, type ListFolioOptions, type FolioRetention } from "../recents/registry";
import { RecentsService } from "../recents/service";
import { moveToTrash, pickMarkdownFiles } from "../recents/actions";
import { relinkCandidates } from "../recents/relink-candidates";
import { ensureControlToken, prepareConfig, readControlToken, removeDiscovery, resolveConfig, writeDiscovery, type TetherConfig } from "./config";

const LOOPBACK = "127.0.0.1";
const DEFAULT_TICKET_MS = 30_000;
/** How long a host may take to carry out a queued open; a later window must not open what the user asked for long ago. */
const PULL_INTENT_TTL_MS = 30_000;
/** A request, or a reader socket, for a view that no longer exists. */
const VIEW_GONE = { status: 401, error: { code: "session_expired", message: "This view no longer exists." } };
/** Returned by a route that upgraded its request to a WebSocket, which then needs no response. */
const UPGRADED = new Response(null, { status: 101 });

export type Clock = () => number;
/**
 * A reader view to place. On macOS the URL is the view itself (`/s/VIEW_ID/`). Without the account
 * check (Linux) it is a one-use ticket that sets the view's cookie, valid until `expiresAt`.
 */
export type ViewLaunch = { url: string; viewId?: string; ticket?: string; expiresAt?: number };
type ReaderView = StoredView & { documentId: string };
/** Outcome of giving an adding agent its Go button on a document. */
/** Outcome of giving an adding agent its Go button on a document: `wait` tells a session that pulls its Go how; `message` says why there is no button. */
export type AgentGo = { path: string; registered: boolean; changed?: boolean; name?: string; unnamed?: boolean; delivery?: string; wait?: string; message?: string };

export type DaemonOptions = TurnRouteOptions & {
  config?: TetherConfig;
  port?: number;
  /** Socket-owner check status; defaults to active on macOS. */
  accountCheck?: AccountCheck;
  connectionOwnerReader?: ConnectionOwnerReader;
  /** Where Claude Code keeps its live sessions; tests point it at a fake. */
  claudeSessions?: string;
  service?: DocumentService;
  /** Timing for watching open documents' folders; tests shorten it. */
  observer?: ObserverOptions;
  recents?: RecentsRegistry;
  hostAdapter?: HostAdapter;
  now?: Clock;
  /** How long a launch ticket stays valid where views need a cookie (no account check). */
  ticketMs?: number;
  /** Deprecated embedding options; service lifetime is always explicit. */
  startupGraceMs?: number;
  idleMs?: number;
  /** An embedding service owns this daemon's lifetime, even before its first reader. */
  keepAlive?: boolean;
  actor?: string;
  restart?: () => Promise<void>;
  quit?: (deliberate: boolean) => Promise<void>;
  listenerCollisionPort?: number;
  background?: boolean;
  publishStartup?: (publish: () => Promise<void>) => Promise<void>;
  update?: (tag: string) => Promise<void>;
  updates?: Pick<UpdateService, "status" | "install" | "dismiss">;
  /** A production web build can supply the extracted editor response. */
  webAssets?: WebResponder;
  web?: ((request: Request) => Response | Promise<Response>) & { assets?: WebResponder };
  opener?: (url: string) => Promise<void>;
  trashFile?: (path: string) => Promise<void>;
  pickFiles?: () => Promise<string[]>;
  pickMoveDirectory?: () => Promise<string | null>;
};

export type TetherDaemon = {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  origin: string;
  instanceId: string;
  config: TetherConfig;
  ready: Promise<void>;
  closed: Promise<void>;
  stop: () => Promise<void>;
  /** A reader view of the document, ready for a host to place. */
  launchView: (documentId: string, target?: HostTarget) => Promise<ViewLaunch>;
  /** Forget a view and its saved state. Only this forgets a view; an idle or closed one is kept. */
  revokeView: (id: string) => void;
  service: DocumentService;
  hostTurns: HostTurns;
  turnOperation: (operation: string, body: Record<string, unknown>, canSend?: boolean) => Promise<unknown>;
  /** Send every open view the update status again, after something outside a request changed it. */
  updatesChanged: () => void;
};

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return Response.json(data, { ...init, headers: { "content-type": "application/json; charset=utf-8", ...init.headers } });
}

function codedError(cause: unknown, fallbackCode: string, fallbackStatus: number, request?: ErrorRequest): Response {
  const value = cause && typeof cause === "object" ? cause as { code?: unknown; status?: unknown; details?: unknown } : undefined;
  const code = typeof value?.code === "string" ? value.code : fallbackCode;
  const status = typeof value?.status === "number" ? value.status : fallbackStatus;
  return error(code, cause instanceof Error ? cause.message : String(cause), status, errorDetails(cause), request);
}

/** The path itself when it exists, otherwise its nearest existing folder. */
async function nearestExisting(path: string): Promise<string> {
  for (let current = path; ; current = dirname(current)) {
    if (await stat(current).then(() => true, () => false) || dirname(current) === current) return current;
  }
}

type ErrorRequest = { read?: boolean; replayable?: boolean };
/** Every error response says whether the change applied and whether a retry is safe. */
function error(code: string, message: string, status: number, details?: unknown, request?: ErrorRequest): Response {
  return json({ error: { code, message: diagnosticText(message), details: diagnosticValue(withErrorFacts(status, details, request)) } }, { status });
}

type ControlFailure = { code: string; message: string; status: number; details?: unknown };
/** What a failed control request says: its code, message, status and details. */
function controlFailure(cause: unknown): ControlFailure {
  const stated = cause && typeof cause === "object" ? (cause as { message?: unknown }).message : undefined;
  const message = cause instanceof Error ? cause.message : stated !== undefined ? String(stated) : String(cause);
  const evidence = errorDetails(cause);
  if (cause instanceof PrivateStoreConflictError) return { code: "conflict", message, status: 409, details: { outcome: "not_applied" } };
  if (cause instanceof PrivateStoreDocumentNotFoundError) return { code: "document_not_found", message, status: 404 };
  if (cause instanceof AnnotationLedgerError) return { code: cause.code === "missing-thread" ? "thread_not_found" : "invalid_annotation", message, status: 400, details: { outcome: "not_applied" } };
  const systemCode = (cause as NodeJS.ErrnoException | null)?.code;
  if (systemCode === "ENOENT") return { code: "path_not_found", message: "The requested file or directory does not exist.", status: 404, details: evidence };
  if (systemCode === "EACCES" || systemCode === "EPERM") return { code: "file_access_denied", message: "The operating system denied file access.", status: 403, details: evidence };
  if (systemCode === "EEXIST") return { code: "destination_exists", message: "The destination already exists.", status: 409, details: evidence };
  if (systemCode?.startsWith("SQLITE_") || systemCode === "ENOSPC" || systemCode === "EIO") return { code: "storage_unavailable", message: "Storage is unavailable. Inspect current state before retrying.", status: 503, details: { outcome: "outcome_unknown", ...evidence } };
  if (cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string") {
    const value = cause as { code: string; status?: unknown };
    return { code: value.code, message, status: typeof value.status === "number" ? value.status : 400, details: evidence };
  }
  if (cause instanceof DocumentConflictError) return { code: "conflict", message, status: 409, details: cause.details };
  if (cause instanceof DocumentReadOnlyError) return { code: "ledger_invalid", message, status: 422, details: cause.ledgerError };
  if (cause instanceof DocumentNotFoundError) return { code: "document_not_found", message, status: 404 };
  return { code: "internal_error", message: "The operation failed unexpectedly. Check storage availability before retrying.", status: 500, details: { outcome: "outcome_unknown", ...evidence } };
}

function controlError(cause: unknown, request?: ErrorRequest): Response {
  const failure = controlFailure(cause);
  return error(failure.code, failure.message, failure.status, failure.details, request);
}

/** An agent verb's failure: a refusal that names its fix, with an outcome only when a change partly applied or may have. */
export function agentFailure(cause: unknown): { status: number; error: AgentError } {
  const failure = controlFailure(cause);
  return { status: failure.status, error: agentError(failure.code, diagnosticText(failure.message), diagnosticValue(failure.details)) };
}

/** True when a present Origin names another site. Requests without Origin (CLI, agent harnesses) are not foreign. */
export function foreignOrigin(request: Request, origin: string): boolean {
  const value = request.headers.get("origin");
  return value !== null && value !== origin;
}

/** Behind the request gate's foreignOrigin check, this adds only the Referer requirement when Origin is absent. */
export function sameOrigin(request: Request, origin: string): boolean {
  if (request.headers.has("origin")) return !foreignOrigin(request, origin);
  const referer = request.headers.get("referer");
  return referer !== null && (referer === `${origin}/` || referer.startsWith(`${origin}/`));
}

function cookieValue(request: Request, name: string): string | null {
  const cookies = request.headers.get("cookie")?.split(";") ?? [];
  for (const item of cookies) {
    const [key, ...rest] = item.trim().split("=");
    if (key === name) return rest.join("=") || null;
  }
  return null;
}

// Renewed on use; a view's absence never revokes it.
const VIEW_COOKIE_AGE = 400 * 24 * 60 * 60;
function viewCookie(name: string, value: string, root: string): string {
  return `${name}=${value}; Path=${root}; HttpOnly; SameSite=Strict; Max-Age=${VIEW_COOKIE_AGE}`;
}

async function requestJson(request: Request, validate = true): Promise<Record<string, unknown>> {
  const route = new URL(request.url).pathname;
  const limit = route.includes("/import") ? INPUT_LIMITS.package : verbRoute(route) ? 1024 * 1024 : INPUT_LIMITS.markdown + 1024 * 1024;
  if (Number(request.headers.get("content-length")) > limit) throw Object.assign(invalidRequest("Request exceeds its byte limit."), { status: 413 });
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) { await reader.cancel(); throw Object.assign(invalidRequest("Request exceeds its byte limit."), { status: 413 }); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { throw invalidRequest("Invalid JSON request."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidRequest("Invalid JSON request.");
  const body = value as Record<string, unknown>;
  if (validate) validateControlInput(body, route);
  return body;
}

/** A `doc` word as the record it names: `id:UUID`, or a path. */
const docReference = (doc: string): { documentId: string } | { path: string } => doc.startsWith("id:") ? { documentId: doc.slice(3) } : { path: doc };

function textBody(body: Record<string, unknown>): string | undefined {
  const value = body.body ?? body.text;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function eventType(value: unknown): value is AnnotationEventInput["type"] {
  return value === "note" || value === "reply" || value === "resolve" || value === "reopen" || value === "edit" || value === "delete" || value === "reanchor" || value === "ack";
}

function selectEvent(body: Record<string, unknown>, forcedType?: string): AnnotationEventInput {
  const type = forcedType ?? body.type;
  if (!eventType(type)) throw invalidRequest("Invalid annotation event type.");
  if (typeof body.actor !== "string" || !body.actor.trim()) throw invalidRequest("An asserted actor is required.");
  const event: AnnotationEventInput = { ...body, type, actor: body.actor };
  for (const key of ["path", "expectedBodyRevision", "expectedRevision", "expectedLedgerRevision", "id", "seq", "createdAt", "through", "throughSeq"]) delete event[key];
  if (type !== "ack") delete event.bodyRevision;
  if (type === "ack") {
    const through = body.throughSeq ?? body.through;
    if (typeof through === "number") event.throughSeq = through;
    if (typeof body.bodyRevision === "string") event.bodyRevision = body.bodyRevision;
  }
  return event;
}

function expectedBodyRevision(body: Record<string, unknown>): string | undefined {
  const value = body.expectedBodyRevision ?? body.bodyRevision ?? body.expectedRevision;
  return typeof value === "string" ? value : undefined;
}

function hostTarget(value: unknown): HostTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}


function linkErrorPage(message: string): Response {
  const text = diagnosticText(message).replace(/[&<>"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]!);
  return new Response(`<!doctype html><meta charset="utf-8"><title>Link unavailable · Tether</title><link rel="icon" type="image/png" href="/favicon.png"><body style="font:15px/1.5 system-ui;margin:3rem auto;max-width:36rem;padding:0 1rem"><h1 style="font-size:1.2rem">This link couldn't be opened</h1><p>${text}</p><p>Close this tab to return to your document.</p></body>`, { status: 404, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function archivedLinkPage(target: string, format: "markdown" | "wikilink"): Response {
  const payload = JSON.stringify({target,format,restoreArchived:true}).replaceAll("<","\\u003c");
  return new Response(`<!doctype html><meta charset="utf-8"><title>Restore document · Tether</title><body style="font:15px/1.5 system-ui;margin:3rem auto;max-width:36rem;padding:0 1rem"><main><p>This document has been archived. Restore it?</p><button id="restore">Restore</button> <button id="cancel">Cancel</button><p id="notice"></p></main><script>
document.getElementById('cancel').onclick=()=>{document.querySelector('main').textContent='The document remains archived. Close this tab to return.'};
document.getElementById('restore').onclick=async()=>{const button=document.getElementById('restore');button.disabled=true;try{const response=await fetch(location.href,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(${payload})});const value=await response.json();if(!response.ok)throw new Error(value.error?.message||'Could not restore the document.');location.assign(value.url)}catch(error){document.getElementById('notice').textContent=error.message;button.disabled=false}};
</script></body>`,{status:409,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"}});
}

const fallbackHtml = `<!doctype html><meta charset="utf-8"><title>Tether</title><link rel="icon" type="image/png" href="/favicon.png"><main id="app">Tether session</main>`;

/**
 * Create one loopback daemon. The document and Recents dependencies are
 * intentionally narrow so the lead can replace the filesystem fallback with
 * the extracted product services without changing this HTTP boundary.
 */
export function createDaemon(options: DaemonOptions = {}): TetherDaemon {
  const releaseVersion = process.env.TETHER_INSTALL_ROOT ? JSON.parse(readFileSync(resolve(runtimeRoot(), "release.json"), "utf8")).version : sourceVersion;
  const config = options.config ?? resolveConfig();
  const recordHostContact = hostContactRecorder(config);
  const now = options.now ?? Date.now;
  const listenerNotice = () => options.listenerCollisionPort ? { listenerCollision: listenerCollisionMessage(options.listenerCollisionPort, daemon.port, pastableCommand("setup")), listenerCollisionCommand: pastableCommand("setup") } : {};
  const updates = options.updates ?? new UpdateService({ config, root: process.env.TETHER_INSTALL_ROOT, install: options.update });
  const ticketMs = options.ticketMs ?? DEFAULT_TICKET_MS;
  // Bind before anything holds a resource: a taken port then fails with nothing to undo, so the caller's retry starts clean.
  // Longer than the host turn stream's 15-second heartbeat, so an idle stream is not cut.
  const bunServer = Bun.serve<ReaderSocket, never>({ hostname: LOOPBACK, port: options.port ?? 0, idleTimeout: 60, websocket: {
    // Each page learns the command that starts Tether while it runs, so it can still say so once Tether stops.
    open: socket => { socket.send(serviceEvent); readerEvents.open(socket); previewSocketOpened(socket.data); broadcastUpdates(); },
    close: socket => { readerEvents.close(socket); previewSocketClosed(socket.data); },
    message: () => {},
  }, fetch: (request, server) => serveRequest(request, server) });
  const serviceEvent = JSON.stringify({ type: "service", command: pastableCommand() });
  let privateStore: PrivateStore;
  try { privateStore = options.service?.store ?? new PrivateStore(join(config.configDir, "tether.sqlite"), config); }
  catch (cause) { void bunServer.stop(true); throw cause; }
  const service = options.service ?? new DocumentService({ now, store: privateStore });
  const agentReads = new AgentReads(privateStore);
  const views = new ViewStore(privateStore.db);
  const trashFile = options.trashFile ?? moveToTrash;
  const pickFiles = options.pickFiles ?? (process.platform === "darwin" ? pickMarkdownFiles : undefined);
  const pickMoveDirectory = options.pickMoveDirectory ?? (process.platform === 'darwin' ? chooseMoveDirectory : undefined);
  const pullQueue = new PullQueue({ now, ttlMs: PULL_INTENT_TTL_MS });
  const accountCheck = options.accountCheck ?? checkAccounts();
  const checkedLocal = accountCheck.status === "checked";
  const accountAllows = connectionAccountGate(options.connectionOwnerReader);
  /** The process behind each request the account check let in, for knowing a Claude caller. */
  const connectionOwners = new WeakMap<Request, ConnectionOwner>();
  const browserHost = createBrowserHost({ open: options.opener });
  const chatStore = new ChatStore(privateStore.db);
  const paseoHost = new PaseoHostAdapter({ origin: "user", fallback: browserHost, enqueue: async (intent) => pullQueue.enqueue(PASEO_HOST, intent) });
  const hostAdapter = options.hostAdapter ?? new HostGateway(config, browserHost, paseoHost);
  const recents = new RecentsService(options.recents ?? new RecentsRegistry({ path: config.recentsPath, now, database: privateStore.db,
    readBody: row => service.readFolioBody(row),
    agents: row => allTurnAgents(row.id).map(agent => {
      const identity = privateStore.identities.resolve([agent.agentId], now())[0]!;
      return { ...agent, receiverId: privateStore.identities.receiver(agent.agentId), name: identity.name, icon: identity.icon, colorSlot: identity.colorSlot, ...identity.unnamed ? { unnamed: true } : {} };
    }),
    inspectLocation: row => service.fileAccess(row.machine_id).inspect(row.path),
    deletePrivateData: async (path: string, onlyWithoutConversation?: boolean, documentId?: string) => {
    const reference = documentId ? { documentId } : path;
    const deleted = documentId ?? privateStore.documentForPath(path)?.id;
    await service.deleteConversation(reference, onlyWithoutConversation);
    // Views and unused tickets follow the record; the reference cascade removes the views.
    if (deleted) for (const [ticket, pending] of tickets) if (pending.documentId === deleted) tickets.delete(ticket);
  } }), hostAdapter);
  recents.subscribeFolio(snapshot => { pullQueue.folioChanged(); readerEvents.folioChanged(folioPayload(snapshot)); });
  const instanceId = crypto.randomUUID();
  const hostTurns = new HostTurns(privateStore.db, now);
  const turnRoutes = registerTurnRoutes(hostTurns, config, options, signal =>
    captureTurnAnnotations(chatStore, { host: signal.hostId, agent: (signal.recipientId ?? signal.agentId).slice(6) }, signal.signalId, signal.text).text);
  const stopGoProgress = hostTurns.onProgress(signal => goProgress(signal));
  const localTurns = turnRoutes.local;
  localTurns.start();
  const turnHandoffs = new TurnHandoffs(privateStore.db, now);
  const bodyAttribution = new BodyAttribution(service, () => {
    const documents = privateStore.db.query("SELECT id,path,machine_id FROM documents").all() as { id: string; path: string; machine_id: string }[];
    const hosted = hostTurns.subscriptions();
    return documents.flatMap(document => {
      const subscriptions = hosted.filter(s => s.documentId === document.id);
      const active = subscriptions.flatMap(s => {
        const signal = s.signalId && hostTurns.signal(s.signalId);
        return signal && signal.state === "accepted" ? [{ agentId: s.agentId, signalId: signal.signalId }] : [];
      }).sort((a, b) => a.agentId.localeCompare(b.agentId));
      return subscriptions.length ? [{ documentId: document.id, turns: active }] : [];
    });
  });
  const stopBodyHost = hostTurns.subscribe(() => { void bodyAttribution.sync().then(() => recents.refresh()).catch(() => {}); });
  // Readers are told of changes; nothing in a reader polls. Only documents a reader shows are observed.
  const observer = new DocumentObserver(service, options.observer);
  const readerEvents = new ReaderEvents({
    // A reader that subscribes also has its agents' availability checked again (a cmux agent may have exited).
    observe: documentId => { void localTurns.recheck(); return observer.observe(documentId); },
    document: documentId => {
      const observed = service.observed(documentId);
      if (!observed) return undefined;
      if ("error" in observed) throw observed.error;
      const record = documentRecord(documentId), reference = { documentId }, unwatched = observer.failure(documentId);
      return { path: record.path, bodyRevision: observed.bodyRevision, ledgerRevision: privateStore.conversationRevision(reference), acknowledgementRevision: privateStore.acknowledgementRevision(reference), identityRevision: privateStore.identities.revision(), ...(unwatched ? { unwatched } : {}) };
    },
    turns: documentId => ({ agents: allTurnAgents(documentId), identityRevision: privateStore.identities.revision() }),
    preferences: async (client, folio) => {
      const value = displayPreferences(await hostThemes.preferences(client, await preferences()));
      return folio ? folioPreferences(value) : value;
    },
    folio: async () => { await expireRecents(); return folioPayload(await recents.pageFolioSnapshot()); },
    failure: async cause => {
      const response = controlError(cause, { read: true });
      const body = await response.json() as { error: { code?: string; message: string; details?: unknown } };
      return { status: response.status, error: body.error };
    },
    live: viewId => views.get(viewId) !== null,
    gone: VIEW_GONE,
  });
  const stopReaderDocuments = service.onChange(documentId => readerEvents.documentChanged(documentId));
  const stopReaderWatches = observer.onFailureChange(documentId => readerEvents.documentChanged(documentId));
  const stopReaderIdentities = privateStore.identities.onChange(() => { readerEvents.documentChanged(); readerEvents.turnsChanged(); });
  const stopReaderHostTurns = hostTurns.subscribe(() => readerEvents.turnsChanged());
  const turnLifetime = new AbortController();
  let deliberateStop = false;
  const markDeliberateStop = async () => { await setDeliberateStop(config); deliberateStop = true; turnLifetime.abort(); readerEvents.quit(); };
  const stoppingError = () => deliberateStop ? error("service_stopped", "Tether was stopped.", 503) : error("service_stopping", "Tether is restarting.", 503);
  // Launch tickets exist only without the account check, where they set a view's cookie.
  const tickets = new Map<string, { documentId: string; expiresAt: number; target?: HostTarget; resumeId?: string }>();
  const recentsTickets = new Map<string, { expiresAt: number; target?: HostTarget }>();
  const themeSubscribers = new Set<(value: AppPreferences) => void>([() => readerEvents.preferencesChanged()]);
  let scalePreview: { owner: string; uiScale: number } | undefined;
  /**
   * A scale preview lasts while its owner's settings page holds its event socket open: the socket names the owner,
   * and its close ends the preview, whether the page closed, crashed or lost its connection. No timer renews it.
   */
  const previewOwners = new WeakMap<ReaderSocket, string>();
  const previewSockets = new Map<string, number>();
  function previewSocketOpened(data: ReaderSocket) {
    const owner = previewOwners.get(data);
    if (owner) previewSockets.set(owner, (previewSockets.get(owner) ?? 0) + 1);
  }
  function previewSocketClosed(data: ReaderSocket) {
    const owner = previewOwners.get(data);
    if (!owner) return;
    const open = (previewSockets.get(owner) ?? 1) - 1;
    if (open > 0) { previewSockets.set(owner, open); return; }
    previewSockets.delete(owner);
    if (scalePreview?.owner !== owner) return;
    scalePreview = undefined;
    void broadcastPreferences();
  }
  const displayPreferences = (base: AppPreferences) => ({ ...base, committedUiScale: base.uiScale ?? 1, ...(scalePreview ? { uiScale: scalePreview.uiScale } : {}) });
  const broadcastPreferences = () => {
    const operation = preferenceWrites.then(async () => {
      const value = await preferences();
      for (const subscriber of themeSubscribers) subscriber(value);
    });
    preferenceWrites = operation.catch(() => {});
    return operation;
  };
  function validateAppearance(base: AppPreferences, body: Record<string, unknown>) {
    try { return updatePreferences(base, { uiScale: body.uiScale, railWidth: body.railWidth, folioWidth: body.folioWidth, noteTextSize: body.noteTextSize, defaultDocumentZoom: body.defaultDocumentZoom }); }
    catch (cause) { throw invalidRequest((cause as Error).message); }
  }
  /** Whether the preview now shows. A preview from an owner with no open socket is not shown: nothing would end it. */
  function previewScale(body: Record<string, unknown>): boolean {
    if (typeof body.owner !== 'string' || body.owner.length > 100 || !body.owner) throw invalidRequest('Preview owner required');
    if (body.uiScale === null) {
      if (scalePreview?.owner !== body.owner) return false;
      scalePreview = undefined;
    } else {
      const checked = validateAppearance(preferencesFrom(null), { uiScale: body.uiScale });
      if (checked.uiScale === undefined) throw invalidRequest('Scale required');
      if (!previewSockets.has(body.owner)) return false;
      scalePreview = { owner: body.owner, uiScale: checked.uiScale };
    }
    void broadcastPreferences();
    return body.uiScale !== null;
  }
  function saveAppearance(body: Record<string, unknown>) {
    const operation = preferenceWrites.then(async () => {
      const value = validateAppearance(await preferences(), body);
      await writePreferences(value);
      if (scalePreview?.owner === body.owner) scalePreview = undefined;
      for (const subscriber of themeSubscribers) subscriber(value);
      return value;
    });
    preferenceWrites = operation.catch(() => {});
    return operation;
  }
  const hostThemes = new HostThemes(join(config.configDir, "host-themes.json"), () => {
    void preferences().then(value => { for (const subscriber of themeSubscribers) subscriber(value); });
  });
  const themeClient = (request: Request, target?: HostTarget) => {
    const id = cookieValue(request, "tether_paseo_theme");
    return target?.host === PASEO_HOST && isThemeClient(id) ? id : undefined;
  };
  // A reader in a Paseo plugin panel can't have its new-tab requests turned into tabs, so its launch marks the session.
  const launchTarget = (target: HostTarget | undefined, surface: string | null): HostTarget | undefined => {
    if (target?.host !== PASEO_HOST) return target;
    const { surface: _inherited, ...rest } = target;
    return surface === "panel" ? { ...rest, surface: "panel" } : rest;
  };
  const launchCookies = (cookie: string, target?: HostTarget, client?: string | null): Headers => {
    const headers = new Headers(cookie ? { "set-cookie": cookie } : undefined);
    if (target?.host === PASEO_HOST && isThemeClient(client)) headers.append("set-cookie", viewCookie("tether_paseo_theme", client, "/"));
    return headers;
  };
  const startedAt = now();
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let initialization: Promise<void> = Promise.resolve();
  let expiryAllowed = !options.background;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  let resolveReady!: () => void;
  let rejectReady!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  let readySettled = false;
  let pickerOpen = false;
  const settleReady = (cause?: unknown) => {
    if (readySettled) return;
    readySettled = true;
    if (cause === undefined) resolveReady(); else rejectReady(cause);
  };

  const originFor = (port: number) => `http://${LOOPBACK}:${port}`;
  let daemon!: TetherDaemon;

  /** A ticket expires when it is presented, and an unused one when another is issued. */
  function dropExpired(pending: Map<string, { expiresAt: number }>): void {
    const current = now();
    for (const [ticket, { expiresAt }] of pending) if (expiresAt <= current) pending.delete(ticket);
  }

  /** Without the account check, a one-use ticket whose redemption sets the view's cookie. */
  function mintTicket(documentId: string, target?: HostTarget, resumeId?: string): ViewLaunch {
    const ticket = randomToken();
    const expiresAt = now() + ticketMs;
    dropExpired(tickets);
    tickets.set(ticket, { documentId, expiresAt, target, resumeId });
    return { ticket, expiresAt, url: `${daemon.origin}/launch?ticket=${encodeURIComponent(ticket)}` };
  }

  /** A document view. Where the account check runs, the URL is the view itself and needs nothing else. */
  async function launchView(documentId: string, target?: HostTarget, resumeId?: string): Promise<ViewLaunch> {
    if (!checkedLocal) return mintTicket(documentId, target, resumeId);
    const view = await retainReader(documentId, launchTarget(target, null), resumeId);
    return { viewId: view.id, url: `${daemon.origin}${sessionRoutes(view.id).root}` };
  }

  /** Record a document view. It holds the document's ID; each request reads the path from the document's record. */
  async function retainReader(documentId: string, target?: HostTarget, resumeId?: string, cookie = ""): Promise<StoredView> {
    const id = resumeId ?? randomToken();
    const saved = resumeId ? views.get(id) : null;
    if (resumeId && !resumeMatches(resumeId, documentId)) throw invalidRequest("The saved view is no longer available.");
    if (privateStore.documentById(documentId)?.active) await recents.recordDocument(documentId, target);
    if (stopped) throw invalidRequest("Tether is stopping.");
    views.put({ id, kind: "document", documentId, verifier: cookie ? cookieVerifier(cookie) : "", createdAt: saved?.createdAt ?? now(), target: target ?? saved?.target });
    return views.get(id)!;
  }

  function discardView(launch: ViewLaunch): void {
    if (launch.viewId) daemon.revokeView(launch.viewId);
    else if (launch.ticket) tickets.delete(launch.ticket);
  }

  function retainFolio(target?: HostTarget, cookie = ""): StoredView {
    const id = randomToken();
    views.put({ id, kind: "folio", documentId: null, verifier: cookie ? cookieVerifier(cookie) : "", createdAt: now(), target });
    return views.get(id)!;
  }

  function discardLaunchTicket(ticket: string): boolean {
    return tickets.delete(ticket) || recentsTickets.delete(ticket);
  }

  function mintRecentsView(target?: HostTarget): ViewLaunch {
    if (checkedLocal) {
      const { id } = retainFolio(target);
      return { viewId: id, url: `${daemon.origin}/r/${id}/?instance=${encodeURIComponent(daemon.instanceId)}` };
    }
    const ticket = randomToken();
    const expiresAt = now() + ticketMs;
    dropExpired(recentsTickets);
    recentsTickets.set(ticket, { expiresAt, target });
    return { ticket, expiresAt, url: `${daemon.origin}/recents/launch?ticket=${encodeURIComponent(ticket)}` };
  }

  /**
   * Handoffs are host-neutral: any signed agent session can run the
   * copied command, and its own host decides delivery. The reader's host is reported, not guessed.
   */
  function agentPrompt(query: URLSearchParams, documentId: string, target?: HostTarget): Response {
    const roleId = query.get("agentId");
    const additional = query.get("add") === "1";
    if (additional && roleId) throw invalidRequest("Choose either takeover or adding another agent.");
    const subscription = roleId ? hostTurns.subscriptions().find(s => s.documentId === documentId && s.agentId === roleId) : undefined;
    if (roleId && !subscription) throw invalidRequest("This agent is not registered on the document.");
    if (!roleId && !additional && allTurnAgents(documentId).length) throw invalidRequest("This document already has an assigned agent.");
    const handoff = turnHandoffs.create({ documentId, kind: subscription ? "takeover" : "assign", ...(additional ? { additional: true } : {}),
      ...(subscription ? { roleId: subscription.agentId, expectedRecipient: subscription.recipientId ?? subscription.agentId } : {}) });
    return json({ prompt: turnAssignmentPrompt({ handoff: handoff.id, kind: handoff.kind, additional, prefix: profileCommandPrefix(config),
      executable: join(runtimeRoot(), "tether") }), host: readerHost(target) }, { headers: { "cache-control": "no-store" } });
  }

  async function folioRecord(reference: DocumentReference): Promise<PrivateDocumentRow> {
    if (typeof reference !== "string") {
      const record = privateStore.documentById(reference.documentId);
      if (!record) throw Object.assign(new Error("The document record no longer exists."), {code:"folio_entry_missing",status:404});
      return record;
    }
    let path = resolve(reference), record = privateStore.documentForPath(path);
    if (!record) {
      try {
        path = await realpath(path);
      } catch {
        try { path = join(await realpath(dirname(path)), basename(path)); } catch {}
      }
      record = privateStore.documentForPath(path);
    }
    if (!record) throw Object.assign(new Error("The path is not registered in Folio."), {code:"folio_entry_missing",status:403});
    return record;
  }
  function folioReferences(body: Record<string, unknown>): DocumentReference[] {
    if (body.documentIds !== undefined) {
      if (!Array.isArray(body.documentIds) || body.documentIds.length > 200 || !body.documentIds.every(id => typeof id === "string" && id.length > 0)) throw invalidRequest("Select no more than 200 document IDs.");
      return body.documentIds.map(documentId => ({documentId}));
    }
    if (body.documentId !== undefined) {
      if (typeof body.documentId !== "string" || !body.documentId) throw invalidRequest("A document ID is required.");
      return [{documentId:body.documentId}];
    }
    const paths = Array.isArray(body.paths) && body.paths.every(path => typeof path === "string") ? body.paths as string[] : typeof body.path === "string" ? [body.path] : [];
    if (paths.length > 200) throw invalidRequest("Select no more than 200 documents.");
    return paths;
  }
  function requireLocalMachine(machineId: string): void {
    if (machineId !== privateStore.localMachineId) throw Object.assign(new Error("This action is available only on the document's file machine."), {code:"local_file_required",status:409});
  }
  async function folioFile(reference: DocumentReference): Promise<string> {
    const record = await folioRecord(reference); requireLocalMachine(record.machine_id);
    return requireFolioFile(record.path);
  }

  async function folioOperation(action: string, body: Record<string, unknown>, target?: HostTarget, browser = false, signal?: AbortSignal): Promise<unknown> {
    const selected = folioReferences(body);
    if (action === "list") return folioPayload(await recents.folioSnapshot(body as ListFolioOptions, { signal, expire: expiryAllowed }));
    if (action === "sync") return recents.retryHostSync(target);
    if (browser) for (const reference of selected) await folioRecord(reference);
    if (action === "archive" || action === "clear-unpinned") {
      if ((await recents.getRetention()).mode === "immediate" && body.confirmed !== true) throw Object.assign(new Error("Confirm deleting the selected archived data."), { code: "confirmation_required" });
      return action === "archive" ? recents.archive(selected, target) : recents.clearUnpinned(target);
    }
    if (action === "restore") {
      return recents.restore(selected, target);
    }
    if (action === "pin" || action === "unpin") { return { updated: true, ...await recents.setPinned(selected, action === "pin" && body.pinned !== false) }; }
    if (action === "settings") {
      if (body.retention === undefined) return { retention: await recents.getRetention() };
      if (body.confirmed !== true) throw Object.assign(new Error("Confirm the archive retention change."), { code: "confirmation_required" });
      return recents.setRetention(body.retention as FolioRetention, target);
    }
    if (action === "remove-entry") return recents.delete(selected,target,true);
    if (action === "reveal" || action === "default" || action === "trash") {
      if (!selected[0]) throw invalidRequest("A Folio document is required.");
      const path = await folioFile(selected[0]);
      if (action === "reveal") { if (!hostAdapter.revealFile) throw invalidRequest("Reveal is unavailable."); await hostAdapter.revealFile(path); }
      if (action === "default") await hostAdapter.openExternal(path);
      if (action === "trash") { if (body.confirmed !== true) throw invalidRequest("Confirm moving the file to Trash."); await trashFile(path); await recents.remove(path, target); }
      return { action, path };
    }
    if (action === "delete-conversation" || action === "start-fresh" || action === "delete") {
      if (body.confirmed !== true) throw Object.assign(new Error("Confirm deleting the selected conversations."), { code: "confirmation_required" });
      if (action === "delete") return recents.delete(selected, target);
      const records = await Promise.all(selected.map(reference => folioRecord(reference)));
      for (const record of records) { await service.deleteConversation({documentId:record.id}); }
      await recents.refresh();
      return { cleared: records.map(record => record.path), documentIds:records.map(record => record.id) };
    }
    if (action === "candidates") {
      if (!selected[0]) throw invalidRequest("A source document is required.");
      const record = await folioRecord(selected[0]); requireLocalMachine(record.machine_id);
      const candidates = await relinkCandidates({ path: record.path, body: privateStore.bodyRevisions.latest(record.id)?.body ?? null, registered: path => privateStore.documentForPath(path) !== null });
      return { documentId: record.id, path: record.path, candidates };
    }
    if (action === "locate") {
      if (!selected[0]) throw invalidRequest("A source document is required.");
      const existing = await folioRecord(selected[0]);
      const machineId = typeof body.machineId === "string" ? body.machineId : existing.machine_id;
      let destination = typeof body.target === "string" ? body.target : undefined;
      if (!destination && browser) {
        requireLocalMachine(machineId);
        if (!pickFiles) throw Object.assign(new Error("Locate file is unavailable in this host."), {code:"locate_unavailable"});
        destination = (await pickFiles())[0];
      }
      if (!destination) return {cancelled:true};
      await service.relink(existing.id,machineId,destination);
      await recents.refresh(); await recents.retryHostSync();
      const entry = (await recents.folioSnapshot({view:"all"})).files.find(file => file.id === existing.id)!;
      if (existing.machine_id === privateStore.localMachineId && machineId !== privateStore.localMachineId) views.forgetDocument(existing.id);
      return entry;
    }
    if (action === "export") {
      const documentIds: string[] = [];
      for (const reference of selected) {
        const record = await folioRecord(reference);
        if (record.machine_id === privateStore.localMachineId) await requireFolioFile(record.path);
        documentIds.push(record.id);
      }
      return service.exportReviews(documentIds);
    }
    if (action === "import") {
      const directory = browser ? await chooseImportDirectory() : typeof body.directory === "string" ? body.directory : null;
      if (!directory) return { cancelled: true };
      const result = await service.importReviewsResult(body.package, directory);
      const livePaths: string[] = [];
      for (const path of result.paths) if (privateStore.documentForPath(path) && await stat(path).then(info => info.isFile()).catch(() => false)) livePaths.push(path);
      try {
        const registration = livePaths.length ? await recents.recordMany(livePaths, target) : undefined;
        return { ...result, ...(registration ? { registration } : {}) };
      } catch (cause) {
        return { ...result, registration: { outcome: "outcome_unknown", code: "folio_registration_failed", message: cause instanceof Error ? cause.message : String(cause), retry: "Retry the same import to register committed files." } };
      }
    }
    if (action === "service") {
      if (body.action !== "restart" && body.action !== "quit") throw invalidRequest("Unknown service action.");
      if (body.action === "restart" && !options.restart) throw invalidRequest("Restart is unavailable in this embedded test service.");
      if (body.action === "restart") await turnRoutes.prepareRestart(instanceId);
      if (body.action === "quit") await markDeliberateStop();
      setTimeout(() => { void (body.action === "restart" ? options.restart!() : quit(true)).catch(() => {}); }, 250);
      return { restarting: body.action === "restart", quitting: body.action === "quit" };
    }
    throw invalidRequest("Unknown Folio action.");
  }

  /** Update status reaches every open reader and Folio over its socket; a view that connects runs the check, at most every six hours. */
  function broadcastUpdates(): void {
    void updates.status().then(status => readerEvents.updatesChanged(status), () => {});
  }
  /** Recents expire when the Folio or Recents are read; a background start expires nothing until Tether is used. */
  async function expireRecents(): Promise<void> {
    if (expiryAllowed) await recents.expire().catch(() => {});
  }
  /** What a Folio shows of a snapshot: the files, and the service it came from. */
  function folioPayload(snapshot: object) {
    return { ...snapshot, instanceId, ...listenerNotice() };
  }
  function folioPreferences(value: ReturnType<typeof displayPreferences>) {
    return { ...folioTheme({ theme: value.theme, design: value.customThemes?.find(theme => theme.id === value.theme) }), uiScale: value.uiScale ?? 1, committedUiScale: value.committedUiScale, noteTextSize: value.noteTextSize ?? 16, defaultDocumentZoom: value.defaultDocumentZoom ?? 100 };
  }

  let releaseNotesOpening = false;
  async function updateRequest(request: Request, suffix: string, target?: HostTarget): Promise<Response | undefined> {
    const response = await updateAction(request, suffix, target);
    if (response && request.method === "POST") broadcastUpdates();
    return response;
  }
  async function updateAction(request: Request, suffix: string, target?: HostTarget): Promise<Response | undefined> {
      if (request.method === "POST" && suffix === "/api/updates/release-notes/open") {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        // Every open view sees the pending notes; only the first request opens them.
        if (releaseNotesOpening) return json({ opened: false });
        releaseNotesOpening = true;
        try {
          const notes = await releaseNotesDocument(config);
          if (!notes || !(await updates.status()).releaseNotesPending) return json({ opened: false });
          const document = await service.open(await seedReleaseNotes(config) ?? notes.path);
          const launch = await launchView(document.documentId, target);
          try { await hostAdapter.openView({ url: launch.url, path: document.path, documentId: document.documentId, machineId: document.machineId, kind: "document", focus: true, target }); }
          catch (cause) { discardView(launch); throw cause; }
          await writeUpdateState(config, { releaseNotesShown: notes.version });
          return json({ opened: true });
        } catch (cause) { return codedError(cause, "release_notes_failed", 409); }
        finally { releaseNotesOpening = false; }
      }
      if (request.method === "POST" && suffix === "/api/updates/setup-notice/dismiss") {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try { await dismissSetupNotice(config); return json({ dismissed: true }); }
        catch (cause) { return codedError(cause, "setup_notice_failed", 409); }
      }
      if (request.method === "POST" && ["/api/updates/install", "/api/updates/dismiss", "/api/updates/check"].includes(suffix)) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = await requestJson(request);
          if (suffix.endsWith("/check")) return json(await updates.status(true));
          if (suffix.endsWith("/install")) await updates.install(body.tag);
          else await updates.dismiss(body.tag);
          return json({ ok: true });
        } catch (cause) { return codedError(cause, "update_failed", 409); }
      }
    return undefined;
  }

  /** A request's view, looked up by its ID. Without the account check its cookie must match the stored verifier. */
  function viewFrom(request: Request, id: string, kind: StoredView["kind"]): StoredView | Response {
    const view = views.get(id);
    if (!view || view.kind !== kind) return error(VIEW_GONE.error.code, VIEW_GONE.error.message, VIEW_GONE.status);
    const cookie = cookieValue(request, kind === "document" ? "tether_session" : "tether_recents");
    if (!checkedLocal && !verifiesCookie(cookie, view.verifier)) return error("unauthorized", "A scoped browser view cookie is required.", 401);
    return view;
  }
  function documentView(request: Request, pathname: string): ReaderView | Response {
    const match = /^\/s\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!match) return error("invalid_session", "The browser view route is invalid.", 404);
    let id: string;
    try { id = decodeURIComponent(match[1]); } catch { return error("invalid_session", "The browser view route is invalid.", 404); }
    return viewFrom(request, id, "document") as ReaderView | Response;
  }
  function resumeMatches(id: string, documentId: string): boolean {
    return views.get(id)?.documentId === documentId;
  }
  /** The document's one record, read for this request. */
  function documentRecord(documentId: string): PrivateDocumentRow {
    const record = privateStore.documentById(documentId);
    if (!record) throw new DocumentNotFoundError("The document record no longer exists.");
    return record;
  }

  let preferenceWrites: Promise<unknown> = Promise.resolve();

  async function preferences(): Promise<AppPreferences> {
    try { return storedPreferencesFrom(JSON.parse(await readFile(config.preferencesPath, "utf8"))); } catch { return preferencesFrom(null); }
  }

  async function writePreferences(value: AppPreferences) {
    const { mkdir, writeFile, rename } = await import('node:fs/promises');
    await mkdir(dirname(config.preferencesPath), { recursive: true, mode: 0o700 });
    const temp = `${config.preferencesPath}.${crypto.randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await rename(temp, config.preferencesPath);
  }

  async function migrateInterfaceScale() {
    let raw: unknown;
    try { raw = JSON.parse(await readFile(config.preferencesPath, 'utf8')); }
    catch { return; } // Missing/corrupt preferences retain the normal default fallback.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as AppPreferences).interfaceScaleVersion === interfaceScale.version) return;
    await writePreferences({ ...raw, ...storedPreferencesFrom(raw) });
  }

  /** The document a control request names, by ID or by path; a path not yet known is registered. */
  /** The document each request body's operation opened, so an agent's call can be attributed to it. */
  const openedFor = new WeakMap<Record<string, unknown>, string>();
  async function controlDocument(body: Record<string, unknown>): Promise<OpenedDocument> {
    const options = { restoreArchived: body.restoreArchived === true };
    let opened: OpenedDocument;
    if (typeof body.documentId === "string") opened = await service.openById(body.documentId, options);
    else if (typeof body.path === "string" && body.path.trim()) opened = await service.openLocation(typeof body.machineId === "string" ? body.machineId : privateStore.localMachineId, body.path, options);
    else throw invalidRequest("A document ID or machine-qualified Markdown path is required.");
    openedFor.set(body, opened.documentId);
    return opened;
  }
  async function withControlDocument<T>(body: Record<string, unknown>, operation: (document: OpenedDocument) => Promise<T>): Promise<T> {
    return operation(await controlDocument(body));
  }

  type AgentSignature = { id: string; created: boolean; note?: { agent?: string; news: string } };

  /**
   * Resolve the signing agent for an agent verb into `body.actor`: the role its session (`agent`)
   * holds, or an ID Tether issues when it can't tell. `name` counts on the agent's first call; an
   * agent without one signs under a placeholder and is asked for one.
   */
  function signAgent(body: Record<string, unknown>): AgentSignature {
    const requested = typeof body.name === "string" ? body.name.trim() : "";
    if (isHumanId(requested)) { body.actor = HUMAN_ID; return { id: HUMAN_ID, created: false }; }
    const session = body.agent === undefined ? undefined : validAgentId(body.agent);
    const id = session ? privateStore.identities.signingId(session) : privateStore.identities.issue();
    const claim = privateStore.identities.claim(id, requested || undefined, now());
    body.actor = id;
    const news = [
      ...session ? [] : [ISSUED_AGENT],
      ...claim.identity.unnamed ? [nameYourself(claim.identity.name)] : claim.nameKept ? [renamedByHuman(claim.identity.name)] : [],
    ];
    return { id, created: claim.created, ...news.length ? { note: { ...session ? {} : { agent: id }, news: news.join(" ") } } : {} };
  }

  /** Run an agent verb signed by its identity; an identity created for a failed call is discarded. Its news joins the result's. */
  async function signed<T>(body: Record<string, unknown>, operation: () => Promise<T>): Promise<T> {
    const signature = signAgent(body);
    let result: T;
    try { result = await operation(); }
    catch (cause) { if (signature.created) privateStore.identities.discard(signature.id); throw cause; }
    if (!signature.note || !result || typeof result !== "object" || Array.isArray(result)) return result;
    const value = result as Record<string, unknown>;
    return { ...value, ...signature.note, news: [value.news, signature.note.news].filter(Boolean).join(" ") } as T;
  }

  const turnIdentifier = (value: unknown, name: string) => {
    if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/.test(value)) throw invalidRequest(`A valid ${name} is required.`);
    return value;
  };
  const allTurnAgents = (documentId: string) => hostTurns.agents(documentId);
  /**
   * The Paseo agents that have documents, archived ones included, each with the role its Go menu shows: the one on its most
   * recently opened document. The plugin's wait carries it, so a chat shows or hides its Go menu without listing the Folio.
   * Registrations, documents and names all change the Folio version, so it is recomputed only then.
   */
  let paseoAgentsCache: { key: string; value: Record<string, { agentId: string; receiverId: string; name: string; icon: string | null; colorSlot: number | null }> } | undefined;
  const paseoGoAgents = () => {
    const key = JSON.stringify([pullQueue.status(PASEO_HOST).folio, privateStore.identities.revision()]);
    if (paseoAgentsCache?.key === key) return paseoAgentsCache.value;
    const opened = new Map((privateStore.db.query("SELECT id, opened_at FROM documents").all() as Array<{ id: string; opened_at: number }>).map(row => [row.id, row.opened_at]));
    const roles = new Map<string, { agentId: string; openedAt: number }>();
    for (const s of hostTurns.subscriptions()) {
      const receiverId = privateStore.identities.receiver(s.agentId), openedAt = opened.get(s.documentId) ?? 0;
      if (receiverId.startsWith("paseo:") && (roles.get(receiverId)?.openedAt ?? -1) < openedAt) roles.set(receiverId, { agentId: s.agentId, openedAt });
    }
    const receivers = [...roles.keys()], identities = receivers.length ? privateStore.identities.resolve(receivers.map(id => roles.get(id)!.agentId), now()) : [];
    const value = Object.fromEntries(receivers.map((receiverId, index) => [receiverId, { agentId: roles.get(receiverId)!.agentId, receiverId, name: identities[index]!.name, icon: identities[index]!.icon, colorSlot: identities[index]!.colorSlot }]));
    paseoAgentsCache = { key, value };
    return value;
  };
  const agentChatReceiver = (documentId: string, roleId: string, hostId?: string) => {
    const subscription = hostTurns.subscriptions().find(s => s.documentId === documentId && s.agentId === roleId && s.owner === "local");
    const receiver = privateStore.identities.receiver(roleId);
    if (!subscription || !receiver.startsWith("paseo:") || (subscription.recipientId ?? subscription.agentId) !== receiver || hostId && subscription.hostId !== hostId) return null;
    return { agentId: receiver.slice(6), hostId: subscription.hostId };
  };
  /**
   * A press, carrying the agent's review: every new note with its passage, as `review`
   * returns it, with no size limit. A document that can't be read is no reason to refuse the press;
   * the Go then carries no review and the agent reads it itself. The review counts as shown once
   * the Go arrives (`goProgress`), in the order it was taken. The human's `request`, a note on the
   * whole document for this turn, is the review's first field; with nothing new, the review is the request alone.
   * A request the agent hasn't received, from a Go that failed or that this press replaces, comes too, first:
   * `request` is then the list of notes in the order written.
   */
  const hostPress = async (documentId: string, agentId: string, operationId: string, request?: string) => {
    const carried = await readSource({ documentId }, (document, source) => {
      const { result, through, revision } = agentReads.review(document, source, { actor: agentId, whole: true });
      // The document's title, as the Folio shows it, goes with the Go, so a chat can name it without listing documents.
      return { result: result as Record<string, unknown>, seen: { through, bodyRevision: revision, order: privateStore.observationOrder() }, title: markdownTitle(source) ?? undefined };
    }).catch(() => undefined);
    let review: Record<string, unknown> | undefined = carried?.result;
    const owed = hostTurns.undelivered(documentId, agentId), requests = [...owed.notes, ...(request ? [request] : [])];
    if (requests.length) {
      const { threads, ...rest } = review ?? {};
      review = { request: requests.length === 1 ? requests[0] : requests, ...rest, ...(Array.isArray(threads) && threads.length ? { threads } : {}) };
    }
    return turnRoutes.request(documentId, agentId, operationId, review && JSON.stringify(review), carried?.seen, privateStore.identities.find(agentId)?.name, owed.signalIds, carried?.title);
  };
  /**
   * A Go that arrived shows its agent the review it carried; when its turn finishes, Tether
   * acknowledges that review for the agent. A Go whose route carried no review leaves both to the agent.
   */
  function goProgress(signal: HostSignal): void {
    if (!signal.seen) return;
    const document = { documentId: signal.documentId };
    try {
      const { cursor } = privateStore.observe(document, signal.agentId, signal.seen.through, signal.seen.bodyRevision, now(), { order: signal.seen.order, cursor: `r-go-${signal.signalId}` });
      if (signal.state === "completed") privateStore.acknowledge(document, signal.agentId, signal.agentId, cursor, now());
    } catch (cause) {
      // The agent already acknowledged a later review, or the document is gone: nothing to record.
      if (!(cause instanceof PrivateStoreConflictError || cause instanceof PrivateStoreDocumentNotFoundError)) throw cause;
    }
  }
  /**
   * Give an agent session that adds a document its Go button there. The session's existing role
   * (name, icon, color) is kept; a new role takes `name`, or is unnamed until the agent names itself.
   * Other agents' buttons stay as they are. The host is the caller's when it says (the CLI), else
   * the Paseo host that lists the session, or the session's cmux surface or terminal. An agent
   * without a session is told the wait that registers it.
   */
  async function agentGo(path: string, caller: Record<string, unknown>): Promise<AgentGo> {
    const refuse = (message: string): AgentGo => ({ path, registered: false, message });
    try {
      const recipientId = validAgentId(caller.agent);
      // An agent with no session Tether can reach gets its Go button on its first wait, as itself.
      if (!isSessionIdentity(recipientId)) return { path, registered: false, wait: waitInstruction(path, recipientId) };
      const paseo = recipientId.startsWith("paseo:");
      const hostId = typeof caller.hostId === "string" ? caller.hostId : paseo ? hostTurns.hostOf("local", recipientId) : await turnRoutes.sessionHost(recipientId);
      if (!hostId || (paseo ? isLocalHost(hostId) : !isLocalHost(hostId))) return refuse(paseo ? "Tether couldn't find your Paseo host. Reload Paseo's Tether plugin, then add the document again." : "Tether couldn't tell where your session runs.");
      if (paseo) turnIdentifier(hostId, "Paseo daemon ID");
      if (!hostTurns.connected("local", hostId)) return refuse(paseo ? "Paseo's Tether plugin isn't connected. Reload it, then add the document again." : "Tether's local Go delivery isn't running. Add the document again.");
      return await withControlDocument({ path }, async grant => {
        const roleId = privateStore.identities.signingId(recipientId);
        const name = typeof caller.name === "string" && caller.name.trim() ? caller.name : undefined;
        const changed = privateStore.db.transaction((): boolean => {
          privateStore.identities.claim(roleId, name, now());
          if (allTurnAgents(grant.documentId).some(agent => agent.agentId === roleId)) return false;
          hostTurns.register({ documentId: grant.documentId!, machineId: grant.machineId!, path: grant.path, agentId: roleId, recipientId, hostId, owner: "local" });
          return true;
        }).immediate();
        if (changed) await bodyAttribution.sync();
        await reviewedAsAdded(grant.documentId, roleId);
        await localTurns.drive();
        const identity = privateStore.identities.resolve([roleId], now())[0]!;
        const { mode, instruction } = await deliveryReport(hostId, recipientId, grant.path);
        return { path: grant.path, registered: true, changed, name: identity.name, delivery: mode, ...(identity.unnamed ? { unnamed: true } : {}), ...(changed && instruction ? { wait: instruction } : {}) };
      });
    } catch (cause) {
      return refuse(diagnosticText(cause instanceof Error ? cause.message : String(cause)));
    }
  }
  /** A document counts as reviewed by the agent that adds it, as of the add: its body, not its threads. */
  async function reviewedAsAdded(documentId: string, agentId: string): Promise<void> {
    const revision = bodyRevision(await service.source(documentId));
    privateStore.bodyRevisions.publish(documentId, revision);
    privateStore.reviewedBody({ documentId }, agentId, revision, now());
  }
  /**
   * The host that delivers to a signed agent session: its Paseo daemon, or one Tether drives
   * itself (local push or terminal pull). Never inferred as Paseo for another runtime.
   */
  function recipientHost(recipientId: string, hostId: unknown): string {
    if (!isSessionIdentity(recipientId)) throw invalidRequest(sessionRequirements.assignment);
    if (recipientId.startsWith("paseo:")) {
      if (isLocalHost(hostId)) throw invalidRequest("A Paseo session receives Go through its Paseo daemon.");
      return turnIdentifier(hostId, "Paseo daemon ID");
    }
    if (!isLocalHost(hostId)) throw invalidRequest("Tether could not identify this agent session's host. Run the command from the agent session itself.");
    return hostId;
  }
  const deliveryReport = turnRoutes.report;

  /**
   * `join`: the calling session takes the Go button a copied handoff offers, on an empty slot
   * (assign) or another session's role (takeover). Running it again returns the same.
   */
  async function joinRole(body: Record<string, unknown>) {
    const handoff = turnHandoffs.read(body.handoff);
    if (typeof body.agent !== "string") throw invalidRequest(sessionRequirements.assignment);
    const recipientId = validAgentId(body.agent), hostId = recipientHost(recipientId, body.hostId);
    return withControlDocument({ documentId: handoff.documentId }, async grant => {
      const receipt = privateStore.db.transaction(() => {
        // Re-read after awaits: concurrent invocations may have completed this handoff.
        const current = turnHandoffs.read(handoff.id);
        if (current.receipt) {
          const r = current.receipt;
          if (r.recipientId !== recipientId || r.hostId !== hostId || r.owner !== "local") throw handoffFailure("handoff_used", "Another session used this handoff. Copy a fresh prompt from the document's Go menu.");
          const subscription = hostTurns.subscriptions().find(s => s.documentId === handoff.documentId && s.agentId === r.roleId);
          if (!subscription || (subscription.recipientId ?? subscription.agentId) !== recipientId || subscription.owner !== "local" || subscription.hostId !== hostId)
            throw handoffFailure("agent_role_changed", "This Go button has changed hands since. Copy a fresh prompt from the document's Go menu.");
          return r;
        }
        if (!hostTurns.connected("local", hostId)) throw handoffFailure("turn_host_unavailable", isLocalHost(hostId) ? "Tether's local Go delivery isn't running. Run join again." : "Paseo's Tether plugin isn't connected. Reload the plugin, then run join again.");
        let roleId: string;
        if (handoff.kind === "takeover") {
          roleId = validAgentId(handoff.roleId);
          if (!hostTurns.subscriptions().some(s => s.documentId === grant.documentId && s.agentId === roleId)) throw handoffFailure("agent_role_changed", "This role is no longer on the document. Copy a fresh prompt from the document's Go menu.");
          if (hostTurns.subscriptions().some(s => s.agentId !== roleId && (s.recipientId ?? s.agentId) === recipientId)) throw handoffFailure("turn_conflict", "This session already has another role. Run join from a separate session.");
          privateStore.identities.takeOver(roleId, recipientId, validAgentId(handoff.expectedRecipient), now());
          hostTurns.takeOver(roleId, recipientId, hostId, "local", handoff.expectedRecipient!);
        } else {
          if (!handoff.additional && allTurnAgents(grant.documentId).length) throw handoffFailure("turn_slot_filled", "This document already has an agent. Copy a takeover or add-agent prompt from its Go menu.");
          roleId = privateStore.identities.signingId(recipientId);
          if (handoff.additional && allTurnAgents(grant.documentId).some(s => s.agentId === roleId)) throw handoffFailure("agent_already_registered", "This session already has a Go button here. Paste the prompt into a different agent session.");
          privateStore.identities.claim(roleId, undefined, now());
          hostTurns.register({ documentId: grant.documentId!, machineId: grant.machineId!, path: grant.path, agentId: roleId, recipientId, hostId, owner: "local" });
        }
        const applied = { roleId, recipientId, hostId, owner: "local" };
        turnHandoffs.complete(current, applied);
        return applied;
      }).immediate();
      const identity = privateStore.identities.resolve([receipt.roleId], now())[0]!;
      const delivery = await deliveryReport(receipt.hostId, recipientId, grant.path);
      await bodyAttribution.sync();
      // The role is applied; a review that can't be read now is the agent's to fetch.
      const review = await service.source(grant.documentId).then(source => agentReads.shownReview({ documentId: grant.documentId }, source, { actor: receipt.roleId, whole: true }), () => undefined);
      return { news: joinNews(handoff.kind, identity, grant.path, delivery.instruction, review !== undefined), ...(review ? { review } : {}), role: identity.id, hostId: receipt.hostId, delivery: delivery.mode };
    });
  }

  async function turnOperation(operation: string, body: Record<string, unknown>, canSend = false): Promise<unknown> {
    if (operation === "adapter") {
      const hostId = turnIdentifier(body.hostId, "host ID");
      if (isLocalHost(hostId)) throw invalidRequest("Tether delivers to this host itself.");
      if (body.action === "lease") {
        const lease = hostTurns.lease("local", hostId, turnIdentifier(body.instance, "adapter instance"));
        return lease;
      }
      if (body.action === "document-menu") {
        const input = body.input as Record<string, unknown>;
        if (!input || !goDocumentActions.some(action => action === input.action)) throw invalidRequest("Unknown document menu action.");
        if (typeof input.documentId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.documentId)) throw invalidRequest("A document ID is required.");
        const document = await folioRecord({ documentId: input.documentId });
        const target = { host: PASEO_HOST, hostId, workspaceId: turnIdentifier(input.workspaceId, "workspace") };
        const action = String(input.action);
        if (action === "copy-path") return { copiedPath: formatMachinePath(document.path, privateStore.machines.get(document.machine_id)) };
        if (action === "archive" && (await recents.getRetention()).mode === "immediate" && input.confirmed !== true) return { confirmationRequired: true };
        // Construct the payload: client paths, targets, batches and unrelated options never cross this boundary.
        await folioOperation(action, { documentId: document.id, ...(input.confirmed === true ? { confirmed: true } : {}) }, target, true);
        return {};
      }
      if (body.action === "agent-menu") {
        const input = body.input as Record<string, unknown>;
        if (!input || typeof input.documentId !== "string") throw invalidRequest("A document is required.");
        const document = await folioRecord({ documentId: input.documentId });
        const target = { host: PASEO_HOST, hostId, workspaceId: turnIdentifier(input.workspaceId, "workspace") };
        if (input.action === "prompt") {
          const query = new URLSearchParams(input.additional === true ? { add: "1" } : { agentId: validAgentId(input.agentId) });
          return agentPrompt(query, document.id).json();
        }
        const route = { go: "/turn", remove: "/agent-remove", rename: "/identities/rename", reach: "/agent-reach", send: "/agent-reach", "chat-available": "/agent-chat", chat: "/agent-chat" }[String(input.action)];
        if (!route) throw invalidRequest("Unknown agent menu action.");
        if (input.action === "rename" && !allTurnAgents(document.id).some(a => a.agentId === input.agentId)) throw invalidRequest("This role is not registered on the document.");
        const get = input.action === "reach" || input.action === "chat-available";
        const payload = { ...input, id: input.agentId, roleId: input.agentId };
        const request = new Request(`http://localhost${route}${get && input.agentId ? `?roleId=${encodeURIComponent(String(input.agentId))}` : ""}`, { method: get ? "GET" : "POST", ...(get ? {} : { body: JSON.stringify(payload), headers: { "content-type": "application/json" } }) });
        const response = await agentRequest(request, route, document, target);
        if (!response) throw invalidRequest("Unknown agent menu action.");
        const result = await response.json();
        if (!response.ok) throw invalidRequest(result.error?.message ?? "Agent action failed.");
        return result;
      }
      if (body.action === "inventory") {
        const input = body.inventory as ReachInventory;
        if (!input || !Array.isArray(input.agents) || input.agents.length > 10000 || !Array.isArray(input.workspaces) || input.workspaces.length > 10000) throw invalidRequest("Invalid agent inventory.");
        const inventory: ReachInventory = {
          agents: input.agents.map(a => ({ id: validAgentId(a.id), name: String(a.name).slice(0, 256), canCreate: a.canCreate !== false, ...(a.workspaceId ? { workspaceId: turnIdentifier(a.workspaceId, "workspace") } : {}), ...(a.projectId ? { projectId: turnIdentifier(a.projectId, "project") } : {}) })),
          workspaces: input.workspaces.map(w => ({ id: turnIdentifier(w.id, "workspace"), projectId: turnIdentifier(w.projectId, "project") })),
        };
        hostTurns.reportInventory("local", hostId, turnIdentifier(body.token, "lease token"), inventory);
        return { updated: true };
      }
      if (body.action === "created") return hostTurns.created("local", hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"), validAgentId(body.agentId));
      if (body.action === "release") { hostTurns.release("local", hostId, turnIdentifier(body.token, "lease token")); return { released: true }; }
      if (body.action === "archived") {
        // An archived Paseo agent's name is free at once. A session whose role was taken over frees nothing: the role is another session's now.
        hostTurns.checkLease("local", hostId, turnIdentifier(body.token, "lease token"));
        const sessionId = validAgentId(body.agentId);
        if (!sessionId.startsWith("paseo:")) throw invalidRequest("Only a Paseo agent is archived through its adapter.");
        let identityId: string;
        try { identityId = privateStore.identities.signingId(sessionId); } catch { return { released: false }; }
        privateStore.identities.release(identityId);
        return { released: true };
      }
      if (body.action === "availability") {
        const token = turnIdentifier(body.token, "lease token"), agentId = validAgentId(body.agentId);
        hostTurns.availability("local", hostId, token, agentId, typeof body.reason === "string" ? body.reason.slice(0, 400) : undefined);
        if (typeof body.running === "boolean") hostTurns.activity("local", hostId, token, agentId, body.running, typeof body.error === "string" ? { error: body.error } : {});
        return { updated: true };
      }
      if (body.action === "verify") {
        hostTurns.verify("local", hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"));
        return { verified: true };
      }
      if (!["claim", "requeue", "sent", "accepted", "completed", "failed"].includes(String(body.action))) throw invalidRequest("Invalid host receipt action.");
      const signal = hostTurns.update("local", hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"), body.action as "claim" | "requeue" | "sent" | "accepted" | "completed" | "failed", { position: body.position, reason: typeof body.reason === "string" ? body.reason : undefined });
      await bodyAttribution.sync();
      const scope = { host: signal.hostId, agent: (signal.recipientId ?? signal.agentId).slice(6) };
      const submission = chatStore.operate({ ...scope, operation: { kind: "read" } }).submission;
      if (submission?.id === signal.signalId) {
        if (body.action === "requeue") chatStore.requeued(scope.host, scope.agent, signal.signalId);
        if (body.action === "claim") chatStore.operate({ ...scope, operation: { kind: "dispatch", id: signal.signalId, messageId: signal.signalId, text: signal.text, options: { messageId: signal.signalId, activeTurnBehavior: "steer" } } });
        if (body.action === "accepted") chatStore.operate({ ...scope, operation: { kind: "accepted", id: signal.signalId, messageId: signal.signalId } });
      }
      return signal;
    }
    return withControlDocument(body, async grant => {
      if (operation === "status") return { agents: allTurnAgents(grant.documentId), availableIcons: privateStore.identities.availableIcons(now()), identityRevision: privateStore.identities.revision() };
      const agentId = validAgentId(body.agentId);
      if (operation === "send") {
        if (!canSend) throw Object.assign(new Error("Only a human reader or explicitly authorized CLI may start a turn."), { status: 403, code: "human_action_required" });
        return pressGo(grant.documentId, agentId, crypto.randomUUID());
      }
      if (operation === "cancel") {
        if (!canSend) throw Object.assign(new Error("Cancelling a queued turn requires the reader or an authorized CLI."), { status: 403, code: "human_action_required" });
        return cancelGo(grant.documentId, agentId, turnIdentifier(body.signalId, "signal ID"));
      }
      throw invalidRequest("Unknown turn operation.");
    });
  }

  /**
   * The agent verbs: `POST /control/<verb>`, whose body is the tool's arguments; the CLI and the
   * agent tools both come here. Folio routes serve the human's CLI commands.
   */
  async function operationDispatch(pathname: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const item = verbRoute(pathname);
    if (item) return verbOperation(item, body, signal);
    try {
      validateControlInput(body, pathname);
      if (!pathname.startsWith("/control/folio/")) throw invalidRequest("Control endpoint not found.");
      return await folioOperation(pathname.slice("/control/folio/".length), body, hostTarget(body.target), false, signal);
    } catch (cause) {
      if (!cause || typeof cause !== "object") throw cause;
      const failure = cause as { status?: unknown; details?: unknown };
      failure.details = withErrorFacts(typeof failure.status === "number" ? failure.status : 500, failure.details);
      throw cause;
    }
  }

  /** Route-only fields: paging for tests, and the host the CLI found for its session. */
  const routeFields: Record<string, readonly string[]> = { review: ["limit", "maxBytes"], thread: ["limit", "maxBytes", "beforeSequence"], add: ["hostId"], join: ["hostId"] };
  /** Verbs signed by the caller's identity; the others read `agent` themselves, or need none. */
  const signedVerbs = new Set(["review", "thread", "reply", "note", "acknowledge", "wait"]);
  async function verbOperation(item: Verb, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    checkArguments(item, body, routeFields[item.name]);
    validateControlInput(body, `/control/${item.name}`);
    if (typeof body.doc === "string") Object.assign(body, docReference(body.doc));
    const handler = verbHandlers[item.name]!;
    if (!signedVerbs.has(item.name)) return handler(body, signal);
    try { return await signed(body, () => handler(body, signal)); }
    finally { agentCalled(body); }
  }
  /** A signed agent's call on a document proves any Go it was sent there has arrived. */
  function agentCalled(body: Record<string, unknown>): void {
    const documentId = openedFor.get(body);
    if (documentId && typeof body.actor === "string" && !isHumanId(body.actor)) hostTurns.arrived(documentId, body.actor);
  }

  function readSource<T>(body: Record<string, unknown>, read: (document: { documentId: string }, source: string) => T): Promise<T> {
    return withControlDocument(body, async document => read({ documentId: document.documentId }, await service.source(document.documentId)));
  }

  /*
   * The operations a reader and an agent both perform, each implemented once. The reader's routes,
   * the control routes and so the CLI and the agent tools are encodings of these.
   */

  /**
   * A review event: note, reply, resolve, reopen, edit, delete, reanchor or acknowledge.
   * `acknowledgesThrough`, for an agent's reply, is how far it acknowledges its thread.
   */
  async function appendReview(documentId: string, body: Record<string, unknown>, action: string, acknowledgesThrough?: number): Promise<MutationDocumentSnapshot> {
    const type = action === "acknowledge" ? "ack" : action;
    const result = await service.appendEvent({
      documentId,
      expectedBodyRevision: expectedBodyRevision(body), evidenceData: body.evidenceData, currentVisualRevision: body.currentVisualRevision,
      event: selectEvent({ ...body, type, ...(type === "edit" || type === "reply" ? { body: textBody(body) } : {}) }, type),
      acknowledgesThrough,
      cursor: typeof body.cursor === "string" ? body.cursor : undefined,
      operationId: typeof body.operationId === "string" ? body.operationId : undefined,
      expectedThreadSequence: typeof body.expectedThreadSequence === "number" ? body.expectedThreadSequence : undefined,
      expectedLedgerRevision: typeof body.expectedLedgerRevision === "string" ? body.expectedLedgerRevision : undefined,
    });
    await recents.refresh();
    return result;
  }

  /** Save a whole body. `baseline` is the text a reader would have saved with no edit, so an agent's diff leaves out what the save only respelled. */
  async function saveDocument(documentId: string, input: { body: string; expectedBodyRevision: string; expectedLocationVersion: number; authorId: string | null; baseline: string | null }) {
    await bodyAttribution.flush();
    return service.saveBody({ documentId, body: input.body, authorId: input.authorId, expectedBodyRevision: input.expectedBodyRevision, expectedLocationVersion: input.expectedLocationVersion, baseline: input.baseline });
  }

  /** Move a document's file; its record keeps its ID, so views, Go registrations and conversation follow. */
  async function moveDocument(documentId: string, target: string) {
    const record = documentRecord(documentId);
    requireLocalMachine(record.machine_id);
    const result = await service.move(record.path, target);
    await recents.refresh();
    return result;
  }

  /** A Go press from the reader or the human's CLI, with the human's request if they wrote one. A press is never refused. */
  async function pressGo(documentId: string, agentId: string, operationId: string, request?: string): Promise<{ signalId: string; agentId: string; [key: string]: unknown }> {
    const signal = await hostPress(documentId, agentId, operationId, request);
    return { signalId: signal.signalId, agentId, ...hostTurns.agents(documentId).find(s => s.agentId === agentId) };
  }

  /** A Go's request is held to a note's limit; a blank one is none. */
  function turnRequest(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || Buffer.byteLength(value) > INPUT_LIMITS.review) throw invalidRequest("A Go's request must be text within a note's byte limit.");
    return value.trim() ? value : undefined;
  }

  function cancelGo(documentId: string, agentId: string, signalId: string) {
    const signal = hostTurns.cancel(documentId, agentId, signalId);
    return { cancelled: true, signalId: signal.signalId };
  }

  type VerbBody = Record<string, any>;
  /** Each verb, after its arguments were checked and its caller signed into `actor`. A change returns its news (`news`, `messages`, `review`) and its details. */
  const verbHandlers: Record<string, (body: VerbBody, signal?: AbortSignal) => Promise<unknown>> = {
    review: body => readSource(body, (document, source) => {
      const review = agentReads.shownReview(document, source, { actor: body.actor, all: body.all, continuation: body.continuation, limit: body.limit, maxBytes: body.maxBytes });
      // A Go whose route carried no review leaves its request for the review's first page.
      const request = body.continuation ? undefined : hostTurns.request(document.documentId, body.actor);
      return request ? { request, ...review } : review;
    }),
    thread: body => withControlDocument(body, async ({ documentId }) => {
      const thread = agentReads.thread({ documentId }, await service.source(documentId), body.thread, { actor: body.actor, continuation: body.continuation, limit: body.limit, maxBytes: body.maxBytes, beforeSequence: body.beforeSequence });
      if (!thread.visual) return thread;
      // A note on an image or diagram: the picture with its region marked, a PNG in the private store.
      const image = await service.visual(documentId, body.thread).then(result => result.artifact, () => undefined);
      return image ? { ...thread, image } : thread;
    }),
    // The ledger refuses a reply to a missing thread in its own terms; the agent is told what lists the threads.
    reply: body => withControlDocument(body, async ({ documentId }) => {
      const document = { documentId }, actor = body.actor as string, threadId = body.thread as string;
      // The call itself proves any Go sent here arrived, so its review counts as shown.
      hostTurns.arrived(documentId, actor);
      if (body.body !== undefined && !isHumanId(actor) && agentReads.repeatedReply(document, actor, threadId, body.body, now() - REPEAT_WINDOW_MS)) return { news: REPEATED.reply, thread: threadId };
      if (body.reopen) await appendReview(documentId, { actor, threadId }, "reopen");
      let messages: unknown[] = [];
      if (body.body !== undefined) {
        const saved = await appendReview(documentId, { actor, threadId, body: body.body }, "reply", privateStore.shownThrough(document, actor, threadId));
        messages = agentReads.unseen(document, saved.mutation.appliedEventId!);
      }
      if (body.resolve) await appendReview(documentId, { actor, threadId }, "resolve");
      const done = replied(threadId, { body: body.body !== undefined, resolve: Boolean(body.resolve), reopen: Boolean(body.reopen) });
      return { thread: threadId, ...(messages.length ? { news: `${done} ${UNSEEN}`, messages } : { news: done }) };
    }).catch(cause => {
      throw cause instanceof AnnotationLedgerError && cause.code === "missing-thread" ? new AnnotationLedgerError("missing-thread", NO_SUCH_THREAD) : cause;
    }),
    note: body => withControlDocument(body, async ({ documentId }) => {
      const doc = await service.read(documentId), actor = body.actor as string;
      const anchor = anchorForQuote(doc.body, body.quote, doc.bodyRevision, { prefix: body.prefix, suffix: body.suffix });
      const repeat = !isHumanId(actor) && agentReads.repeatedNote({ documentId }, actor, anchor, body.body, doc.body, now() - REPEAT_WINDOW_MS);
      if (repeat) return { news: REPEATED.note(repeat), thread: repeat };
      const saved = await appendReview(documentId, { actor, body: body.body, anchor, expectedBodyRevision: doc.bodyRevision }, "note");
      return { news: noted(saved.mutation.appliedEventId!), thread: saved.mutation.appliedEventId };
    }),
    acknowledge: async body => {
      const { documentId } = await controlDocument(body);
      // A Go that arrived counts as the last review shown.
      hostTurns.arrived(documentId, body.actor);
      await appendReview(documentId, { actor: body.actor }, "acknowledge");
      return {};
    },
    add: body => addDocuments(Array.isArray(body.doc) ? body.doc : [body.doc], body),
    moved: async body => {
      const record = await folioRecord(typeof body.documentId === "string" ? { documentId: body.documentId } : body.path);
      requireLocalMachine(record.machine_id);
      if (!isAbsolute(body.to)) throw invalidRequest("to must be an absolute path.");
      await service.follow(record.id, body.to);
      await recents.refresh();
      return {};
    },
    leave: body => withControlDocument(body, async ({ documentId }) => {
      if (typeof body.agent !== "string") throw invalidRequest("Tether can't tell which agent you are. Pass the agent ID it issued you as agent.");
      const { removed } = await unregisterAgent(documentId, privateStore.identities.signingId(validAgentId(body.agent)));
      return removed ? {} : { news: "You had no Go button on this document." };
    }),
    join: body => joinRole(body),
    wait: (body, signal) => waitForGo(body, signal),
  };

  /** Agents told `EDIT_DIRECTLY` since the service started: an agent hears it on its first add, whether or not it got a Go button. */
  const toldEditDirectly = new Set<string>();
  /**
   * `add`: each document joins the Folio, an archived one restored, and an agent session that adds
   * it gets its Go button there. A document counts as reviewed by that agent as of the add.
   */
  async function addDocuments(docs: string[], body: VerbBody) {
    const paths: string[] = [], archived: Array<{ documentId: string }> = [];
    let fresh = false;
    for (const doc of docs) {
      const reference = docReference(doc);
      const record = await folioRecord("documentId" in reference ? reference : reference.path).catch(cause => {
        if ("documentId" in reference) throw cause;
        return undefined;
      });
      if (record) requireLocalMachine(record.machine_id);
      if (record && !record.active) archived.push({ documentId: record.id });
      if (!record) fresh = true;
      paths.push(record?.path ?? resolve((reference as { path: string }).path));
    }
    if (archived.length) await recents.restore(archived);
    const recorded = await recents.recordMany(paths), added = recorded.added.map(entry => entry.path);
    const goes: AgentGo[] = [];
    if (typeof body.agent === "string") for (const path of added) goes.push(await agentGo(path, body));
    const failed = goes.filter(go => !go.registered && !go.wait), registered = goes.filter(go => go.registered);
    // Without an agent ID there is no one to remember, so a fresh document says it.
    let firstAdd = fresh;
    if (typeof body.agent === "string") { firstAdd = !toldEditDirectly.has(body.agent); toldEditDirectly.add(body.agent); }
    const news = [
      ...(firstAdd ? [EDIT_DIRECTLY] : []),
      ...failed.map(go => `No Go button on ${go.path}: ${go.message}`),
      ...goes.flatMap(go => go.wait ? [go.wait] : []),
      ...registered.some(go => go.unnamed) ? [nameYourself(registered.find(go => go.unnamed)!.name!)] : [],
      ...recorded.hostSyncStatus === "failed" ? [SHORTCUTS_NOT_UPDATED] : [],
    ];
    return { ...(news.length ? { news: news.join(" ") } : {}), added, ...(goes.length ? { go: goes } : {}) };
  }

  /** `wait`: hold until the human presses this agent's Go on the document, or `timeout` seconds pass (at most 25). */
  async function waitForGo(body: VerbBody, signal?: AbortSignal) {
    const timeoutMs = Math.min(Math.max(Number(body.timeout ?? 0), 0), 25) * 1000;
    const agentId = body.actor as string, recipientId = typeof body.agent === "string" ? validAgentId(body.agent) : agentId;
    if (isHumanId(agentId)) throw invalidRequest("The human reader doesn't wait for Go.");
    const { documentId } = await controlDocument(body);
    // Every wait pulls a durable registration. A session waits as its role's receiver; a process
    // with no agent session waits as itself, registered on its first wait.
    const registered = hostTurns.subscriptions().find(s => s.documentId === documentId && s.agentId === agentId);
    if (!registered) {
      const record = documentRecord(documentId);
      hostTurns.register({ documentId, machineId: record.machine_id, path: record.path, agentId, recipientId, hostId: LOCAL_HOSTS.terminal, owner: "local" });
      await bodyAttribution.sync();
    } else if ((registered.recipientId ?? registered.agentId) !== recipientId || !isLocalHost(registered.hostId)) {
      throw Object.assign(new Error("Go reaches you through your host, not tether wait. Stop waiting."), { code: "agent_role_changed", status: 409 });
    }
    const waited = await localTurns.pull({ documentId, roleId: agentId, recipientId, after: body.after, timeoutMs, abort: AbortSignal.any([signal ?? new AbortController().signal, turnLifetime.signal]) });
    await bodyAttribution.sync();
    return deliberateStop && !waited.turn ? { turn: null, stopped: true } : waited;
  }

  const imageAssets = new ImageAssets();

  async function unregisterAgent(documentId: string, agentId: string) {
    const removed = hostTurns.unregister(documentId, agentId, "local");
    await bodyAttribution.sync();
    return { removed };
  }

  async function agentRequest(request: Request, apiPath: string, document: { id: string; path: string }, target?: HostTarget): Promise<Response | undefined> {
    if (apiPath === "/agent-remove" && request.method === "POST") {
      const body = await requestJson(request);
      return json(await unregisterAgent(document.id, validAgentId(body.agentId)));
    }
    if (apiPath === "/agent-reach" && ["GET", "POST"].includes(request.method)) {
      const hostId = target?.host === PASEO_HOST ? target.hostId : undefined;
      const workspaceId = hostId ? target?.workspaceId : undefined;
      const inventory = hostId && workspaceId ? hostTurns.inventory("local", hostId) : undefined;
      const registrations = hostTurns.subscriptions().filter(s => s.owner === "local");
      const documentAgents = allTurnAgents(document.id);
      const names = new Map(privateStore.identities.resolve([...new Set([...registrations, ...documentAgents].map(s => s.agentId))], now()).map(i => [i.id, i.name]));
      const choices = agentChoices({ documentId: document.id, registrations, names, documentAgents, inventory, hostId, workspaceId });
      if (request.method === "GET") return json(choices, { headers: { "cache-control": "no-store" } });
      if (!hostId || !inventory || !workspaceId) throw invalidRequest("Agent delivery requires a connected Paseo workspace.");
      const body = await requestJson(request);
      const create = body.create === true;
      const agentId = create ? "paseo:new" : validAgentId(body.agentId);
      if (create ? !choices.create : !choices.groups.some(g => g.agents.some(a => a.id === agentId && !a.disabled))) throw invalidRequest("This agent is unavailable in this workspace.");
      const handoff = await agentPrompt(new URLSearchParams({ add: "1" }), document.id).json() as { prompt: string };
      const template = registrations.find(s => s.documentId === document.id && s.hostId === hostId && inventory.agents.some(a => a.id === (s.recipientId ?? s.agentId)));
      const signal = hostTurns.invite({ documentId: document.id, path: document.path, machineId: privateStore.localMachineId,
        agentId, hostId, owner: "local", operationId: turnIdentifier(body.operationId, "operation ID"), text: handoff.prompt,
        ...(create ? { create: { workspaceId, templateId: template ? template.recipientId ?? template.agentId : undefined } } : {}) });
      return json({ queued: true, signalId: signal.signalId });
    }
    if (apiPath === "/agent-chat" && (request.method === "GET" || request.method === "POST")) {
      const body = request.method === "POST" ? await requestJson(request) : Object.fromEntries(new URL(request.url).searchParams);
      const roleId = validAgentId(body.roleId);
      // An agent in a cmux terminal: «Go to agent chat» brings its surface to the front, through the bridge's cmux adapter.
      const cmuxRole = hostTurns.subscriptions().find(s => s.documentId === document.id && s.agentId === roleId && s.owner === "local" && s.hostId === LOCAL_HOSTS.cmux);
      if (cmuxRole) {
        const recipientId = cmuxRole.recipientId ?? cmuxRole.agentId;
        if (request.method === "GET") return json({ available: await localTurns.canFocus(recipientId) });
        await localTurns.focus(recipientId);
        return json({ focused: true });
      }
      const receiver = agentChatReceiver(document.id, roleId);
      const available = target?.host === PASEO_HOST && !!target.workspaceId && !!receiver && target.hostId === receiver.hostId && pullQueue.supportsAgentChat(PASEO_HOST, receiver.hostId);
      if (request.method === "GET") return json({ available });
      if (!available || !receiver) return error("agent_chat_unavailable", "This role's Paseo chat is unavailable in this view.", 409);
      const intent = pullQueue.enqueue(PASEO_HOST, { kind: "agent-chat", origin: "user", roleId, documentId: document.id, agentChatHost: receiver.hostId, target });
      return json({ queued: true, id: intent.id });
    }
    if (apiPath === "/turn" && request.method === "POST") {
      const body = await requestJson(request);
      const agentId = typeof body.agentId === "string" ? body.agentId : body.actor;
      if (typeof agentId !== "string" || !agentId.trim()) throw invalidRequest("A turn needs the agent's ID.");
      return json(await pressGo(document.id, agentId, body.operationId === undefined ? crypto.randomUUID() : turnIdentifier(body.operationId, "operation ID"), turnRequest(body.request)));
    }
    if (apiPath === "/turn-cancel" && request.method === "POST") {
      const body = await requestJson(request);
      return json(cancelGo(document.id, validAgentId(body.agentId), turnIdentifier(body.signalId, "signal ID")));
    }
    if (apiPath === "/identities/rename" && request.method === "POST") {
      const body = await requestJson(request);
      if (typeof body.id !== "string" || typeof body.name !== "string") throw invalidRequest("A rename needs the agent's ID and its new name.");
      const identity = privateStore.identities.rename(body.id, body.name, now());
      await recents.refresh();
      return json({ identity, identityRevision: privateStore.identities.revision() });
    }
    return undefined;
  }

  function folioOptions(target?: HostTarget): FolioPageOptions {
    return {
      stateKey: `tether.folio.view.v2:${JSON.stringify([config.profile, target?.workspaceId ? target.host : null, target?.workspaceId ?? null])}`,
      pageFind: hostAdapter.capabilities(target).pageFind,
      pickerAvailable: Boolean(pickFiles), locateFiles: Boolean(pickFiles), revealFiles: hostAdapter.capabilities(target).revealFile,
    };
  }

  /** What a reader resumes a review from: the version the human last read, and the changes he has marked seen since. */
  function reviewRecord(documentId: string) {
    const read = privateStore.bodyRevisions.lastRead(documentId);
    return { lastRead: read && { bodyRevision: read.revision, body: read.body }, marks: privateStore.bodyRevisions.marks(documentId) };
  }

  /** A reader view's API. The view holds only its document's ID; each request reads the document's record. */
  async function viewApi(request: Request, view: ReaderView, path: string): Promise<Response> {
    const documentId = view.documentId;
    const apiPath = path.replace(/^\/s\/[^/]+\/api/, "") || "/";
    const stateChanging = request.method !== "GET" && request.method !== "HEAD";
    if (stateChanging && !sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
    try {
      if (apiPath === "/folio-options" && request.method === "GET") return json({ ...folioOptions(view.target), embedded: view.target?.host === PASEO_HOST && view.target.surface === "panel", apiBase: "folio/api", settingsUrl: "folio/settings" });
      if (apiPath === "/bootstrap" && request.method === "GET") {
        const document = await service.read(documentId);
        privateStore.bodyRevisions.served(view.id, documentId, document.bodyRevision);
        const basePreferences = await preferences();
        return json({ protocol: PROTOCOL_VERSION, sessionId: view.id, draft: views.draft(view.id), tableLayouts: views.tableLayouts(view.id), scroll: views.position(view.id), zoom: views.zoom(view.id, basePreferences.defaultDocumentZoom ?? 100), document: { ...document, machine: privateStore.machines.get(document.machineId!) }, review: reviewRecord(documentId), drawer: views.drawer(view.id), directoryPicker: Boolean(pickMoveDirectory), capabilities: {...hostAdapter.capabilities(view.target),...(document.machineId !== privateStore.localMachineId ? {revealFile:false} : {})}, updateControls: true, preferences: displayPreferences(await hostThemes.preferences(themeClient(request, view.target), basePreferences)), actor: options.actor ?? "assistant" });
      }
      if (apiPath === "/machine" && request.method === "GET") return json({ machine: privateStore.machines.get(documentRecord(documentId).machine_id) });
      if (apiPath === "/revisions" && request.method === "GET") {
        const from = new URL(request.url).searchParams.get("from");
        if (!from || !/^sha256:[a-f0-9]{64}$/.test(from)) throw invalidRequest("A body revision is required.");
        await bodyAttribution.flush();
        return json(await service.revisionChain(documentId, from), { headers: { "cache-control": "no-store" } });
      }
      if (apiPath === "/seen" && request.method === "POST") {
        const body = await requestJson(request);
        if (body.focused !== true || body.visible !== true) return json({ saved: false });
        if (typeof body.bodyRevision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.bodyRevision) || !Number.isSafeInteger(body.threadSequence) || (body.threadSequence as number) < 0) throw invalidRequest("A seen marker needs a body revision and thread sequence.");
        const saved = await service.markSeen(documentId, { bodyRevision: body.bodyRevision, threadSequence: body.threadSequence as number });
        if (saved) await recents.refresh();
        return json({ saved });
      }
      if (apiPath === "/reviewed" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.bodyRevision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.bodyRevision)) throw invalidRequest("A body revision is required.");
        return json({ saved: privateStore.bodyRevisions.reviewed(documentId, body.bodyRevision) });
      }
      if (apiPath === "/review" && request.method === "GET") return json(reviewRecord(documentId), { headers: { "cache-control": "no-store" } });
      if (apiPath === "/review" && request.method === "PUT") {
        const body = await requestJson(request);
        if (typeof body.bodyRevision !== "string" || !Array.isArray(body.marks) || JSON.stringify(body.marks).length > 8_000_000) throw invalidRequest("Seen marks need the body revision they apply over and a list of marks.");
        if (!privateStore.bodyRevisions.saveMarks(documentId, body.bodyRevision, body.marks)) return error("review_moved", "The last read moved; these marks apply over an earlier one.", 409);
        return json({ saved: true });
      }
      if (apiPath === "/position" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.scroll !== "number" || !Number.isFinite(body.scroll) || body.scroll < 0) throw invalidRequest("Invalid reader position.");
        if (body.zoom !== undefined && (typeof body.zoom !== "number" || !Number.isFinite(body.zoom) || body.zoom < 75 || body.zoom > 175)) throw invalidRequest("Invalid reader zoom.");
        if (body.tableLayouts !== undefined && !validTableLayouts(body.tableLayouts)) throw invalidRequest("Invalid table layouts.");
        const drawer = body.drawer as { open?: unknown; scroll?: unknown; thread?: unknown } | undefined;
        if (drawer !== undefined && (typeof drawer !== "object" || drawer === null || typeof drawer.open !== "boolean" || typeof drawer.scroll !== "number" || !Number.isFinite(drawer.scroll) || drawer.scroll < 0
          || (drawer.thread !== null && (typeof drawer.thread !== "string" || drawer.thread.length > 200)))) throw invalidRequest("Invalid thread drawer.");
        views.savePosition(view.id, body.scroll, body.zoom as number | undefined);
        if (body.tableLayouts !== undefined) views.saveTableLayouts(view.id, body.tableLayouts);
        if (drawer !== undefined) views.saveDrawer(view.id, drawer as ViewDrawer);
        return json({ saved: true });
      }
      if (apiPath === "/draft" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.body !== "string" || body.body.length > 8_000_000 || typeof body.baseRevision !== "string" || (body.locationVersion !== null && !Number.isSafeInteger(body.locationVersion))) return error("invalid_request", "Invalid draft.", 400);
        // Null keeps a recovered draft's unknown provenance until its reader reloads the file.
        views.saveDraft(view.id, { body: body.body, baseRevision: body.baseRevision, locationVersion: body.locationVersion as number | null, scroll: typeof body.scroll === "number" && Number.isFinite(body.scroll) ? Math.max(0, body.scroll) : 0, updatedAt: now() });
        return json({ saved: true });
      }
      if (apiPath === "/draft" && request.method === "DELETE") { views.clearDraft(view.id); return json({ cleared: true }); }
      if (apiPath === "/export" && request.method === "POST") return json(await service.exportReviews([documentId]));
      if (apiPath === "/file" && request.method === "GET") {
        const value = await service.read(documentId);
        privateStore.bodyRevisions.served(view.id, documentId, value.bodyRevision);
        const etag = `"${value.bodyRevision}:${value.ledgerRevision}:${privateStore.acknowledgementRevision({ documentId })}"`;
        const headers = { etag, "cache-control": "no-store" };
        return request.headers.get("if-none-match") === etag ? new Response(null, { status: 304, headers }) : json(value, { headers });
      }
      if (apiPath === "/visual-source" && request.method === "GET") {
        await service.settled(documentId);
        return json({ revision: imageAssets.loadedRevision(documentId, new URL(request.url).searchParams.get("src") ?? "") ?? null });
      }
      if (apiPath === "/image" && request.method === "POST") {
        const locationVersion = Number(request.headers.get("x-tether-location-version"));
        if (!request.headers.has("x-tether-location-version") || !Number.isSafeInteger(locationVersion)) throw invalidRequest("An image upload names the location version the reader opened.");
        const upload = await readImageUpload(request);
        return json({ source: await service.uploadImage(documentId, upload, locationVersion) });
      }
      if (apiPath === "/image" && request.method === "GET") {
        const source = new URL(request.url).searchParams.get("src") ?? "";
        const asset = await service.image(documentId, source);
        imageAssets.record(documentId, source, asset.etag);
        return imageResponse(asset, request);
      }
      if (apiPath === "/file" && request.method === "PUT") {
        const body = await requestJson(request);
        const content = typeof body.content === "string" ? body.content : typeof body.body === "string" ? body.body : undefined;
        const expected = expectedBodyRevision(body);
        if (content === undefined || !expected || !Number.isSafeInteger(body.expectedLocationVersion)) return error("invalid_request", "A save needs the body, the body revision it was edited from and the location version it was aimed at.", 400);
        return json(await saveDocument(documentId, { body: content, expectedBodyRevision: expected, expectedLocationVersion: body.expectedLocationVersion as number, authorId: HUMAN_ID, baseline: typeof body.baseline === "string" ? body.baseline : null }));
      }
      if (apiPath === "/annotations" && request.method === "GET") {
        const actor = new URL(request.url).searchParams.get("actor") ?? options.actor ?? "assistant";
        return json(await service.pending(documentId, actor));
      }
      // Review events, through the one implementation the control routes use.
      const action = /^\/annotations\/(reply|resolve|reopen|edit|delete|reanchor)$/.exec(apiPath)?.[1];
      if (action && request.method === "POST") return json(await appendReview(documentId, await requestJson(request), action));
      if (apiPath === "/annotations" && request.method === "POST") {
        const body = await requestJson(request);
        if (body.type !== "note" && body.type !== "reanchor") throw invalidRequest("Post a note or a reanchor here.");
        return json(await appendReview(documentId, body, body.type));
      }
      if (apiPath === "/events" && request.method === "GET") {
        // A plain request lands here; the reader makes one to learn why its socket was refused. It carries nothing.
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return error("upgrade_required", "The reader's event stream is a WebSocket.", 426);
        // A WebSocket is not covered by CORS, so without this Origin check a page on another site could read
        // the stream. It never refuses the reader, whose browser always sends its own origin on the upgrade.
        if (request.headers.get("origin") !== daemon.origin) return error("origin_mismatch", "The reader's event stream must use the daemon origin.", 403);
        const data: ReaderSocket = { viewId: view.id, documentId, themeClient: themeClient(request, view.target) };
        if (bunServer.upgrade(request, { data })) return UPGRADED;
        return error("upgrade_required", "The reader's event stream is a WebSocket.", 426);
      }
      const agentResponse = await agentRequest(request, apiPath, documentRecord(documentId), view.target);
      if (agentResponse) return agentResponse;
      if (apiPath === "/turns" && request.method === "GET") return json({ agents: allTurnAgents(documentId), identityRevision: privateStore.identities.revision() });
      if (apiPath === "/turn-prompt" && request.method === "GET") {
        const query = new URL(request.url).searchParams;
        if (query.has('documentId') && query.get('documentId') !== documentId) return error('document_unauthorized', 'Use the document’s own reader or the Folio.', 403);
        return agentPrompt(query, documentId, view.target);
      }
      // Names, icons and colors for message authors and Go buttons; unknown IDs are registered on sight.
      if (apiPath === "/identities" && request.method === "GET") {
        const ids = [...new Set((new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean))];
        if (ids.length > 200 || ids.some(id => Buffer.byteLength(id) > INPUT_LIMITS.identifier)) throw invalidRequest("Request at most 200 identities.");
        return json({ identities: privateStore.identities.resolve(ids, now()), identityRevision: privateStore.identities.revision() }, { headers: { "cache-control": "no-store" } });
      }
      if (apiPath === "/release" && request.method === "POST") {
        const body = await requestJson(request);
        // A pagehide beacon also fires during reload, browser suspension and host-managed
        // webview transitions, so it never forgets the view.
        return json({ ok: true });
      }
      if (apiPath === "/link" && request.method === "POST") {
        const body = await requestJson(request);
        if (body.restoreArchived !== true || typeof body.target !== "string") throw invalidRequest("Confirm restoring the linked document.");
        const format = body.format === "markdown" ? "markdown" : "wikilink";
        const linked = await service.resolveLink(documentId,body.target,format,{restoreArchived:true});
        const ticket = await launchView(linked.documentId,view.target);
        return json({url:ticket.url + linkFragment(body.target,format)});
      }
      if (apiPath === "/link" && request.method === "GET") {
        // Opened by the reader as a new tab; the tab carries this view's cookie.
        const query = new URL(request.url).searchParams;
        const format = query.get("format") === "markdown" ? "markdown" : "wikilink";
        try {
          const target = query.get("target") ?? "";
          const linked = await service.resolveLink(documentId,target,format);
          const ticket = await launchView(linked.documentId,view.target);
          return new Response(null, { status: 302, headers: { location: ticket.url + linkFragment(query.get('target') ?? '', format), "cache-control": "no-store" } });
        } catch (cause) {
          if ((cause as {code?:string}).code === "restore_required") return archivedLinkPage(query.get("target") ?? "",format);
          return linkErrorPage(cause instanceof Error ? cause.message : String(cause));
        }
      }
      if (apiPath === "/web-link" && request.method === "POST") {
        const body = await requestJson(request);
        if (!hostAdapter.capabilities(view.target).hostOpensWebLinks) throw invalidRequest("This host opens web links itself.");
        let url: URL;
        try { url = new URL(String(body.url)); } catch { throw invalidRequest("A web link is required."); }
        if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidRequest("Only http and https links can be opened.");
        await hostAdapter.openExternal(url.href);
        return json({ opened: true });
      }
      if (apiPath === '/file/reveal' && request.method === 'POST') {
        const record = documentRecord(documentId);
        requireLocalMachine(record.machine_id);
        if (!hostAdapter.capabilities(view.target).revealFile || !hostAdapter.revealFile) throw invalidRequest('Revealing files is unavailable in this host.');
        // A file that is gone is shown by the nearest folder that still exists.
        await hostAdapter.revealFile(await nearestExisting(record.path));
        return json({ revealed: true });
      }
      if (apiPath === '/file/move' && request.method === 'POST') {
        requireLocalMachine(documentRecord(documentId).machine_id);
        const body = await requestJson(request);
        let target = body.target;
        if (body.pickDirectory === true) {
          if (!pickMoveDirectory) throw invalidRequest('The native directory picker is unavailable.');
          const directory = await pickMoveDirectory();
          if (!directory) return json({ cancelled: true });
          target = join(directory, basename(documentRecord(documentId).path));
        }
        if (typeof target !== 'string' || !isAbsolute(target)) throw invalidRequest('Enter an absolute destination path.');
        return json(await moveDocument(documentId, target));
      }
      if (apiPath === "/open" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.target !== "string" || !body.target.trim()) throw invalidRequest("A wikilink target is required.");
        if (body.format !== undefined && body.format !== "markdown" && body.format !== "wikilink") throw invalidRequest("Invalid link format.");
        const sourceUrl = `${daemon.origin}/s/${view.id}/`;
        const record = documentRecord(documentId);
        if (record.machine_id === privateStore.localMachineId) {
          const path = await service.resolveWikilink(record.path,body.target,body.format);
          if (![".md", ".markdown"].includes(extname(path).toLowerCase())) {
            if (nativeFileTarget(view.target)) {
              if (!hostAdapter.openLocalFile) throw invalidRequest("Native local-file opening is unavailable in this host.");
              await hostAdapter.openLocalFile({path,sourceUrl,target:view.target});
              return json({path,resolvedPath:path,opened:true});
            }
            if (!hostAdapter.capabilities(view.target).revealFile || !hostAdapter.revealFile) throw invalidRequest("Revealing local files is unavailable in this host.");
            await hostAdapter.revealFile(path); return json({path,resolvedPath:path,opened:false,revealed:true});
          }
        }
        const linked = await service.resolveLink(documentId,body.target,body.format === "markdown" ? "markdown" : "wikilink",{restoreArchived:body.restoreArchived === true});
        const ticket = await launchView(linked.documentId, view.target);
        try { await hostAdapter.openView({ url: ticket.url + linkFragment(body.target, body.format as 'markdown' | 'wikilink' | undefined), path: linked.path, documentId: linked.documentId, machineId: linked.machineId, kind: "document", focus: true, target: view.target,
          ...readerPlacement(view.target, "source-pane", sourceUrl),
        }); }
        catch (cause) { discardView(ticket); throw cause; }
        return json({ path: linked.path, resolvedPath: linked.path, opened: true });
      }
      if (apiPath === "/preferences" && request.method === "GET") {
        return json(displayPreferences(await hostThemes.preferences(themeClient(request, view.target), await preferences())));
      }
      if (apiPath === "/preferences" && request.method === "PUT") {
        const body = await requestJson(request);
        const operation = preferenceWrites.then(async () => {
          const base = await preferences();
          const clientId = themeClient(request, view.target);
          if (body.paseoTheme !== undefined && (!clientId || !isPaseoThemeMode(body.paseoTheme))) throw invalidRequest("Host theme unavailable");
          const effective = await hostThemes.preferences(clientId, base);
          const selected = updatePreferences(effective, body);
          const value = clientId ? { ...selected, theme: base.theme === body.deleteTheme ? "tether-dark" as const : base.theme } : selected;
          await writePreferences(value);
          if (clientId && (body.theme !== undefined || body.paseoTheme !== undefined)) await hostThemes.select(clientId, { theme: body.theme !== undefined ? selected.theme : undefined, paseoTheme: body.paseoTheme as PaseoThemeMode | undefined }, effective);
          for (const subscriber of themeSubscribers) subscriber(value);
          return hostThemes.preferences(clientId, value);
        });
        preferenceWrites = operation.catch(() => {});
        const value = await operation;
        return json(value);
      }
      return error("not_found", "API endpoint not found.", 404);
    } catch (cause) {
      const read = request.method === "GET" || request.method === "HEAD";
      if (cause && typeof cause === "object" && typeof (cause as {code?:unknown}).code === "string") return controlError(cause, { read });
      return error("invalid_request",cause instanceof Error ? cause.message : "Request failed.",400, undefined, { read });
    }
  }

  async function requestHandler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (pathname === "/health" && request.method === "GET") return json({ service: SERVICE_ID, protocol: PROTOCOL_VERSION, instanceId });
    if (request.method !== "GET" && request.method !== "HEAD" && foreignOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
    // The listener exists before SQLite views are reconstructed. A restored
    // browser must not mistake that interval for revoked authorization.
    try { await ready; } catch { return error("service_unavailable", "Tether could not finish starting.", 503); }
    if (stopped || deliberateStop) return stoppingError();
    // Without the account check (Linux) the control token is what keeps other accounts out of these routes.
    if ((pathname.startsWith("/control/") || pathname === "/mcp") &&
      !checkedLocal) {
      const token = await readControlToken(config);
      if (!token || request.headers.get("authorization") !== `Bearer ${token}`) return error("forbidden", "Control authorization is required.", 403);
    }
    if (pathname === "/mcp") return handleMcp(request, operationDispatch, releaseVersion, cause => ({ error: agentFailure(cause).error }), recordHostContact, async () => {
      const owner = connectionOwners.get(request);
      return owner ? claudeSession(owner.pid, options.claudeSessions) : undefined;
    });
    if (pathname === "/favicon.png" && request.method === "GET") {
      return new Response(await readFile(resolve(runtimeRoot(), process.env.TETHER_INSTALL_ROOT ? "dist/favicon.png" : "src/web/favicon.png")), {
        headers: { "content-type": "image/png", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" },
      });
    }
    // Tickets exist only without the account check (Linux), where redeeming one sets the view's cookie.
    if (pathname === "/launch" && request.method === "GET" && !checkedLocal) {
      const ticket = url.searchParams.get("ticket");
      if (!ticket) return error("ticket_missing", "A launch ticket is required.", 400);
      const pending = tickets.get(ticket);
      if (!pending) return error("ticket_invalid", "The launch ticket is invalid or already used.", 401);
      tickets.delete(ticket);
      if (pending.expiresAt <= now()) return error("ticket_expired", "The launch ticket has expired.", 401);
      if (pending.resumeId && !resumeMatches(pending.resumeId, pending.documentId)) return error("session_expired", "The saved view is no longer available.", 401);
      const cookie = randomToken();
      let view: StoredView;
      try { view = await retainReader(pending.documentId, launchTarget(pending.target, url.searchParams.get("surface")), pending.resumeId, cookie); }
      catch (cause) { return codedError(cause, "launch_failed", 409); }
      const root = sessionRoutes(view.id).root;
      const headers = launchCookies(viewCookie("tether_session", cookie, root), view.target, url.searchParams.get("themeClient"));
      headers.set("location", root); headers.set("cache-control", "no-store"); headers.set("referrer-policy", "no-referrer");
      return new Response(null, { status: 302, headers });
    }
    if (pathname === "/recents/launch" && request.method === "GET" && !checkedLocal) {
      const ticket = url.searchParams.get("ticket");
      const pending = ticket ? recentsTickets.get(ticket) : undefined;
      if (!ticket || !pending) return error("ticket_invalid", "The Recents launch ticket is invalid or already used.", 401);
      recentsTickets.delete(ticket);
      if (pending.expiresAt <= now()) return error("ticket_expired", "The Recents launch ticket has expired.", 401);
      const cookie = randomToken();
      const view = retainFolio(pending.target, cookie);
      const id = view.id;
      const root = `/r/${encodeURIComponent(id)}/`;
      const headers = launchCookies(viewCookie("tether_recents", cookie, root), view.target, url.searchParams.get("themeClient"));
      headers.set("location", `${root}?instance=${encodeURIComponent(daemon.instanceId)}${url.searchParams.get("embedded") === "1" ? "&embedded=1" : ""}`); headers.set("cache-control", "no-store"); headers.set("referrer-policy", "no-referrer");
      return new Response(null, { status: 302, headers });
    }
    if (checkedLocal && request.method === "GET" && isViewPath(pathname)
      && (url.searchParams.has("surface") || url.searchParams.has("themeClient"))) {
      const id = decodeURIComponent(pathname.split("/")[2]!);
      const view = viewFrom(request, id, pathname.startsWith("/s/") ? "document" : "folio");
      if (view instanceof Response) return view;
      {
        if (url.searchParams.has("surface")) {
          view.target = launchTarget(view.target, url.searchParams.get("surface"));
          views.put(view);
        }
        const headers = launchCookies("", view.target, url.searchParams.get("themeClient"));
        url.searchParams.delete("surface"); url.searchParams.delete("themeClient");
        headers.set("location", url.pathname + url.search + url.hash);
        headers.set("cache-control", "no-store");
        return new Response(null, { status: 302, headers });
      }
    }
    const shell = /^\/(?:r\/[^/]+|s\/[^/]+\/folio)\/(settings)?$/.exec(pathname);
    if (request.method === "GET" && shell) {
      return new Response(folioHtml({ settingsOnly: shell[1] === "settings", embedded: url.searchParams.get("embedded") === "1" }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (request.method === "GET" && isViewPath(pathname, "document")) {
      const assets = options.webAssets ?? options.web?.assets;
      if (!assets) return new Response(fallbackHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      const response = await assets(request);
      // The view's own reader gets its theme on the first frame; any other request gets the plain shell.
      const view = documentView(request, pathname);
      if (view instanceof Response || !response.headers.get("content-type")?.includes("text/html")) return response;
      return themedReaderHtml(response, await hostThemes.preferences(themeClient(request, view.target), await preferences()));
    }
    const readerFolio = /^\/s\/([^/]+)\/folio\/(.*)$/.exec(pathname);
    if (pathname.startsWith("/r/") || readerFolio) {
      const match = readerFolio ?? /^\/r\/([^/]+)\/(.*)$/.exec(pathname);
      let id: string;
      try { id = match ? decodeURIComponent(match[1]!) : ""; } catch { return error("invalid_session", "The browser view route is invalid.", 404); }
      const session = viewFrom(request, id, readerFolio ? "document" : "folio");
      if (session instanceof Response) return session;
      const suffix = `/${match![2]}`;
      if (request.method === 'GET' && suffix === '/api/preferences') {
        return json(folioPreferences(displayPreferences(await hostThemes.preferences(themeClient(request, session.target), await preferences()))));
      }
      if (request.method === 'POST' && (suffix === '/api/preferences' || suffix === '/api/preferences-preview')) {
        if (!sameOrigin(request, daemon.origin)) return error('origin_mismatch', 'State-changing requests must use the daemon origin.', 403);
        try {
          const body = await requestJson(request);
          if (suffix === '/api/preferences-preview') return json({ previewed: previewScale(body) });
          return json(await saveAppearance(body));
        } catch (cause) { return controlError(cause); }
      }
      if (request.method === "GET" && suffix === "/api/turn-prompt") {
        try {
          const documentId = url.searchParams.get('documentId');
          if (!documentId) throw invalidRequest('A Folio prompt needs a document ID.');
          const record = await folioRecord({ documentId });
          return agentPrompt(url.searchParams, record.id, session.target);
        } catch (cause) { return controlError(cause); }
      }
      if (["/api/agent-remove", "/api/agent-reach", "/api/agent-chat", "/api/turn", "/api/turn-cancel", "/api/identities/rename"].includes(suffix)) {
        if (request.method !== "GET" && !sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = request.method === "GET" ? Object.fromEntries(url.searchParams) : await requestJson(request.clone());
          if (typeof body.documentId !== "string") throw invalidRequest("A Folio agent action needs a document ID.");
          const record = await folioRecord({ documentId: body.documentId });
          if (suffix === "/api/identities/rename" && !allTurnAgents(record.id).some(agent => agent.agentId === body.id)) throw invalidRequest("This agent is not registered on the document.");
          return (await agentRequest(request, suffix.slice(4), record, session.target)) ?? error("not_found", "Agent action not found.", 404);
        } catch (cause) { return controlError(cause); }
      }
      if (request.method === "GET" && suffix === "/api/files") { await expireRecents(); return json(await recents.files()); }
      const updateResponse = await updateRequest(request, suffix, session.target);
      if (updateResponse) return updateResponse;
      if (request.method === "GET" && suffix === "/api/snapshot") {
        const value = displayPreferences(await hostThemes.preferences(themeClient(request, session.target), await preferences()));
        await expireRecents();
        return json({ ...folioPayload(await recents.pageFolioSnapshot()), options: folioOptions(session.target), preferences: folioPreferences(value) });
      }
      if (request.method === "GET" && suffix === "/api/events") {
        // As for the reader's stream: a plain request learns why its socket was refused, and only the daemon origin may read it.
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return error("upgrade_required", "The Folio's event stream is a WebSocket.", 426);
        if (request.headers.get("origin") !== daemon.origin) return error("origin_mismatch", "The Folio's event stream must use the daemon origin.", 403);
        const data: ReaderSocket = { viewId: session.id, themeClient: themeClient(request, session.target) };
        const previewOwner = url.searchParams.get("previewOwner");
        if (previewOwner && previewOwner.length <= 100) previewOwners.set(data, previewOwner);
        if (bunServer.upgrade(request, { data })) return UPGRADED;
        return error("upgrade_required", "The Folio's event stream is a WebSocket.", 426);
      }
      if (request.method === "POST" && suffix === "/api/filters") {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = await requestJson(request);
          if (!["save", "set-active", "delete"].includes(String(body.action)) || typeof body.text !== "string" || !body.text.trim() || body.text.length > 1000 || (body.action === "set-active" && typeof body.active !== "boolean")) {
            throw invalidRequest("Provide a filter of 1–1000 characters and a valid filter action.");
          }
          return json({ ...await recents.changeFilter(body.action as "save" | "set-active" | "delete", body.text, body.active as boolean | undefined), instanceId });
        } catch (cause) { return controlError(cause); }
      }
      if (request.method === "POST" && suffix === "/api/pick") {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        if (!pickFiles) return error("picker_unavailable", "The native Markdown picker is unavailable on this platform.", 501);
        if (pickerOpen) return error("picker_busy", "The native Markdown picker is already open.", 409);
        pickerOpen = true;
        try {
          const paths = await pickFiles();
          if (!paths.length) return json({ cancelled: true, added: 0 });
          const result = await recents.recordMany(paths, session.target);
          return json({ cancelled: false, added: result.added.length });
        } catch (cause) { return codedError(cause, "pick_failed", 400); }
        finally { pickerOpen = false; }
      }
      if (request.method === "POST" && (suffix === "/api/open" || suffix === "/api/welcome")) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body: Record<string,unknown> = suffix === "/api/welcome" ? {path:await seedWelcome(config)} : await requestJson(request);
          if (suffix === "/api/welcome") await recents.record(body.path as string,session.target);
          const selected = folioReferences(body);
          if (!selected[0]) throw invalidRequest("A document ID or local Markdown path is required.");
          const record = await folioRecord(selected[0]);
          if (record.machine_id === privateStore.localMachineId) await requireFolioFile(record.path);
          const opened = await service.openById(record.id,{restoreArchived:body.restoreArchived === true});
          const launch = await launchView(opened.documentId, session.target);
          try {
            await hostAdapter.openView({
              url: launch.url + (body.openThreads === true ? "#tether-threads" : ""),
              path: opened.path, documentId: opened.documentId, machineId: opened.machineId,
              kind: "document",
              focus: true,
              allowFocusedFallback: true,
              ...readerPlacement(session.target, "focused-workspace"),
              target: session.target,
            });
          }
          catch (cause) { discardView(launch); throw cause; }
          return json({ opened: true, path: opened.path, documentId:opened.documentId });
        } catch (cause) { return codedError(cause, "open_failed", 400); }
      }
      if (request.method === "POST" && ["/api/action", "/api/batch", "/api/settings", "/api/import", "/api/clear-unpinned", "/api/service"].includes(suffix)) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = await requestJson(request);
          const action = suffix === "/api/action" || suffix === "/api/batch" ? String(body.action) : suffix.slice(5);
          if (suffix === "/api/batch" && ["archive", "restore", "pin", "unpin"].includes(action)) {
            const selected = folioReferences(body);
            const completed: string[] = [], failed: Array<{path:string;documentId?:string;message:string}> = [];
            for (const reference of selected) {
              const identity = typeof reference === "string" ? reference : reference.documentId;
              const selection = typeof reference === "string" ? {paths:[reference]} : {documentIds:[reference.documentId]};
              try { await folioOperation(action,{...body,paths:undefined,documentIds:undefined,documentId:undefined,...selection},session.target,true); completed.push(identity); }
              catch (cause) { failed.push({path:identity,...typeof reference === "string" ? {} : {documentId:reference.documentId},message:cause instanceof Error ? cause.message : String(cause)}); }
            }
            return json({ completed, failed });
          }
          return json(await folioOperation(action === "remove" ? "archive" : action, body, session.target, true));
        } catch (cause) { return controlError(cause); }
      }
      return error("not_found", "Recents resource not found.", 404);
    }
    if (pathname.startsWith("/control/")) {
      try {
        if (pathname === "/control/chat" && request.method === "POST") {
          try { const body = await requestJson(request); return json((body.operation as { kind?: string })?.kind === "wait" ? await chatStore.wait(body, request.signal) : chatStore.operate(body)); }
          catch (cause) { if (cause instanceof ChatStateError) return error("chat_state", cause.message, 409); throw cause; }
        }
        if (pathname === "/control/activate" && request.method === "POST") { expiryAllowed = true; return json({ activated: true }); }
        if (pathname === "/control/recovery/views" && request.method === "POST") {
          const body = await requestJson(request);
          const route = (view: RecoveryKey) => ({ ...view, url: view.kind === "document" ? `${daemon.origin}${sessionRoutes(view.id).root}` : `${daemon.origin}/r/${view.id}/?instance=${instanceId}` });
          if (body.keys !== undefined) {
            if (!Array.isArray(body.keys) || body.keys.length > RECOVERY_BATCH_SIZE || body.keys.some((key: any) => !key || typeof key.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(key.id) || !["document", "folio"].includes(key.kind))) throw invalidRequest("Request at most 100 valid view IDs and kinds.");
            const found = (body.keys as RecoveryKey[]).filter(key => views.get(key.id)?.kind === key.kind);
            return json({ views: found.map(route) });
          }
          // Compatibility only. New callers always use indexed requested-ID lookup.
          const inventory = new Map<string, RecoveryKey>();
          for (const view of views.list(RECOVERY_INVENTORY_LIMIT + 1)) inventory.set(view.id, { id: view.id, kind: view.kind });
          if (inventory.size > RECOVERY_INVENTORY_LIMIT) return error("inventory_too_large", "Use requested-ID recovery for more than 10000 saved views.", 409);
          return json({ views: [...inventory.values()].map(route) });
        }
        if (pathname === "/control/updates/check" && request.method === "POST") {
          const status = await updates.status(true);
          readerEvents.updatesChanged(status);
          return json(status);
        }
        if (pathname === "/control/session/revoke" && request.method === "POST") {
          const body = await requestJson(request);
          if (typeof body.id !== "string") throw invalidRequest("A session ID is required.");
          daemon.revokeView(body.id);
          return json({ revoked: true });
        }
        if (pathname === "/control/folio/member" && request.method === "POST") {
          const body = await requestJson(request);
          if (typeof body.id !== "string" || body.id.length > 256) throw invalidRequest("A document ID is required.");
          const row = privateStore.documentById(body.id);
          if (!row) return json(null);
          return json({id:row.id,path:row.path,machineId:row.machine_id,title:row.title ?? basename(row.path)});
        }
        if (pathname === "/control/launch" && request.method === "POST") {
          const body = await requestJson(request);
          const options = { restoreArchived: body.restoreArchived === true, existingReader: typeof body.resumeId === "string" };
          const opened = typeof body.documentId === "string" ? await service.openById(body.documentId, options) : await service.open(typeof body.path === "string" ? body.path : "", options);
          if (body.resumeId !== undefined && (typeof body.resumeId !== "string" || !resumeMatches(body.resumeId, opened.documentId))) throw invalidRequest("The saved view must belong to this document.");
          const target = hostTarget(body.target);
          expiryAllowed = true;
          const launch = await launchView(opened.documentId, target, body.resumeId as string | undefined);
          const go = typeof body.agent === "string" ? await agentGo(opened.path, body) : undefined;
          return json({ ...launch, path: opened.path, documentId: opened.documentId, ...(go ? { go } : {}) });
        }
        if (pathname.startsWith("/control/folio/") && request.method === "POST") {
          const body = await requestJson(request, false);
          return json(await operationDispatch(pathname, body, request.signal));
        }
        if (pathname === "/control/recents/launch" && request.method === "POST") {
          const body = await requestJson(request);
          expiryAllowed = true;
          return json(mintRecentsView(hostTarget(body.target)));
        }
        if (pathname === "/control/recents/add" && request.method === "POST") {
          try {
            const body = await requestJson(request);
            if (typeof body.path !== "string" || !body.path.trim()) throw invalidRequest("A recent Markdown path is required.");
            const result = await recents.record(body.path, hostTarget(body.target));
            return json({ path: result.entry.path, recentCount: result.entries.length, hostSynchronized: result.hostSynchronized });
          } catch (cause) {
            return error("command_failed", cause instanceof Error ? cause.message : String(cause), 500);
          }
        }
        // Bridges redeem single-use tickets; they never choose what to type or where.
        if (pathname === "/control/delivery/redeem" && request.method === "POST") {
          const body = await requestJson(request);
          return json(localTurns.redeemRequest(body.ticket, body.kind));
        }
        if (pathname === `/control/hosts/${PASEO_HOST}/events` && request.method === "GET") {
          // The plugin and the service ship together: an older plugin is told to reload, as the CLI tells it.
          if (url.searchParams.get("plugin") !== PASEO_PLUGIN_VERSION) return error("usage", PASEO_PLUGIN_RELOAD, 409);
          // Opening the stream changes state (Paseo listening, the Go lease), so a page can't open it, as it can't POST.
          const site = request.headers.get("sec-fetch-site");
          if (request.headers.has("origin") || site !== null && site !== "same-origin" && site !== "none") return error("origin_mismatch", "The Paseo plugin's event stream can't be opened from a page.", 403);
          const hostId = turnIdentifier(url.searchParams.get("hostId"), "host ID");
          const plugin = turnIdentifier(url.searchParams.get("instance"), "plugin instance");
          expiryAllowed = true;
          // The open stream holds the Go adapter's lease once it takes one, with no renewal, as its own stream did.
          let held: { token: string; release: () => void } | undefined;
          const hold = () => {
            const token = hostTurns.leaseToken("local", hostId);
            if (token === held?.token) return;
            held?.release();
            held = token ? { token, release: hostTurns.hold("local", hostId) } : undefined;
          };
          return paseoEventStream({
            signal: AbortSignal.any([request.signal, turnLifetime.signal]),
            sources: [
              { event: "turns", subscribe: send => hostTurns.subscribe(send), value: () => hostTurns.snapshot("local", hostId) },
              { event: "host", subscribe: send => pullQueue.subscribe(PASEO_HOST, plugin, send), value: () => ({ ...pullQueue.current(PASEO_HOST, plugin), instanceId, goAgents: paseoGoAgents() }) },
            ],
            chat: send => chatStore.subscribe(send),
            changed: hold,
            closed: () => { held?.release(); held = undefined; },
          });
        }
        if (pathname.startsWith("/control/hosts/") && request.method === "POST") {
          const [host, operation] = pathname.slice("/control/hosts/".length).split("/");
          if (host !== PASEO_HOST) return error("not_found", "Unknown pull host.", 404);
          const body = await requestJson(request);
          if (operation === "enqueue") {
            const origin = body.origin === "user" ? "user" : "agent";
            // Only an agent's announcement may omit the launch URL.
            if (body.url === undefined ? origin === "user" || typeof body.path !== "string" : typeof body.url !== "string" || !body.url.startsWith(`${daemon.origin}/`)) throw invalidRequest("A launch URL from this daemon is required.");
            if (body.kind !== "document" && body.kind !== "recents") throw invalidRequest("Invalid view kind.");
            const document = typeof body.documentId === "string" ? privateStore.documentById(body.documentId) : null;
            if (body.documentId !== undefined && (!document || document.path !== body.path || body.machineId !== undefined && document.machine_id !== body.machineId)) throw invalidRequest("The document identity does not match this announcement.");
            const intent = pullQueue.enqueue(host, { kind: body.kind, origin,
              ...(document ? { documentId: document.id, machineId: document.machine_id } : {}),
              ...(typeof body.url === "string" ? { url: body.url } : {}),
              ...(typeof body.path === "string" ? { path: body.path } : {}),
              ...(hostTarget(body.target) ? { target: hostTarget(body.target) } : {}),
              ...(typeof body.sourceUrl === "string" ? { sourceUrl: body.sourceUrl } : {}),
            });
            return json({ id: intent.id, origin: intent.origin, expiresAt: intent.expiresAt });
          }
          if (operation === "agent-chat") {
            if (typeof body.documentId !== "string") throw invalidRequest("A document ID is required.");
            const receiver = agentChatReceiver(body.documentId, validAgentId(body.roleId), turnIdentifier(body.hostId, "Paseo host ID"));
            if (!receiver) return error("agent_chat_unavailable", "The role is no longer on this Paseo host.", 409);
            return json(receiver);
          }
          if (operation === "wait") {
            const after = Number(body.after ?? 0), folio = Number(body.folio ?? -1), timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 0), 0), 25_000);
            if (![after, folio, timeoutMs].every(Number.isFinite)) throw invalidRequest("Invalid wait cursor.");
            expiryAllowed = true;
            return json({ ...await pullQueue.wait(host, after, folio, timeoutMs, request.signal, body.agentChatHost === undefined ? undefined : turnIdentifier(body.agentChatHost, "Paseo host ID")), instanceId, goAgents: paseoGoAgents() });
          }
          if (operation === "launch") {
            // The plugin opens a document for the person, as `tether open --host paseo` does: mint its view and queue it.
            const target = hostTarget(body.target);
            if (target?.host !== PASEO_HOST || !target.workspaceId) throw invalidRequest("A Paseo workspace target is required.");
            const opened = typeof body.documentId === "string" ? await service.openById(body.documentId, {}) : await service.open(typeof body.path === "string" ? body.path : "", {});
            expiryAllowed = true;
            const launch = await launchView(opened.documentId, target);
            const document = privateStore.documentById(opened.documentId);
            // A view nobody will open is discarded, as the CLI cancelled its launch.
            try {
              pullQueue.enqueue(host, { kind: "document", origin: "user", url: launch.url + (body.openThreads === true ? "#tether-threads" : ""), path: opened.path, target,
                ...(document ? { documentId: document.id, machineId: document.machine_id } : {}) });
            } catch (cause) { discardView(launch); throw cause; }
            return json({ queued: true, path: opened.path });
          }
          if (operation === "agent-chat-host") {
            pullQueue.announceAgentChat(host, turnIdentifier(body.instance, "plugin instance"), body.agentChatHost === null ? null : turnIdentifier(body.agentChatHost, "Paseo host ID"));
            return json({ updated: true });
          }
          if (operation === "ack") {
            if (!Array.isArray(body.ids) || !body.ids.every(id => typeof id === "string")) throw invalidRequest("Intent ids are required.");
            return json({ acknowledged: pullQueue.ack(host, body.ids as string[]) });
          }
          if (operation === "theme") {
            if (!isThemeClient(body.clientId)) throw invalidRequest("Invalid theme client");
            await hostThemes.observe(body.clientId, body.theme);
            return json({ updated: true });
          }
          if (operation === "status") return json({ ...pullQueue.status(host), instanceId });
          return error("not_found", "Unknown pull host operation.", 404);
        }
        if (pathname === "/control/cancel" && request.method === "POST") {
          const body = await requestJson(request);
          if (typeof body.ticket !== "string" || !body.ticket) return error("invalid_request", "A launch ticket is required.", 400);
          return json({ cancelled: discardLaunchTicket(body.ticket) });
        }
        if (["/control/turn/adapter", "/control/turn/status", "/control/turn/send", "/control/turn/cancel"].includes(pathname) && request.method === "POST") return json(await turnOperation(pathname.split("/").pop()!, await requestJson(request), true));
        if (pathname === "/control/turn/received" && request.method === "POST") {
          const body = await requestJson(request);
          const agentId = validAgentId(body.agentId);
          if (typeof body.signalId !== "string" || body.signalId.length > 200) throw invalidRequest("A signal ID is required.");
          // Turns Tether delivers itself are accepted when tether wait returns them.
          const pulled = hostTurns.signal(body.signalId);
          const { documentId } = await controlDocument(body);
          return json({ received: !!pulled && isLocalHost(pulled.hostId) && pulled.agentId === agentId && pulled.documentId === documentId && ["accepted", "completed"].includes(pulled.state) });
        }
        if (request.method === "POST" && verbRoute(pathname)) {
          try { return json(await operationDispatch(pathname, await requestJson(request, false), request.signal)); }
          catch (cause) { const failure = agentFailure(cause); return json({ error: failure.error }, { status: failure.status }); }
        }
        if (pathname === "/control/status" && request.method === "GET") return json({ service: SERVICE_ID, protocol: PROTOCOL_VERSION, instanceId, origin: daemon.origin, pid: process.pid, version: releaseVersion, accountCheck, ...(options.listenerCollisionPort ? { listenerCollision: { code: "listener_port_occupied", previousPort: options.listenerCollisionPort, origin: daemon.origin, message: listenerCollisionMessage(options.listenerCollisionPort, daemon.port, pastableCommand("setup")) } } : {}) });
        if (pathname === "/control/stop" && request.method === "POST") {
          // A deliberate stop tells waiting agents to exit; a takeover restart lets them reconnect.
          const body = await requestJson(request).catch(() => ({} as Record<string, unknown>));
          if (body.deliberate === true) await markDeliberateStop();
          setTimeout(() => { void quit(body.deliberate === true).catch(() => {}); }, 50); return json({ stopping: true }); }
      } catch (cause) { return controlError(cause); }
      return error("not_found", "Control endpoint not found.", 404);
    }
    if (request.method === "GET" && (isApplicationAsset(pathname) || isFolioAsset(pathname))) {
      const assets = options.webAssets ?? options.web?.assets;
      if (assets) return assets(request);
    }
    if (pathname.startsWith("/s/")) {
      const view = documentView(request, pathname);
      if (view instanceof Response) return view;
      const sessionRoot = sessionRoutes(view.id).root;
      const suffix = pathname.slice(sessionRoot.length - 1);
      // Bundled documentation artwork only; this grants no arbitrary file access.
      if (request.method === "GET" && /^\/(?:docs\/)?assets\/tether-banner(?:(?:-tagline)?\.png|-(?:dark|light)\.webp)$/.test(suffix)) {
        return new Response(await readFile(resolve(runtimeRoot(), "docs/assets", suffix.split("/").at(-1)!)), {
          headers: { "content-type": suffix.endsWith(".webp") ? "image/webp" : "image/png", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" },
        });
      }
      const updateResponse = await updateRequest(request, suffix, view.target);
      if (updateResponse) return updateResponse;
      if (suffix.startsWith("/api/")) return viewApi(request, view, pathname);
      if (options.web) return options.web(request);
      if (suffix === "/" || suffix === "") return new Response(fallbackHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      return error("not_found", "Session resource not found.", 404);
    }
    return error("not_found", "Not found.", 404);
  }

  const requests = new Set<Promise<Response | undefined>>();
  async function quit(deliberate: boolean): Promise<void> {
    if (options.quit) return options.quit(deliberate);
    try { if (deliberate) await stopHostBridges(config); } finally { await daemon.stop(); }
  }
  async function serveRequest(request: Request, server: Bun.Server<ReaderSocket>): Promise<Response | undefined> {
    if (checkedLocal) {
      const peer = server?.requestIP(request) ?? null;
      const owner = await accountAllows(peer && { address: peer.address, port: peer.port, serverPort: server.port! });
      if (!owner) return accountRefused();
      connectionOwners.set(request, owner);
    }
    if (request.headers.get("host") !== new URL(daemon.origin).host) return error("host_mismatch", "The request must use the Tether listener address.", 403);
    if (stopped || deliberateStop) return stoppingError();
    const pending = requestHandler(request).then(async response => {
      // The socket answered the upgrade itself.
      if (response === UPGRADED) return undefined;
      response = await secureReaderHtml(response);
      response = new Response(response.body, { status: response.status, headers: response.headers });
      response.headers.set("referrer-policy", "no-referrer");
      const match = /^\/(s|r)\/([^/]+)\/(?:api\/(?:bootstrap|snapshot))?$/.exec(new URL(request.url).pathname);
      if (checkedLocal || !response.ok || !match) return response;
      const view = views.get(match[2]!);
      const name = match[1] === "s" ? "tether_session" : "tether_recents";
      const cookie = cookieValue(request, name);
      if (!view || !verifiesCookie(cookie, view.verifier)) return response;
      // Renew the cookie on use; absence never revokes a view.
      const headers = new Headers(response.headers);
      headers.set("set-cookie", viewCookie(name, cookie!, `/${match[1]}/${match[2]}/`));
      headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    });
    requests.add(pending);
    void pending.finally(() => requests.delete(pending)).catch(() => {});
    return pending;
  }
  const boundPort = bunServer.port!;
  daemon = {
    server: bunServer,
    port: boundPort,
    origin: originFor(boundPort),
    instanceId,
    config,
    service,
    hostTurns, turnOperation, updatesChanged: broadcastUpdates,
    ready,
    closed,
    stop: () => {
      if (stopping) return stopping;
      stopped = true;
      settleReady(); // Release requests waiting for startup before draining them.
      pullQueue.close();
      turnLifetime.abort();
      localTurns.stop();
      hostTurns.close();
      chatStore.close();
      stopping = (async () => {
      stopBodyHost();
      stopGoProgress();
      stopReaderDocuments(); stopReaderWatches(); stopReaderIdentities(); stopReaderHostTurns();
      readerEvents.closeAll(); observer.close();
      await bodyAttribution.flush();
      privateStore.bodyRevisions.finishAll();
      await initialization;
      await Promise.allSettled([...requests]);
      tickets.clear();
      recentsTickets.clear();
      await Bun.sleep(0); // Flush closed event streams before dropping keep-alive sockets.
      await bunServer.stop(true);
      if (!options.service) privateStore.close();
      await removeDiscovery(config, instanceId);
      settleReady();
      resolveClosed();
      })();
      return stopping;
    },
    launchView: (documentId, target) => launchView(documentId, target),
    revokeView: id => views.forget(id),
  };

  initialization = (async () => {
    try {
      await prepareConfig(config);
      // Requests await ready, so migration cannot race a preference mutation.
      await migrateInterfaceScale();
      await service.recoverMoves();
      if (stopped) return;
      // Only an unchecked listener (Linux) has a control token; on macOS the account check stands in for it.
      if (!checkedLocal) await ensureControlToken(config);
      // A storage failure here fails startup; on a later read it only leaves the documents for the next.
      if (expiryAllowed) await recents.expire();
      if (stopped) return;
      const publish = () => writeDiscovery(config, { protocol: PROTOCOL_VERSION, instanceId, pid: process.pid, origin: daemon.origin, startedAt: new Date(startedAt).toISOString(), ...(checkedLocal ? {} : { controlToken: true as const }) });
      if (options.publishStartup) await options.publishStartup(publish); else await publish();
      if (stopped) { await removeDiscovery(config, instanceId); return; }
      settleReady();
    } catch (cause) { settleReady(cause); void daemon.stop(); }
  })();

  return daemon;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<TetherDaemon> {
  const config = options.config ?? resolveConfig();
  await prepareConfig(config);
  const listenerPath = join(config.runtimeDir, "listener.json");
  let port = options.port;
  if (port === undefined) {
    try {
      const saved = JSON.parse(readFileSync(listenerPath, "utf8"));
      if (Number.isSafeInteger(saved.port) && saved.port > 0 && saved.port < 65536) port = saved.port;
    } catch { /* First launch allocates a port and remembers it. */ }
  }
  let configured = { ...options, config, port, keepAlive: options.keepAlive };
  if (!configured.web) {
    const { createWebBundleResponder } = await import("../web/bundle");
    const responder = await createWebBundleResponder(join(config.runtimeDir, "web-assets"));
    configured = { ...configured, web: responder, webAssets: responder };
  }
  let daemon: TetherDaemon;
  try { daemon = createDaemon(configured); }
  catch (cause) {
    if (options.port !== undefined || !port || (cause as NodeJS.ErrnoException).code !== "EADDRINUSE") throw cause;
    // A saved address is a preference, not authority to contact its new owner.
    // Restore the same grants on a fresh listener; explicit launches use discovery.
    daemon = createDaemon({ ...configured, port: 0, listenerCollisionPort: port });
    console.warn(listenerCollisionMessage(port, daemon.port, pastableCommand("setup")));
  }
  try {
    // Complete synchronous listener bookkeeping before async initialization
    // can publish discovery and let a launcher observe a successful startup.
    writeFileSync(listenerPath, JSON.stringify({ port: daemon.port }), { mode: 0o600 });
    await daemon.ready;
    return daemon;
  } catch (cause) {
    await daemon.stop().catch(() => {});
    throw cause;
  }
}

/** A reader view of the file at `path`, registering it if it is new. */
export async function launchPath(daemon: TetherDaemon, path: string, target?: HostTarget): Promise<ViewLaunch> {
  return daemon.launchView((await daemon.service.open(path)).documentId, target);
}
