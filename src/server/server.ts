import { isViewPath } from "../shared/view-path";
import { secureReaderHtml } from "./csp";
import { listenerCollisionMessage } from "../shared/listener-collision";
import { reviewContext } from "./review-context";
import { handleMcp } from "./mcp";
import { RECOVERY_INVENTORY_LIMIT, RECOVERY_BATCH_SIZE, type RecoveryKey } from "../hosts/recovery";
import { goDocumentActions } from "../shared/folio-document-actions";
import { formatMachinePath } from "../shared/machine-path";
import { validTableLayouts } from '../shared/table-layout';
import { agentChoices } from "./agent-reach";
import type { ReachInventory } from "../../integrations/paseo/shared/turns";
import { interfaceScale } from '../shared/interface-scale';
import { creationPath, createMarkdown } from "../documents/create-markdown";
import { assertAuthority } from "../cli/relocation";
import { localFlySettings } from "./fly-settings";
import { isApplicationAsset, isFolioAsset, type WebResponder } from "../web/bundle";
import { createSharedLibrary } from "./shared-library";
import { readImageUpload } from "../documents/image-upload";
import { imageResponse, ImageAssets } from "../documents/image-assets";
import { ChatStateError } from "../../integrations/paseo/chat/model";
import { ChatStore } from "../chat/store";
import { HostThemes, isThemeClient } from "./host-themes";
import { setDeliberateStop } from "./start-policy";
import { linkFragment } from '../shared/link-fragment';
import { version as sourceVersion } from "../../package.json";
import { diagnosticText, diagnosticValue, errorDetails } from "../shared/diagnostics";
import { withErrorFacts } from "../shared/errors";
import { isPaseoThemeMode, preferencesFrom, storedPreferencesFrom, updatePreferences, type PaseoThemeMode } from "../shared/themes";
import { runtimeRoot } from "../runtime-paths";
import { releaseNotesDocument, seedReleaseNotes, seedWelcome } from "../onboarding";
import { MAX_LABEL_LENGTH, TurnSignals } from "./turns";
import { TurnStore } from "./turn-store";
import { HostTurns, turnEventStream, type HostSignal } from "./host-turns";
import { BodyAttribution } from "./body-attribution";
import { captureTurnAnnotations } from "./turn-annotations";
import { UpdateService, writeUpdateState } from "./updates";
import { listAgentSkillReviews, readAgentSkillReview, decideAgentSkillReview, decideTetherballOffer } from "../cli/agent-skills";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { PrivateStore, type MutationReceipt, type DocumentReference, type PrivateDocumentRow } from "../storage/private-store";
import { validAgentId } from "../storage/identities";
import { TurnHandoffs, handoffFailure } from "./turn-handoffs";
import { turnAssignmentPrompt, takeoverInstructions } from "./turn-prompt";
import { profileCommandPrefix } from "./config";
import { MAX_AGENT_ID_LENGTH, isHumanId, HUMAN_ID, recipientInstruction } from "../shared/agent-identity";
import { ViewStore, type StoredView, cookieVerifier, verifiesCookie } from "./view-store";
import { stopHostBridges } from "./stop-hosts";
import { anchorForQuote, quoteCandidates } from "./quote-anchor";
import { AgentReads, selection } from "../documents/agent-reads";
import { INPUT_LIMITS, invalidRequest, validateControlInput } from "../shared/control-input";
import { checkOperationInput, commandReadsOnly, commandSigned, operationRoute } from "../shared/operations";
import { AnnotationLedgerError, type CommentEvent } from "../core/index";
import { PrivateStoreConflictError, PrivateStoreDocumentNotFoundError } from "../storage/private-store";
import type { FolioPageOptions } from "../web/folio-options";
import { folioHtml, folioTheme } from "../web/folio-page";
import { readFile, realpath, stat } from "node:fs/promises";
import {
  PROTOCOL_VERSION,
  SERVICE_ID,
  sessionRoutes,
  type AppPreferences,
  type DocumentSnapshot,
} from "../shared/contracts";
import type { HostAdapter, HostTarget } from "../hosts/host-adapter";
import { createBrowserHost } from "../hosts/browser";
import { HostGateway } from "../hosts/host-gateway";
import { PullQueue } from "../hosts/pull-queue";
import { PASEO_HOST, PaseoHostAdapter } from "../hosts/paseo";
import { registerTurnRoutes, sessionRequirements, type TurnRouteOptions } from "../hosts/routes/registration";
import { isLocalHost, isSessionIdentity } from "../hosts/routes/local";
import { checkAccounts, type AccountCheck } from "./account-check";
import { connectionAccountGate, accountRefused, type ConnectionOwnerReader } from "./connection-owner";
import { readerHost, readerPlacement, nativeFileTarget } from "../hosts/reader-policy";
import { DocumentService, DocumentAccessError, DocumentConflictError, DocumentNotFoundError, DocumentReadOnlyError, type AnnotationEventInput, type AppendEventInput, type DocumentSession, type MutationDocumentSnapshot } from "../documents/document-service";
import { chooseImportDirectory, chooseMoveDirectory } from "./directory-picker";
import { requireFolioFile } from "../recents/file-availability";
import { RecentsRegistry, type ListFolioOptions, type FolioRetention } from "../recents/registry";
import { RecentsService, type FolioSnapshot } from "../recents/service";
import { moveToTrash, pickMarkdownFiles } from "../recents/actions";
import { ensureControlToken, prepareConfig, readControlToken, removeDiscovery, resolveConfig, writeDiscovery, type TetherConfig } from "./config";

const LOOPBACK = "127.0.0.1";
const DEFAULT_TICKET_MS = 30_000;

export type Clock = () => number;
export type Ticket = { ticket: string; url: string; expiresAt: number };
/** Outcome of giving an adding agent its Go button on a document. */
export type AgentGo = { registered: boolean; recipientId?: string; instructions?: string[]; changed?: boolean; identity?: unknown; reason?: string; message?: string; delivery?: { mode: string; wait?: string[]; reason?: string; message: string } };
export type Session = { id: string; grant: DocumentSession; cookie: string; verifier?: string; createdAt: number; lastSeen: number; target?: HostTarget; shared?: boolean };
type RecentsSession = { id: string; cookie: string; verifier?: string; createdAt: number; lastSeen: number; target?: HostTarget };

export type DaemonOptions = TurnRouteOptions & {
  config?: TetherConfig;
  port?: number;
  /** Socket-owner check status; defaults to active on macOS. */
  accountCheck?: AccountCheck;
  connectionOwnerReader?: ConnectionOwnerReader;
  service?: DocumentService;
  recents?: RecentsRegistry;
  hostAdapter?: HostAdapter;
  now?: Clock;
  ticketMs?: number;
  /** Retained for embedding compatibility; reader presence no longer expires. */
  leaseMs?: number;
  /** Runtime only: durable views never expire. Defaults to 15 minutes. */
  sessionIdleMs?: number;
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
  persistentViews?: boolean;
  /** A production web build can supply the extracted editor response. */
  webAssets?: WebResponder;
  web?: ((request: Request, session: Session) => Response | Promise<Response>) & { assets?: WebResponder };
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
  mintTicket: (grant: DocumentSession, target?: HostTarget) => Ticket;
  /** Explicit service-owner revocation; presence/lease expiry still never revokes access. */
  revokeSession: (id: string) => void;
  service: DocumentService;
  sessions: ReadonlyMap<string, Session>;
  library: ReturnType<typeof createSharedLibrary>;
  hostTurns: HostTurns;
  turnOperation: (operation: string, body: Record<string, unknown>, owner?: string, canSend?: boolean) => Promise<unknown>;
  agentGo: (reference: { path?: string; documentId?: string }, caller: Record<string, unknown>, owner?: string) => Promise<AgentGo | undefined>;
  shared?: { localControl: (action: string, body: Record<string, unknown>) => Promise<unknown>; stop: () => Promise<void> };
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

function controlError(cause: unknown, request?: ErrorRequest): Response {
  const message = cause instanceof Error ? cause.message : String(cause);
  const evidence = errorDetails(cause);
  if (cause instanceof PrivateStoreConflictError) return error("conflict", message, 409, { outcome: "not_applied" }, request);
  if (cause instanceof PrivateStoreDocumentNotFoundError) return error("document_not_found", message, 404, undefined, request);
  if (cause instanceof AnnotationLedgerError) return error(cause.code === "missing-thread" ? "thread_not_found" : "invalid_annotation", message, 400, { outcome: "not_applied" }, request);
  const systemCode = (cause as NodeJS.ErrnoException | null)?.code;
  if (systemCode === "ENOENT") return error("path_not_found", "The requested file or directory does not exist.", 404, evidence, request);
  if (systemCode === "EACCES" || systemCode === "EPERM") return error("file_access_denied", "The operating system denied file access.", 403, evidence, request);
  if (systemCode === "EEXIST") return error("destination_exists", "The destination already exists.", 409, evidence, request);
  if (systemCode?.startsWith("SQLITE_") || systemCode === "ENOSPC" || systemCode === "EIO") return error("storage_unavailable", "Storage is unavailable. Inspect current state before retrying.", 503, { outcome: "outcome_unknown", ...evidence }, request);
  if (cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string") return codedError(cause, "invalid_request", 400, request);
  if (cause instanceof DocumentConflictError) return error("conflict", message, 409, cause.details, request);
  if (cause instanceof DocumentReadOnlyError) return error("ledger_invalid", message, 422, cause.ledgerError, request);
  if (cause instanceof DocumentNotFoundError) return error("document_not_found", message, 404, undefined, request);
  if (cause instanceof DocumentAccessError) return error("document_unauthorized", message, 403, undefined, request);
  return error("internal_error", "The operation failed unexpectedly. Check storage availability before retrying.", 500, { outcome: "outcome_unknown", ...evidence }, request);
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

// Renew on use; absence and expired presence leases never revoke a view.
const VIEW_COOKIE_AGE = 400 * 24 * 60 * 60;
function viewCookie(name: string, value: string, root: string): string {
  return `${name}=${value}; Path=${root}; HttpOnly; SameSite=Strict; Max-Age=${VIEW_COOKIE_AGE}`;
}

async function requestJson(request: Request, validate = true): Promise<Record<string, unknown>> {
  const route = new URL(request.url).pathname;
  const limit = route.includes("/import") ? INPUT_LIMITS.package : route.includes("/review/") ? 1024 * 1024 : INPUT_LIMITS.markdown + 1024 * 1024;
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

function textBody(body: Record<string, unknown>): string | undefined {
  const value = body.body ?? body.text;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function eventType(value: unknown): value is AnnotationEventInput["type"] {
  return value === "comment" || value === "reply" || value === "resolve" || value === "reopen" || value === "edit" || value === "delete" || value === "reanchor" || value === "ack";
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
  const now = options.now ?? Date.now;
  const listenerNotice = () => options.listenerCollisionPort ? { listenerCollision: listenerCollisionMessage(options.listenerCollisionPort, daemon.port) } : {};
  const updates = options.updates ?? new UpdateService({ config, root: process.env.TETHER_INSTALL_ROOT, install: options.update });
  const ticketMs = options.ticketMs ?? DEFAULT_TICKET_MS;
  const privateStore = options.service?.store ?? new PrivateStore(join(config.configDir, "tether.sqlite"));
  const service = options.service ?? new DocumentService({ now, store: privateStore });
  const agentReads = new AgentReads(privateStore);
  const views = new ViewStore(privateStore.db);
  const trashFile = options.trashFile ?? moveToTrash;
  const pickFiles = options.pickFiles ?? (process.platform === "darwin" ? pickMarkdownFiles : undefined);
  const pickMoveDirectory = options.pickMoveDirectory ?? (process.platform === 'darwin' ? chooseMoveDirectory : undefined);
  const pullQueue = new PullQueue({ now, ttlMs: ticketMs });
  const accountCheck = options.accountCheck ?? checkAccounts();
  const checkedLocal = accountCheck.status === "checked";
  const accountAllows = connectionAccountGate(options.connectionOwnerReader);
  const browserHost = createBrowserHost({ open: options.opener });
  const chatStore = new ChatStore(privateStore.db);
  const paseoHost = new PaseoHostAdapter({ origin: "user", fallback: browserHost, enqueue: async (intent) => pullQueue.enqueue(PASEO_HOST, intent) });
  const hostAdapter = options.hostAdapter ?? new HostGateway(config, browserHost, paseoHost);
  const recents = new RecentsService(options.recents ?? new RecentsRegistry({ path: config.recentsPath, now, database: privateStore.db,
    readBody: row => service.readFolioBody(row),
    agents: row => allTurnAgents(row.machine_id === privateStore.localMachineId ? row.path : "", row.id).map(agent => {
      const identity = privateStore.identities.resolve([agent.agentId], now())[0]!;
      return { ...agent, receiverId: privateStore.identities.receiver(agent.agentId), name: identity.name, icon: identity.icon, colorSlot: identity.colorSlot };
    }),
    inspectLocation: row => service.fileAccess(row.machine_id).inspect(row.path),
    deletePrivateData: async (path: string, onlyWithoutConversation?: boolean, documentId?: string) => {
    const reference = documentId ? { documentId } : path;
    viewGeneration++;
    agentReads.forget(reference);
    await service.deleteConversation(reference, onlyWithoutConversation);
    for (const [id, session] of sessions) if (documentId ? session.grant.documentId === documentId : session.grant.realPath === path && session.grant.machineId === privateStore.localMachineId) { service.close(session.grant); sessions.delete(id); }
    for (const [ticket, pending] of tickets) if (documentId ? pending.grant.documentId === documentId : pending.grant.realPath === path && pending.grant.machineId === privateStore.localMachineId) { service.close(pending.grant); tickets.delete(ticket); }
    if (!documentId || privateStore.documentById(documentId)?.machine_id === privateStore.localMachineId) views.forgetPath(path);
  } }), hostAdapter);
  recents.subscribeFolio(() => pullQueue.folioChanged());
  const instanceId = crypto.randomUUID();
  const delivery = options.hostAdapter?.turnDelivery ?? paseoHost.turnDelivery;
  const turnStore = new TurnStore(privateStore.db);
  const turns = new TurnSignals(instanceId, now, {
    delivery, store: turnStore,
    capture: (agentId, signalId, event) => captureTurnAnnotations(chatStore, delivery?.chatScope(agentId), signalId, event),
    acknowledgeAnnotations: (agentId, signalId) => {
      const scope = delivery?.chatScope(agentId);
      if (!scope) throw invalidRequest("Cannot identify the annotation chat scope.");
      chatStore.operate({ ...scope, operation: { kind: "accepted", id: signalId, messageId: signalId } });
    },
  });
  const hostTurns = new HostTurns(privateStore.db, now);
  const turnRoutes = registerTurnRoutes(hostTurns, config, options, signal =>
    captureTurnAnnotations(chatStore, { host: signal.hostId, agent: (signal.recipientId ?? signal.agentId).slice(6) }, signal.signalId, signal.text).text);
  const localTurns = turnRoutes.local;
  localTurns.start();
  const turnHandoffs = new TurnHandoffs(privateStore.db, now);
  const bodyAttribution = new BodyAttribution(service, () => {
    const documents = privateStore.db.query("SELECT id,path,machine_id FROM documents").all() as { id: string; path: string; machine_id: string }[];
    const hosted = hostTurns.subscriptions();
    return documents.flatMap(document => {
      const subscriptions = hosted.filter(s => s.documentId === document.id);
      const hostedIds = new Set(subscriptions.map(s => s.agentId));
      const active = [
        ...subscriptions.flatMap(s => {
          const signal = s.signalId && hostTurns.signal(s.signalId);
          return signal && signal.state === "accepted" ? [{ agentId: s.agentId, signalId: signal.signalId }] : [];
        }),
        ...(document.machine_id === privateStore.localMachineId ? turns.agents(document.path) : []).filter(a => !hostedIds.has(a.agentId) && a.state === "working" && a.signalId)
          .map(a => ({ agentId: a.agentId, signalId: a.signalId! })),
      ].sort((a, b) => a.agentId.localeCompare(b.agentId));
      return subscriptions.length || active.length ? [{ documentId: document.id, turns: active }] : [];
    });
  });
  const stopBodyHost = hostTurns.subscribe(() => { void bodyAttribution.sync().then(() => recents.refresh()).catch(() => {}); });
  const stopBodyWatcher = turns.subscribe(() => { void bodyAttribution.sync().then(() => recents.refresh()).catch(() => {}); });
  const turnLifetime = new AbortController();
  let deliberateStop = false;
  const markDeliberateStop = async () => { await setDeliberateStop(config); deliberateStop = true; turns.close(true); };
  const stoppingError = () => deliberateStop ? error("service_stopped", "Tether was stopped.", 503) : error("service_stopping", "Tether is restarting.", 503);
  const tickets = new Map<string, { grant: DocumentSession; expiresAt: number; target?: HostTarget; resumeId?: string }>();
  const recentsTickets = new Map<string, { expiresAt: number; target?: HostTarget }>();
  const sessions = new Map<string, Session>();
  const recentsSessions = new Map<string, RecentsSession>();
  const restoring = new Map<string, Promise<Session | undefined>>();
  const activeViews = new Map<string, number>();
  let viewGeneration = 0;
  const sessionIdleMs = options.sessionIdleMs ?? 15 * 60_000;
  const recentsStreamClosers = new Set<() => void>();
  const themeSubscribers = new Set<(value: AppPreferences) => void>();
  let scalePreview: { owner: string; uiScale: number } | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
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
    try { return updatePreferences(base, { uiScale: body.uiScale, railWidth: body.railWidth, folioWidth: body.folioWidth, commentTextSize: body.commentTextSize, defaultDocumentZoom: body.defaultDocumentZoom }); }
    catch (cause) { throw invalidRequest((cause as Error).message); }
  }
  function previewScale(body: Record<string, unknown>) {
    if (typeof body.owner !== 'string' || body.owner.length > 100 || !body.owner) throw invalidRequest('Preview owner required');
    if (body.uiScale === null) {
      if (scalePreview?.owner !== body.owner) return;
      scalePreview = undefined;
      clearTimeout(previewTimer);
    } else {
      const checked = validateAppearance(preferencesFrom(null), { uiScale: body.uiScale });
      if (checked.uiScale === undefined) throw invalidRequest('Scale required');
      scalePreview = { owner: body.owner, uiScale: checked.uiScale };
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => { scalePreview = undefined; void broadcastPreferences(); }, 15000);
      previewTimer.unref();
    }
    void broadcastPreferences();
  }
  function saveAppearance(body: Record<string, unknown>) {
    const operation = preferenceWrites.then(async () => {
      const value = validateAppearance(await preferences(), body);
      await writePreferences(value);
      if (scalePreview?.owner === body.owner) { scalePreview = undefined; clearTimeout(previewTimer); }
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
  let maintenance: Promise<unknown> = Promise.resolve();
  let maintenanceRunning = false;
  let maintenanceEnabled = !options.background;
  let timer: ReturnType<typeof setInterval> | undefined;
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

  function mintTicket(grant: DocumentSession, target?: HostTarget, resumeId?: string): Ticket {
    const ticket = randomToken();
    const expiresAt = now() + ticketMs;
    tickets.set(ticket, { grant, expiresAt, target, resumeId });
    return { ticket, expiresAt, url: `${daemon.origin}/launch?ticket=${encodeURIComponent(ticket)}` };
  }

  // Protocol v1 requires expiresAt; this value means the view has no expiry.
  const viewExpiresAt = Number.MAX_SAFE_INTEGER;
  async function mintView(grant: DocumentSession, target?: HostTarget, resumeId?: string): Promise<Ticket> {
    if (!checkedLocal) return mintTicket(grant, target, resumeId);
    const session = await retainReader(grant, launchTarget(target, null), resumeId);
    return { ticket: session.id, expiresAt: viewExpiresAt, url: `${daemon.origin}${sessionRoutes(session.id).root}` };
  }

  async function retainReader(grant: DocumentSession, target?: HostTarget, resumeId?: string, cookie = ""): Promise<Session> {
    const id = resumeId ?? randomToken();
    const previous = sessions.get(id);
    const saved = views.get(id);
    const generation = viewGeneration;
    try {
      if (resumeId && !resumeMatches(resumeId, grant)) throw invalidRequest("The saved view is no longer available.");
      if (privateStore.documentById(grant.documentId)?.active) await recents.recordDocument(grant.documentId, target);
      if (stopped || generation !== viewGeneration || (resumeId && (sessions.get(id) !== previous || views.get(id)?.verifier !== saved?.verifier))) {
        throw invalidRequest("The saved view changed during launch.");
      }
      const createdAt = saved?.createdAt ?? now();
      const session: Session = { id, grant, cookie, createdAt, lastSeen: now(), target: target ?? previous?.target ?? saved?.target, shared: grant.machineId !== privateStore.localMachineId };
      if (resumeId) viewGeneration++; // Fence restorations begun before this replacement.
      if (!session.shared) views.put({ id, kind: "document", path: grant.realPath, verifier: cookie ? cookieVerifier(cookie) : "", createdAt, target: session.target });
      sessions.set(id, session);
      if (previous) service.close(previous.grant);
      return session;
    } catch (cause) { service.close(grant); throw cause; }
  }

  function discardTicket(ticket: string): boolean {
    const pending = tickets.get(ticket);
    if (!pending) return false;
    tickets.delete(ticket);
    service.close(pending.grant);
    return true;
  }

  function discardView(launch: Ticket): void {
    if (checkedLocal) daemon.revokeSession(launch.ticket);
    else discardTicket(launch.ticket);
  }

  function retainFolio(target?: HostTarget, cookie = ""): RecentsSession {
    const id = randomToken(), createdAt = now();
    const session: RecentsSession = { id, cookie, createdAt, lastSeen: createdAt, target };
    recentsSessions.set(id, session);
    views.put({ id, kind: "folio", path: null, verifier: cookie ? cookieVerifier(cookie) : "", createdAt, target });
    return session;
  }

  function discardLaunchTicket(ticket: string): boolean {
    if (discardTicket(ticket)) return true;
    return recentsTickets.delete(ticket);
  }

  function mintRecentsView(target?: HostTarget): Ticket {
    if (checkedLocal) {
      const { id } = retainFolio(target);
      return { ticket: id, expiresAt: viewExpiresAt, url: `${daemon.origin}/r/${id}/?instance=${encodeURIComponent(daemon.instanceId)}` };
    }
    const ticket = randomToken();
    const expiresAt = now() + ticketMs;
    recentsTickets.set(ticket, { expiresAt, target });
    return { ticket, expiresAt, url: `${daemon.origin}/recents/launch?ticket=${encodeURIComponent(ticket)}` };
  }

  function recentsEventStream(request: Request, clientId?: string): Response {
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      themeSubscribers.delete(sendTheme);
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      clearTimeout(expiry);
      request.signal.removeEventListener("abort", cleanup);
      recentsStreamClosers.delete(cleanup);
      try { controller?.close(); } catch { /* the stream may already be cancelled or errored */ }
    };
    const send = (value: string) => {
      if (closed || !controller) return;
      try { controller.enqueue(encoder.encode(value)); }
      catch { cleanup(); }
    };
    let lastTheme = "";
    const sendTheme = async (base: AppPreferences) => {
      const value = displayPreferences(await hostThemes.preferences(clientId, base));
      const theme = JSON.stringify({ ...folioTheme({ theme: value.theme, design: value.customThemes?.find(theme => theme.id === value.theme) }), uiScale: value.uiScale ?? 1, committedUiScale: value.committedUiScale, commentTextSize: value.commentTextSize ?? 16, defaultDocumentZoom: value.defaultDocumentZoom ?? 100 });
      if (theme === lastTheme) return;
      lastTheme = theme;
      send(`event: theme\ndata: ${theme}\n\n`);
    };
    const sendSnapshot = (snapshot: FolioSnapshot) => {
      send(`id: ${snapshot.sequence}\nevent: snapshot\ndata: ${JSON.stringify({ ...snapshot, instanceId, ...listenerNotice() })}\n\n`);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        unsubscribe = recents.subscribeFolio(sendSnapshot);
        themeSubscribers.add(sendTheme);
        // Serialize the initial theme with saves so a reconnect cannot send
        // stale colors after a newer committed theme.
        preferenceWrites = preferenceWrites.then(async () => {
          if (!closed) sendTheme(await preferences());
        }).catch(() => {});
        recentsStreamClosers.add(cleanup);
        request.signal.addEventListener("abort", cleanup, { once: true });
        // Legacy readers can still reconnect after an upgrade. Bound their
        // streams so they cannot reserve every browser connection indefinitely.
        send("retry: 5000\n\n");
        expiry = setTimeout(cleanup, 2000);
        heartbeat = setInterval(() => send(": keepalive\n\n"), 20_000);
        void recents.folioSnapshot({ view: "all" }).then(sendSnapshot).catch((cause) => {
          if (!closed) {
            try { controller?.error(cause); } catch { /* already closed */ }
          }
          cleanup();
        });
        if (request.signal.aborted) cleanup();
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers: {
      "cache-control": "no-store",
      "content-type": "text/event-stream; charset=utf-8",
      connection: "keep-alive",
    } });
  }

  /**
   * Handoffs are host-neutral: any signed agent session can run the
   * copied command, and its own host decides delivery. The reader's host is reported, not guessed.
   */
  function agentPrompt(query: URLSearchParams, documentId: string, path: string, target?: HostTarget): Response {
    const roleId = query.get("agentId");
    const additional = query.get("add") === "1";
    if (additional && roleId) throw invalidRequest("Choose either takeover or adding another agent.");
    const subscription = roleId ? hostTurns.subscriptions().find(s => s.documentId === documentId && s.agentId === roleId) : undefined;
    if (roleId && !subscription) throw invalidRequest("This agent waits through turn wait without a Go role. Have it join through a copied Go prompt; then its role can be taken over.");
    if (!roleId && !additional && allTurnAgents(path, documentId).length) throw invalidRequest("This document already has an assigned agent.");
    const handoff = turnHandoffs.create({ documentId, kind: subscription ? "takeover" : "assign", ...(additional ? { additional: true } : {}),
      ...(subscription ? { roleId: subscription.agentId, expectedRecipient: subscription.recipientId ?? subscription.agentId } : {}) });
    return json({ prompt: turnAssignmentPrompt({ handoff: handoff.id, kind: handoff.kind, additional, prefix: profileCommandPrefix(config),
      executable: join(runtimeRoot(), "tether"), shared: query.get("shared") === "1" }), host: readerHost(target) }, { headers: { "cache-control": "no-store" } });
  }

  async function folioRecord(reference: DocumentReference): Promise<PrivateDocumentRow> {
    if (typeof reference !== "string") {
      const record = privateStore.documentById(reference.documentId);
      if (!record) throw Object.assign(new Error("The document record no longer exists."), {code:"folio_entry_missing",status:404});
      return record;
    }
    let path = resolve(reference), record = privateStore.documentForPath(path);
    if (!record) { try { path = await realpath(path); } catch {} record = privateStore.documentForPath(path); }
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

  async function folioOperation(action: string, body: Record<string, unknown>, target?: HostTarget, browser = false): Promise<unknown> {
    const paths = Array.isArray(body.paths) && body.paths.every(p => typeof p === "string") ? body.paths as string[] : typeof body.path === "string" ? [body.path] : [];
    const selected = folioReferences(body);
    if (action === "list") return { ...await recents.folioSnapshot(body as ListFolioOptions), instanceId, ...listenerNotice() };
    if (action === "sync") return recents.retryHostSync(target);
    if (action === "add") {
      if (!paths.length) throw invalidRequest("At least one Markdown path is required.");
      const result = await recents.recordMany(paths, target), go = await agentGoEach(paths, body);
      return go ? { ...result, go } : result;
    }
    if (browser) for (const reference of selected) await folioRecord(reference);
    if (action === "archive" || action === "clear-unpinned") {
      if ((await recents.getRetention()).mode === "immediate" && body.confirmed !== true) throw Object.assign(new Error("Confirm deleting the selected archived data."), { code: "confirmation_required" });
      return action === "archive" ? recents.archive(selected, target) : recents.clearUnpinned(target);
    }
    if (action === "restore") {
      const result = await recents.restore(selected, target), go = await agentGoEach(selected, body);
      return go ? { ...result, go } : result;
    }
    if (action === "pin" || action === "unpin") { return { updated: true, ...await recents.setPinned(selected, action === "pin" && body.pinned !== false) }; }
    if (action === "settings") {
      if (body.retention === undefined) return { retention: await recents.getRetention() };
      if (body.confirmed !== true) throw Object.assign(new Error("Confirm the archive retention change."), { code: "confirmation_required" });
      return recents.setRetention(body.retention as FolioRetention, target);
    }
    if (action === "remove-entry") return recents.delete(selected,target,true);
    if (action === "delete-conversation" || action === "start-fresh" || action === "delete") {
      if (body.confirmed !== true) throw Object.assign(new Error("Confirm deleting the selected conversations."), { code: "confirmation_required" });
      if (action === "delete") return recents.delete(selected, target);
      const records = await Promise.all(selected.map(reference => folioRecord(reference)));
      for (const record of records) { const reference = {documentId:record.id}; agentReads.forget(reference); privateStore.deleteConversation(reference); }
      await recents.refresh();
      return { cleared: records.map(record => record.path), documentIds:records.map(record => record.id) };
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
      const relocated = await service.relink(existing.id,machineId,destination); service.close(relocated);
      await recents.refresh(); await recents.retryHostSync();
      const entry = (await recents.folioSnapshot({view:"all"})).files.find(file => file.id === existing.id)!;
      if (existing.machine_id === privateStore.localMachineId) {
        if (machineId === privateStore.localMachineId) {
          privateStore.db.query("UPDATE reader_views SET path=? WHERE path=?").run(entry.path,existing.path);
        } else views.forgetPath(existing.path);
      }
      return entry;
    }
    if (action === "export") {
      const grants: DocumentSession[] = [];
      try {
        for (const reference of selected) {
          const record = await folioRecord(reference);
          if (record.machine_id === privateStore.localMachineId) await requireFolioFile(record.path);
          grants.push(await service.openById(record.id,{existingReader:true}));
        }
        return await service.exportReviews(grants);
      }
      finally { for (const grant of grants) service.close(grant); }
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

  let releaseNotesOpening = false;
  async function updateRequest(request: Request, suffix: string, target?: HostTarget, documentPath?: string): Promise<Response | undefined> {
      if (request.method === "POST" && ["/api/updates/tetherball/decide", "/api/updates/tetherball/open"].includes(suffix)) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          if (suffix.endsWith("/decide")) {
            await decideTetherballOffer(config, process.env.TETHER_INSTALL_ROOT, await requestJson(request));
          } else {
            // A fixed bundled document, never a caller-supplied filesystem path.
            const grant = await service.open(resolve(runtimeRoot(), "integrations/agents/tetherball/SKILL.md"));
            const launch = await mintView(grant, target);
            try { await hostAdapter.openView({ url: launch.url, path: grant.realPath, documentId: grant.documentId, machineId: grant.machineId, kind: "document", focus: true, target }); }
            catch (cause) { discardView(launch); throw cause; }
          }
          return json({ ok: true });
        } catch (cause) { return codedError(cause, "tetherball_offer_failed", 409); }
      }
      if (request.method === "POST" && suffix === "/api/updates/release-notes/open") {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        // Every open view sees the pending notes; only the first request opens them.
        if (releaseNotesOpening) return json({ opened: false });
        releaseNotesOpening = true;
        try {
          const notes = await releaseNotesDocument(config);
          if (!notes || !(await updates.status()).releaseNotesPending) return json({ opened: false });
          const grant = await service.open(await seedReleaseNotes(config) ?? notes.path);
          const launch = await mintView(grant, target);
          try { await hostAdapter.openView({ url: launch.url, path: grant.realPath, documentId: grant.documentId, machineId: grant.machineId, kind: "document", focus: true, target }); }
          catch (cause) { discardView(launch); throw cause; }
          await writeUpdateState(config, { releaseNotesShown: notes.version });
          return json({ opened: true });
        } catch (cause) { return codedError(cause, "release_notes_failed", 409); }
        finally { releaseNotesOpening = false; }
      }
      if (request.method === "GET" && suffix === "/api/updates/skills") return json(await listAgentSkillReviews(config), { headers: { "cache-control": "no-store" } });
      if (request.method === "POST" && ["/api/updates/skills/read", "/api/updates/skills/decide"].includes(suffix)) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = await requestJson(request);
          if (suffix.endsWith("/read")) return json(await readAgentSkillReview(config, body.id), { headers: { "cache-control": "no-store" } });
          await decideAgentSkillReview(config, body);
          return json({ ok: true });
        } catch (cause) { return codedError(cause, "skill_review_failed", 409); }
      }
      if (request.method === "GET" && suffix === "/api/updates") {
        const status = await updates.status();
        // The Tetherball offer belongs to the current release notes, not every reader or Folio.
        const notes = documentPath ? await releaseNotesDocument(config) : null;
        if (!notes || await realpath(notes.path).catch(() => null) !== documentPath) status.tetherballOffer = null;
        return json(status, { headers: { "cache-control": "no-store" } });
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

  async function restoreReader(view: StoredView): Promise<Session | undefined> {
    const cached = sessions.get(view.id);
    if (cached) return cached;
    const pending = restoring.get(view.id);
    if (pending) return pending;
    const generation = viewGeneration;
    const operation = (async () => {
      let grant: DocumentSession | undefined;
      try {
        if (!view.path || await realpath(view.path) !== view.path) return;
        // Saved authorization follows the canonical path across restarts. Device
        // numbers are mount-local; fresh grants enforce live filesystem checks.
        grant = await service.open(view.path, { existingReader: true });
        const current = views.get(view.id);
        if (stopped || generation !== viewGeneration || !current || current.verifier !== view.verifier || current.path !== view.path) { service.close(grant); return; }
        const session: Session = { id: view.id, grant, cookie: "", verifier: view.verifier, createdAt: view.createdAt, lastSeen: now(), target: view.target };
        sessions.set(view.id, session);
        return session;
      } catch { if (grant) service.close(grant); return; }
    })();
    restoring.set(view.id, operation);
    try { return await operation; } finally { if (restoring.get(view.id) === operation) restoring.delete(view.id); }
  }
  function savedView(id: string, kind: StoredView["kind"]): StoredView | null {
    if (!options.persistentViews) return null;
    const view = views.get(id);
    return view?.kind === kind ? view : null;
  }
  async function sessionFrom(request: Request, pathname: string): Promise<Session | Response> {
    const match = /^\/s\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!match) return error("invalid_session", "The browser session route is invalid.", 404);
    let id: string;
    try { id = decodeURIComponent(match[1]); } catch { return error("invalid_session", "The browser session route is invalid.", 404); }
    let session = sessions.get(id);
    const saved = !session ? savedView(id, "document") : null;
    if (!session && !saved) return error("session_expired", "The browser session has expired.", 401);
    const verifier = session ? session.verifier ?? cookieVerifier(session.cookie) : saved!.verifier;
    if (!checkedLocal && !verifiesCookie(cookieValue(request, "tether_session"), verifier)) return error("unauthorized", "A scoped browser session cookie is required.", 401);
    if (!session) session = await restoreReader(saved!);
    if (!session || (!checkedLocal && (session.verifier ?? cookieVerifier(session.cookie)) !== verifier)) return error("session_expired", "The saved view is no longer available.", 401);
    session.lastSeen = now();
    return session;
  }
  function resumeMatches(id: string, grant: DocumentSession): boolean {
    const cached = sessions.get(id);
    if (cached) return cached.grant.documentId === grant.documentId;
    const view = savedView(id, "document");
    return !!view && view.path === grant.realPath && grant.machineId === privateStore.localMachineId;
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

  async function withControlDocument<T>(body: Record<string, unknown>, operation: (grant: DocumentSession) => Promise<T>): Promise<T> {
    const grant = typeof body.documentId === "string"
      ? await service.openById(body.documentId, { restoreArchived: body.restoreArchived === true })
      : typeof body.path === "string" && body.path.trim()
        ? await service.openLocation(typeof body.machineId === "string" ? body.machineId : privateStore.localMachineId, body.path, { restoreArchived: body.restoreArchived === true })
        : (() => { throw invalidRequest("A document ID or machine-qualified Markdown path is required."); })();
    try { return await operation(grant); }
    finally { service.close(grant); }
  }

  function agentReceipt({ operationId, appliedEventId, appliedSequence, replayed }: MutationReceipt) {
    return { operationId, appliedEventId, appliedSequence, replayed };
  }

  function mutationSummary(document: MutationDocumentSnapshot) {
    return { mutation: agentReceipt(document.mutation) };
  }

  async function browserAnnotation(input: AppendEventInput): Promise<DocumentSnapshot> {
    const result = await service.appendEvent(input);
    await recents.refresh();
    return result;
  }

  type AgentSignature = { id: string; created: boolean; note?: Record<string, unknown> };

  /**
   * Resolve the signing agent for a review, turn or save command, and replace
   * `body.actor` with its ID. `actor` is the requested display name. With
   * `agentId` the agent signs with that ID; with `issueAgentId` the daemon
   * issues one; with neither, a legacy actor string is both ID and name.
   */
  function signAgent(body: Record<string, unknown>): AgentSignature | undefined {
    const requested = typeof body.actor === "string" ? body.actor.trim() : "";
    const hostId = body.agentId === undefined ? undefined : validAgentId(body.agentId);
    delete body.agentId;
    const issue = body.issueAgentId === true;
    delete body.issueAgentId;
    if (!requested) {
      if (hostId) {
        const id = privateStore.identities.signingId(hostId);
        privateStore.identities.touch(id, now());
        body.actor = id;
        return { id, created: false };
      }
      return undefined;
    }
    if (isHumanId(requested)) { body.actor = HUMAN_ID; return { id: HUMAN_ID, created: false }; }
    if (!hostId && !issue) {
      // Legacy clients: the actor string is the ID. Strings the registry can't hold stay unregistered.
      const legacy = body.actor as string;
      if (legacy !== legacy.trim() || legacy.length > MAX_AGENT_ID_LENGTH || /\p{Cc}/u.test(legacy)) return undefined;
      try { return { id: legacy, created: privateStore.identities.claim(legacy, legacy, now()).created }; }
      catch (cause) { if ((cause as { code?: string }).code === "agent_name_taken") throw cause; return undefined; }
    }
    const id = hostId ? privateStore.identities.signingId(hostId) : privateStore.identities.issue();
    if (body.icon !== undefined && typeof body.icon !== "string") throw invalidRequest("An icon name must be a string.");
    const claim = privateStore.identities.claim(id, requested, now(), body.icon as string | undefined);
    body.actor = id;
    if (!hostId) return { id, created: claim.created, note: { id, name: claim.identity.name, issued: true, next: `Tether issued you this agent ID. Pass --agent-id ${id} on every later Tether command.` } };
    if (claim.nameKept) return { id, created: claim.created, note: { id, name: claim.identity.name, next: `The human named you "${claim.identity.name}"; Tether shows that name instead of --actor.` } };
    return { id, created: claim.created };
  }

  /** Run an agent command signed by its identity; an identity created for a failed command is discarded. */
  async function signed<T>(body: Record<string, unknown>, operation: () => Promise<T>): Promise<T> {
    const signature = signAgent(body);
    let result: T;
    try { result = await operation(); }
    catch (cause) { if (signature?.created) privateStore.identities.discard(signature.id); throw cause; }
    return signature?.note && result && typeof result === "object" && !Array.isArray(result) ? { ...result, agent: signature.note } : result;
  }

  const turnIdentifier = (value: unknown, name: string) => {
    if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/.test(value)) throw invalidRequest(`A valid ${name} is required.`);
    return value;
  };
  const allTurnAgents = (path: string, documentId: string) => {
    const hosted = hostTurns.agents(documentId), ids = new Set(hosted.map(agent => agent.agentId));
    return [...hosted, ...turns.agents(path).filter(agent => !ids.has(agent.agentId))];
  };
  const agentChatReceiver = (documentId: string, roleId: string, hostId?: string) => {
    const subscription = hostTurns.subscriptions().find(s => s.documentId === documentId && s.agentId === roleId && s.owner === "local");
    const receiver = privateStore.identities.receiver(roleId);
    if (!subscription || !receiver.startsWith("paseo:") || (subscription.recipientId ?? subscription.agentId) !== receiver || hostId && subscription.hostId !== hostId) return null;
    return { agentId: receiver.slice(6), hostId: subscription.hostId };
  };
  const hostPress = (documentId: string, agentId: string, operationId: string) => {
    const document = privateStore.documentById(documentId);
    const subscription = hostTurns.subscriptions().find(s => s.documentId === documentId && s.agentId === agentId);
    if (document && subscription && (subscription.path !== document.path || subscription.machineId !== document.machine_id)) hostTurns.register({ ...subscription, path: document.path, machineId: document.machine_id });
    return turnRoutes.request(documentId, agentId, operationId);
  };
  /** Name a new role after its document; explicit names fail on collision, generated ones get a deterministic suffix. */
  function claimDocumentRole(roleId: string, title: string, name?: string, icon?: string): void {
    const cleanTitle = title.replace(/[\p{Cc}]/gu, "").trim().slice(0, 44);
    const base = !cleanTitle || isHumanId(cleanTitle) ? "Document agent" : cleanTitle;
    for (let suffix = 1; ; suffix++) {
      try { privateStore.identities.claim(roleId, name ?? (suffix === 1 ? base : `${base} ${suffix}`), now(), icon); return; }
      catch (cause) { if (name !== undefined || (cause as { code?: string }).code !== "agent_name_taken" || suffix >= 1000) throw cause; }
    }
  }
  /**
   * Give an agent session that adds a document to Folio its Go button there. The session's
   * existing role (name, icon, color) is kept; a new role is named like an assigned creator's.
   * Other agents' buttons stay as they are; this one is added alongside. Roles persist while
   * their receiver is unavailable; current reachability controls readiness. Human callers get no result.
   */
  async function agentGo(reference: { path?: string; documentId?: string }, caller: Record<string, unknown>, owner = "local"): Promise<AgentGo | undefined> {
    if (caller.agentId === undefined) return undefined;
    const refuse = (reason: string, message: string): AgentGo => ({ registered: false, reason, message });
    try {
      const recipientId = validAgentId(caller.agentId);
      if (!isSessionIdentity(recipientId)) return refuse("agent_session_required", sessionRequirements.registration);
      const paseo = recipientId.startsWith("paseo:");
      if (paseo ? typeof caller.hostId !== "string" || isLocalHost(caller.hostId) : !isLocalHost(caller.hostId)) return refuse("turn_host_unknown", paseo ? "The agent's Paseo host could not be identified." : "The agent session's host could not be identified.");
      if (!paseo && owner !== "local") return refuse("turn_host_unavailable", "A shared connection delivers Go only to Paseo sessions.");
      const hostId = paseo ? turnIdentifier(caller.hostId, "Paseo daemon ID") : caller.hostId as string;
      if (!hostTurns.connected(owner, hostId)) return refuse("turn_host_unavailable", paseo ? "The Paseo turn adapter is not connected; add the document again after restoring the Tether plugin connection." : "Tether's local turn delivery is not running; add the document again.");
      return await withControlDocument(reference, async grant => {
        const roleId = privateStore.identities.signingId(recipientId);
        let title = basename(grant.path, extname(grant.path));
        if (!privateStore.identities.find(roleId)) title = /^#\s+(.+)$/m.exec((await service.read(grant)).body)?.[1]?.trim() || title;
        const changed = privateStore.db.transaction((): boolean => {
          if (allTurnAgents(grant.path, grant.documentId!).some(agent => agent.agentId === roleId)) { privateStore.identities.touch(roleId, now()); return false; }
          if (privateStore.identities.find(roleId)) privateStore.identities.touch(roleId, now());
          else claimDocumentRole(roleId, title);
          hostTurns.register({ documentId: grant.documentId!, machineId: grant.machineId!, path: grant.path, agentId: roleId, recipientId, hostId, owner, behavior: "steer" });
          return true;
        }).immediate();
        if (changed) await bodyAttribution.sync();
        await localTurns.drive();
        const identity = privateStore.identities.resolve([roleId], now())[0]!;
        const { instruction, ...delivery } = await deliveryReport(hostId, recipientId, owner === "local" ? grant.path : `id:${grant.documentId}`, identity.name);
        return { registered: true, changed, identity, recipientId, instructions: [recipientInstruction(recipientId)], delivery: { ...delivery, message: instruction } };
      });
    } catch (cause) {
      return refuse((cause as { code?: string }).code ?? "go_registration_failed", diagnosticText(cause instanceof Error ? cause.message : String(cause)));
    }
  }
  /** Go results for each added document, in selection order. */
  async function agentGoEach(references: Array<string | { documentId: string }>, caller: Record<string, unknown>, owner = "local") {
    if (caller.agentId === undefined) return undefined;
    const results = [];
    for (const reference of references) results.push({ ...(typeof reference === "string" ? { path: reference } : reference), ...await agentGo(typeof reference === "string" ? { path: reference } : reference, caller, owner) });
    return results;
  }

  /**
   * The host that delivers to a signed agent session: its Paseo daemon, or one Tether drives
   * itself (local push or terminal pull). Never inferred as Paseo for another runtime.
   */
  function recipientHost(recipientId: string, hostId: unknown, owner: string): string {
    if (!isSessionIdentity(recipientId)) throw invalidRequest(sessionRequirements.assignment);
    if (recipientId.startsWith("paseo:")) {
      if (isLocalHost(hostId)) throw invalidRequest("A Paseo session receives Go through its Paseo daemon.");
      return turnIdentifier(hostId, "Paseo daemon ID");
    }
    if (!isLocalHost(hostId)) throw invalidRequest("Tether could not identify this agent session's host. Run the command from the agent session itself.");
    if (owner !== "local") throw handoffFailure("turn_host_unavailable", "A shared connection delivers Go only to Paseo sessions.");
    return hostId;
  }
  const deliveryReport = turnRoutes.report;

  async function handoffOperation(operation: string, body: Record<string, unknown>, owner: string) {
    const handoff = turnHandoffs.read(body.handoff);
    if (operation !== "resume" && operation !== handoff.kind) throw handoffFailure("handoff_kind", `Use turn ${handoff.kind} for this handoff.`);
    const recipientId = validAgentId(body.agentId), hostId = recipientHost(recipientId, body.hostId, owner);
    return withControlDocument({ documentId: handoff.documentId }, async grant => {
      // Read a title before mutation only when a new identity needs a default name.
      const existingId = handoff.kind === "assign" ? privateStore.identities.signingId(recipientId) : undefined;
      let title = basename(grant.path, extname(grant.path));
      if (operation === "assign" && !handoff.receipt && !body.name && existingId && !privateStore.identities.find(existingId)) {
        const doc = await service.read(grant);
        title = /^#\s+(.+)$/m.exec(doc.body)?.[1]?.trim() || title;
      }
      const receipt = privateStore.db.transaction(() => {
        // Re-read after awaits: concurrent invocations may have completed this handoff.
        const current = turnHandoffs.read(handoff.id);
        if (current.receipt) {
          const r = current.receipt;
          if (r.recipientId !== recipientId || r.hostId !== hostId || r.owner !== owner) throw handoffFailure("handoff_used", "Another session used this handoff. Copy a fresh prompt.");
          const subscription = hostTurns.subscriptions().find(s => s.documentId === handoff.documentId && s.agentId === r.roleId);
          if (!subscription || (subscription.recipientId ?? subscription.agentId) !== recipientId || subscription.owner !== owner || subscription.hostId !== hostId)
            throw handoffFailure("agent_role_changed", "This assignment has since changed. Copy a fresh prompt.");
          return r;
        }
        if (operation === "resume") throw handoffFailure("handoff_not_applied", `This handoff has not been applied. Run turn ${handoff.kind} with the same reference.`);
        if (!hostTurns.connected(owner, hostId)) throw handoffFailure("turn_host_unavailable", isLocalHost(hostId) ? "Tether's local turn delivery is not running. Retry this command." : "The Paseo turn adapter is not connected. Restore the Tether plugin connection and retry this command.");
        let roleId: string;
        if (handoff.kind === "takeover") {
          roleId = validAgentId(handoff.roleId);
          if (!hostTurns.subscriptions().some(s => s.documentId === grant.documentId && s.agentId === roleId)) throw handoffFailure("agent_role_changed", "This role is no longer registered here. Copy a fresh prompt.");
          if (hostTurns.subscriptions().some(s => s.agentId !== roleId && (s.recipientId ?? s.agentId) === recipientId)) throw handoffFailure("turn_conflict", "This session already receives another role. Use a separate session for takeover.");
          privateStore.identities.takeOver(roleId, recipientId, validAgentId(handoff.expectedRecipient), now());
          hostTurns.takeOver(roleId, recipientId, hostId, owner, handoff.expectedRecipient!);
        } else {
          if (!handoff.additional && allTurnAgents(grant.path, grant.documentId!).length) throw handoffFailure("turn_slot_filled", "This document already has an agent. Copy a role takeover prompt or use the add-agent flow.");
          roleId = privateStore.identities.signingId(recipientId);
          if (handoff.additional && allTurnAgents(grant.path, grant.documentId!).some(s => s.agentId === roleId)) throw handoffFailure("agent_already_registered", "This session already has a Go button here. Paste the add-agent prompt into a different agent session.");
          const existing = privateStore.identities.find(roleId);
          if (body.name !== undefined && typeof body.name !== "string") throw invalidRequest("The role name must be text.");
          if (body.icon !== undefined && typeof body.icon !== "string") throw invalidRequest("The icon must be a name.");
          if (existing) privateStore.identities.touch(roleId, now());
          else claimDocumentRole(roleId, title, body.name as string | undefined, body.icon as string | undefined);
          hostTurns.register({ documentId: grant.documentId!, machineId: grant.machineId!, path: grant.path, agentId: roleId, recipientId, hostId, owner, behavior: "steer" });
        }
        const applied = { roleId, recipientId, hostId, owner };
        turnHandoffs.complete(current, applied);
        return applied;
      }).immediate();
      const identity = privateStore.identities.resolve([receipt.roleId], now())[0]!;
      const reference = owner === "local" ? grant.path : `id:${grant.documentId}`;
      const delivery = await deliveryReport(receipt.hostId, recipientId, reference, identity.name);
      const result = { identity, recipientId, handoff: handoff.id, outcome: "applied", document: reference, delivery,
        registrations: hostTurns.subscriptions().filter(s => s.agentId === receipt.roleId).map(({ documentId, path, label }) => ({ documentId, path, label })),
        instructions: [
          recipientInstruction(recipientId),
          `Use ${JSON.stringify(identity.name)} for --actor and keep your own session identity and configured connection.`,
          "Read the returned document and threads; follow all continuation arguments and handle each thread before acknowledging the last fully handled pending page’s cursor. Use the same CLI, profile and connection. Acknowledgement records review, not registration.",
          `Adopt the document’s work. ${delivery.instruction} Do not send a turn yourself. Private session memory was not transferred; takeover does not stop work already running in the previous session.`,
        ] };
      try {
        await bodyAttribution.sync();
        const context = await reviewContext(unsignedOperation, { documentId: grant.documentId, actor: receipt.roleId }, "fragments", read => {
          if (read.kind === "thread") return ["thread", reference, read.id, ...(read.continuation ? ["--continuation", read.continuation] : [])];
          if (read.kind === "event") return ["event", reference, read.id, "--offset", String(read.offset)];
          return ["pending", reference, "--actor", identity.name, "--continuation", read.continuation];
        });
        return { ...result, context };
      } catch (cause) {
        return { ...result, warnings: [{ code: "onboarding_incomplete", message: diagnosticText(cause instanceof Error ? cause.message : String(cause)) }],
          resume: ["turn", "resume", handoff.id], instructions: [...result.instructions, "Assignment succeeded; use the resume arguments with the same CLI/profile to retrieve context without repeating assignment."] };
      }
    });
  }

  async function turnOperation(operation: string, body: Record<string, unknown>, owner = "local", canSend = false): Promise<unknown> {
    if (body.handoff !== undefined || operation === "assign" || operation === "resume") return handoffOperation(operation, body, owner);
    if (operation === "adapter") {
      const hostId = turnIdentifier(body.hostId, "host ID");
      if (isLocalHost(hostId)) throw invalidRequest("Tether delivers to this host itself.");
      if (body.action === "lease") {
        const lease = hostTurns.lease(owner, hostId, turnIdentifier(body.instance, "adapter instance"));
        if (owner === "local") for (const legacy of turnStore.restore()) {
          let localHost: string | undefined;
          try { localHost = paseoHost.turnDelivery.chatScope(legacy.agentId)?.host; } catch { continue; }
          const document = privateStore.documentForPath(legacy.path);
          if (localHost !== hostId || !document) continue;
          hostTurns.adopt({ documentId: document.id, path: document.path, machineId: document.machine_id, agentId: legacy.agentId, hostId, owner, label: legacy.label, behavior: "steer" },
            legacy.state !== "ready" && legacy.signalId ? { signalId: legacy.signalId, acceptedAt: legacy.acceptedAt, reason: legacy.reason } : undefined);
          turns.unregister(legacy.path, legacy.agentId);
        }
        return lease;
      }
      if (body.action === "document-menu") {
        if (owner !== "local") throw invalidRequest("Document menus require this machine's profile.");
        const input = body.input as Record<string, unknown>;
        if (!input || !goDocumentActions.some(action => action === input.action)) throw invalidRequest("Unknown document menu action.");
        if (typeof input.documentId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.documentId)) throw invalidRequest("A document ID is required.");
        const document = await folioRecord({ documentId: input.documentId });
        const target = { host: PASEO_HOST, hostId, workspaceId: turnIdentifier(input.workspaceId, "workspace") };
        const action = String(input.action);
        if (action === "copy-path") return { copiedPath: formatMachinePath(document.path, privateStore.machines.get(document.machine_id)) };
        if (action === "reveal" || action === "default") {
          const path = await folioFile({ documentId: document.id });
          if (action === "reveal") {
            if (!hostAdapter.revealFile) throw invalidRequest("Reveal is unavailable.");
            await hostAdapter.revealFile(path);
          } else await hostAdapter.openExternal(path);
          return {};
        }
        if (action === "archive" && (await recents.getRetention()).mode === "immediate" && input.confirmed !== true) return { confirmationRequired: true };
        // Construct the payload: client paths, targets, batches and unrelated options never cross this boundary.
        await folioOperation(action, { documentId: document.id, ...(input.confirmed === true ? { confirmed: true } : {}) }, target, true);
        return {};
      }
      if (body.action === "agent-menu") {
        if (owner !== "local") throw invalidRequest("Agent menus require this machine's profile.");
        const input = body.input as Record<string, unknown>;
        if (!input || typeof input.documentId !== "string") throw invalidRequest("A document is required.");
        const document = await folioRecord({ documentId: input.documentId });
        const target = { host: PASEO_HOST, hostId, workspaceId: turnIdentifier(input.workspaceId, "workspace") };
        if (input.action === "prompt") {
          const query = new URLSearchParams(input.additional === true ? { add: "1" } : { agentId: validAgentId(input.agentId) });
          return agentPrompt(query, document.id, document.path).json();
        }
        const route = { go: "/turn", remove: "/agent-remove", rename: "/identities/rename", reach: "/agent-reach", send: "/agent-reach", "chat-available": "/agent-chat", chat: "/agent-chat" }[String(input.action)];
        if (!route) throw invalidRequest("Unknown agent menu action.");
        if (input.action === "rename" && !allTurnAgents(document.path, document.id).some(a => a.agentId === input.agentId)) throw invalidRequest("This role is not registered on the document.");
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
        hostTurns.reportInventory(owner, hostId, turnIdentifier(body.token, "lease token"), inventory);
        return { updated: true };
      }
      if (body.action === "created") return hostTurns.created(owner, hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"), validAgentId(body.agentId));
      if (body.action === "release") { hostTurns.release(owner, hostId, turnIdentifier(body.token, "lease token")); return { released: true }; }
      if (body.action === "availability") {
        hostTurns.availability(owner, hostId, turnIdentifier(body.token, "lease token"), validAgentId(body.agentId), typeof body.reason === "string" ? body.reason.slice(0, 400) : undefined);
        return { updated: true };
      }
      if (body.action === "note") {
        const wait = body.wait;
        if (typeof body.reason !== "string" || body.reason.length > 400 || (wait !== undefined &&
          (!wait || typeof wait !== "object" || Array.isArray(wait) || Object.keys(wait).some(key => key !== "agentWorking") || (wait as { agentWorking?: unknown }).agentWorking !== true))) {
          throw invalidRequest("Invalid host wait explanation.");
        }
        hostTurns.note(owner, hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"), body.reason, wait as { agentWorking: true } | undefined);
        return { updated: true };
      }
      if (body.action === "verify") {
        hostTurns.verify(owner, hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"));
        return { verified: true };
      }
      if (body.action === "behavior") {
        if (!["steer", "interrupt", "queue"].includes(String(body.behavior))) throw invalidRequest("Invalid send behavior.");
        hostTurns.behavior(owner, hostId, validAgentId(body.agentId), body.behavior as "steer" | "interrupt" | "queue");
        return { updated: true };
      }
      if (!["claim", "accepted", "completed", "failed", "uncertain"].includes(String(body.action))) throw invalidRequest("Invalid host receipt action.");
      const signal = hostTurns.update(owner, hostId, turnIdentifier(body.token, "lease token"), turnIdentifier(body.signalId, "signal ID"), body.action as "claim" | "accepted" | "completed" | "failed" | "uncertain", { position: body.position, reason: typeof body.reason === "string" ? body.reason : undefined });
      await bodyAttribution.sync();
      const scope = { host: signal.hostId, agent: (signal.recipientId ?? signal.agentId).slice(6) };
      const submission = chatStore.operate({ ...scope, operation: { kind: "read" } }).submission;
      if (submission?.id === signal.signalId) {
        if (body.action === "claim") chatStore.operate({ ...scope, operation: { kind: "dispatch", id: signal.signalId, messageId: signal.signalId, text: signal.text, options: { messageId: signal.signalId, activeTurnBehavior: signal.behavior === "queue" ? "steer" : signal.behavior } } });
        if (body.action === "accepted") chatStore.operate({ ...scope, operation: { kind: "accepted", id: signal.signalId, messageId: signal.signalId } });
      }
      return signal;
    }
    if (operation === "takeover") return withControlDocument(body, async grant => {
      const roleId = validAgentId(body.roleId), recipientId = validAgentId(body.agentId);
      const expectedRecipient = validAgentId(body.expectedRecipient);
      const hostId = turnIdentifier(body.hostId, "Paseo daemon ID");
      if (!recipientId.startsWith("paseo:")) throw invalidRequest("Role takeover currently requires a Paseo receiving session.");
      if (!hostTurns.subscriptions().some(s => s.documentId === grant.documentId && s.agentId === roleId)) throw invalidRequest("This role is not registered on the document.");
      if (hostTurns.subscriptions().some(s => s.agentId !== roleId && (s.recipientId ?? s.agentId) === recipientId)) throw invalidRequest("This session already receives another role. Use a separate session for takeover.");
      const identity = privateStore.db.transaction(() => {
        const result = privateStore.identities.takeOver(roleId, recipientId, expectedRecipient, now());
        hostTurns.takeOver(roleId, recipientId, hostId, owner, expectedRecipient);
        return result;
      }).immediate();
      await bodyAttribution.sync();
      return { identity, recipientId, instructions: [recipientInstruction(recipientId), ...takeoverInstructions(identity, owner === "local" ? grant.path : `id:${grant.documentId}`)],
        registrations: hostTurns.subscriptions().filter(s => s.agentId === roleId).map(({ documentId, path, label }) => ({ documentId, path, label })) };
    });
    if (operation === "register") {
      const recipientId = validAgentId(body.agentId);
      return withControlDocument(body, async grant => {
        if (body.ifEmpty === true && allTurnAgents(grant.path, grant.documentId!).length) throw Object.assign(new Error("This document already has an agent. Copy its role takeover prompt or use the separate add-agent flow."), { code: "turn_slot_filled", status: 409 });
        return signed(body, async () => {
          const agentId = validAgentId(body.actor);
          if (!recipientId.startsWith("paseo:")) throw invalidRequest("This host needs turn wait.");
          const hostId = turnIdentifier(body.hostId, "Paseo daemon ID");
          if (body.label !== undefined && (typeof body.label !== "string" || body.label.length > MAX_LABEL_LENGTH)) throw invalidRequest("Invalid turn label.");
          hostTurns.register({ documentId: grant.documentId!, machineId: grant.machineId!, path: grant.path, agentId, recipientId, hostId, owner,
            label: body.label as string | undefined, behavior: "steer" });
          turns.unregister(grant.path, agentId);
          await bodyAttribution.sync();
          return { registration: hostTurns.agents(grant.documentId!).find(s => s.agentId === agentId), identity: privateStore.identities.resolve([agentId], now())[0] };
        });
      });
    }
    return withControlDocument(body, async grant => {
      if (operation === "status") return { agents: allTurnAgents(grant.path, grant.documentId!), availableIcons: privateStore.identities.availableIcons(now()), identityRevision: privateStore.identities.revision() };
      const agentId = operation === "unregister" ? privateStore.identities.signingId(validAgentId(body.agentId)) : validAgentId(body.agentId);
      if (operation === "unregister") {
        return unregisterAgent(grant.documentId!, grant.path, agentId, owner);
      }
      if (operation === "send") {
        if (!canSend) throw Object.assign(new Error("Only a human reader or explicitly authorized CLI may start a turn."), { status: 403, code: "human_action_required" });
        return hostPress(grant.documentId!, agentId, turnIdentifier(body.operationId, "operation ID"));
      }
      if (operation === "cancel") {
        if (!canSend) throw Object.assign(new Error("Cancelling a queued turn requires the reader or an authorized CLI."), { status: 403, code: "human_action_required" });
        const signal = hostTurns.cancel(grant.documentId!, agentId, turnIdentifier(body.signalId, "signal ID"));
        return { cancelled: true, signalId: signal.signalId };
      }
      throw invalidRequest("Unknown turn operation.");
    });
  }

  /** The one path for the CLI and the agent tools; a failure leaves with its outcome and retry safety. */
  async function operationDispatch(pathname: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      if (pathname.startsWith("/control/folio/")) {
        validateControlInput(body, pathname);
        return await folioOperation(pathname.slice("/control/folio/".length), body, hostTarget(body.target));
      }
      return await documentOperation(pathname, body);
    } catch (cause) {
      if (!cause || typeof cause !== "object") throw cause;
      const failure = cause as { status?: unknown; details?: unknown };
      const command = operationRoute(pathname)?.command;
      const status = typeof failure.status === "number" ? failure.status : 500;
      failure.details = withErrorFacts(status, failure.details, { read: command ? commandReadsOnly(command) : false, replayable: typeof body.operationId === "string" });
      throw cause;
    }
  }

  async function documentOperation(pathname: string, body: Record<string, unknown>): Promise<unknown> {
    validateControlInput(body, pathname);
    const table = operationRoute(pathname)?.command;
    if (table ? commandSigned(table) : /^\/control\/(?:review\/(?:edit|delete|reanchor)|document\/save)$/.test(pathname)) return signed(body, () => unsignedOperation(pathname, body));
    return unsignedOperation(pathname, body);
  }

  async function controlRecord(body: Record<string, unknown>): Promise<{ documentId: string }> {
    const reference = typeof body.documentId === "string" ? {documentId:body.documentId} : typeof body.path === "string" ? body.path : undefined;
    if (!reference) throw invalidRequest("A registered document ID or local path is required.");
    return { documentId: (await folioRecord(reference)).id };
  }

  function readSource<T>(body: Record<string, unknown>, read: (document: { documentId: string }, source: string) => T): Promise<T> {
    return withControlDocument(body, async grant => read({ documentId: grant.documentId! }, await service.exportExact(grant)));
  }

  function appendReview(grant: DocumentSession, body: Record<string, unknown>, action: string) {
    const type = action === "acknowledge" ? "ack" : action;
    return service.appendEvent({
      session: grant,
      expectedBodyRevision: expectedBodyRevision(body), evidenceData: body.evidenceData, currentVisualRevision: body.currentVisualRevision,
      event: selectEvent({ ...body, type, ...(type === "edit" ? { body: textBody(body) } : {}) }, type),
      cursor: typeof body.cursor === "string" ? body.cursor : undefined,
      consumer: typeof body.consumer === "string" ? body.consumer : undefined,
      operationId: typeof body.operationId === "string" ? body.operationId : undefined,
      expectedThreadSequence: typeof body.expectedThreadSequence === "number" ? body.expectedThreadSequence : undefined,
      expectedLedgerRevision: typeof body.expectedLedgerRevision === "string" ? body.expectedLedgerRevision : undefined,
    }).then(mutationSummary);
  }

  // Operation-table HTTP routes. checkOperationInput has verified the fields each one requires.
  type OperationBody = Record<string, any>;
  const review = (action: string) => (body: OperationBody) => withControlDocument(body, grant => appendReview(grant, body, action));
  const operationHandlers: Record<string, (body: OperationBody) => Promise<unknown>> = {
    "/control/review/pending": body => readSource(body, (document, source) => agentReads.pending(document, source, { ...body, consumer: body.consumer ?? body.actor })),
    "/control/review/thread": body => readSource(body, (document, source) => agentReads.thread(document, source, body.threadId, body)),
    "/control/review/event": async body => agentReads.event(await controlRecord(body), body.eventId, body),
    "/control/review/quote-candidates": body => readSource(body, (_, source) => quoteCandidates(source, body.quote, body)),
    "/control/document/outline": body => readSource(body, (document, source) => agentReads.outline(document, source, body)),
    "/control/document/context": body => readSource(body, (document, source) => agentReads.context(document, source, body.threadId, body)),
    "/control/document/diff": body => readSource(body, (document, source) => agentReads.diff(document, source, body.fromRevision, body)),
    "/control/document/read": body => withControlDocument(body, async grant => {
      const doc = await service.read(grant);
      const document = { documentId:grant.documentId,machineId:grant.machineId,locationVersion:grant.locationVersion,path: doc.path, title: privateStore.documentById(grant.documentId)?.title ?? basename(doc.path), body: doc.body, bodyRevision: doc.bodyRevision, conversationRevision: doc.ledgerRevision };
      return body.pageMode === "whole" ? agentReads.body(document, body) : { ...document, review: agentReads.threads({ documentId: grant.documentId! }, doc.body) };
    }),
    "/control/review/comment": body => withControlDocument(body, async grant => {
      const requestFingerprint = { type: "comment", actor: body.actor, body: body.body, quote: body.quote, ...(body.prefix !== undefined ? { prefix: body.prefix } : {}), ...(body.suffix !== undefined ? { suffix: body.suffix } : {}), ...(body.candidateId ? { candidateId: body.candidateId } : {}), ...(body.expectedBodyRevision ? { expectedBodyRevision: body.expectedBodyRevision } : {}) };
      if (typeof body.operationId === "string") {
        const replay = await service.mutationReceipt(grant, body.operationId, requestFingerprint);
        if (replay) {
          const comment = replay.annotations.events.find(event => (event as CommentEvent).id === replay.mutation.appliedEventId) as CommentEvent;
          return { ...mutationSummary(replay), selection: selection(comment.anchor, replay.body) };
        }
      }
      const doc = await service.read(grant);
      if ((body.candidateId || body.expectedBodyRevision) && body.expectedBodyRevision !== doc.bodyRevision) throw new DocumentConflictError("The quote candidate requires the current body revision.", { currentBodyRevision: doc.bodyRevision });
      const anchor = anchorForQuote(doc.body, body.quote, doc.bodyRevision, { prefix: body.prefix, suffix: body.suffix, candidateId: body.candidateId });
      const saved = await service.appendComment({ session: grant, actor: body.actor, body: body.body, requestFingerprint, anchor, expectedBodyRevision: doc.bodyRevision, operationId: typeof body.operationId === "string" ? body.operationId : undefined });
      return { ...mutationSummary(saved), selection: selection(anchor, saved.body) };
    }),
    "/control/review/reply": review("reply"),
    "/control/review/resolve": review("resolve"),
    "/control/review/reopen": review("reopen"),
    "/control/review/acknowledge": review("acknowledge"),
  };

  async function unsignedOperation(pathname: string, body: Record<string, unknown>): Promise<unknown> {
    if (pathname === "/control/document/create") {
      if (body.machineId !== undefined || body.documentId !== undefined) throw invalidRequest("Creation requires a new local path.");
      if (typeof body.body !== "string") throw invalidRequest("Creation requires Markdown body text.");
      const path = await creationPath(body.path);
      if (privateStore.documentForPath(path)) throw handoffFailure("document_exists", "This path already has a Tether record. Restore or relocate that document instead of claiming it as new.");
      const recipientId = typeof body.agentId === "string" ? validAgentId(body.agentId) : undefined;
      const hosted = isSessionIdentity(recipientId) && (recipientId.startsWith("paseo:") ? !isLocalHost(body.hostId) : isLocalHost(body.hostId));
      if (hosted) {
        const hostId = recipientHost(recipientId, body.hostId, "local");
        if (!hostTurns.connected("local", hostId)) throw handoffFailure("turn_host_unavailable", isLocalHost(hostId) ? "Tether's local turn delivery is not running. No file was created." : "Restore the Tether plugin connection and retry creation. No file was created.");
      }
      await createMarkdown(path, body.body);
      // Once published, preserve the file and report partial setup explicitly.
      let handoff: string | undefined;
      try {
        const document = await withControlDocument({ path }, async grant => {
          if (hosted) handoff = turnHandoffs.create({ kind: "assign", documentId: grant.documentId! }).id;
          const doc = await service.read(grant);
          return { documentId: grant.documentId, path, bodyRevision: doc.bodyRevision };
        });
        const registration = await recents.record(path);
        if (!hosted) return { ...document, created: true, outcome: "applied", go: { registered: false, reason: "agent_session_required", message: sessionRequirements.creation }, hostSynchronized: registration.hostSynchronized };
        const assigned = await handoffOperation("assign", { ...body, handoff }, "local");
        return { ...document, ...assigned, created: true, go: { registered: true }, hostSynchronized: registration.hostSynchronized };
      } catch (cause) {
        return { path, created: true, outcome: "partially_applied", go: { registered: false },
          warnings: [{ code: "creator_setup_incomplete", message: diagnosticText(cause instanceof Error ? cause.message : String(cause)) }],
          ...(handoff ? { handoff, resume: ["turn", "assign", handoff, ...(typeof body.name === "string" ? ["--name", body.name] : []), ...(typeof body.icon === "string" ? ["--icon", body.icon] : [])] } : {}),
          instructions: ["The file was created. Do not recreate or overwrite it. Resume assignment with the returned command arguments, using the same CLI and profile; use recents add if Folio registration failed."] };
      }
    }
    if (pathname === "/control/document/move") {
      if (typeof body.path !== "string" || typeof body.target !== "string") throw invalidRequest("Move requires source and destination paths.");
      const result = await service.move(body.path, body.target);
      await recents.refresh();
      return result;
     }
    if (pathname === "/control/review/operation") {
      if (typeof body.operationId !== "string") throw invalidRequest("An operation ID is required.");
      const result = privateStore.lookupMutation(await controlRecord(body), body.operationId);
      return { ...result, receipt: result.receipt ? agentReceipt(result.receipt) : null };
    }
    const table = operationRoute(pathname)?.command;
    if (table) checkOperationInput(table, body);
    const handler = operationHandlers[pathname];
    const result = handler ? await handler(body) : await withControlDocument(body, async (grant) => {
      if (pathname === "/control/review/visual") {
        if (typeof body.threadId !== "string") throw invalidRequest("Visual retrieval requires threadId.");
        return service.visual(grant, body.threadId, (body.mode ?? "overview") as "overview", Number(body.offset ?? 0), body.history === undefined ? undefined : Number(body.history));
      }
      if (pathname === "/control/review/threads") return agentReads.threads({ documentId: grant.documentId! }, await service.exportExact(grant), body);
      if (pathname === "/control/document/save") {
        if (typeof body.body !== "string" || typeof body.expectedBodyRevision !== "string") throw invalidRequest("Document save requires body and expectedBodyRevision.");
        await bodyAttribution.flush();
        const saved = await service.saveBody({ session: grant, body: body.body, authorId: typeof body.actor === "string" ? body.actor : null, expectedBodyRevision: body.expectedBodyRevision, expectedLocationVersion: typeof body.expectedLocationVersion === "number" ? body.expectedLocationVersion : undefined });
        return { documentId: saved.documentId, machineId: saved.machineId, locationVersion: saved.locationVersion, path: saved.path, bodyRevision: saved.bodyRevision };
      }
      const action = /^\/control\/review\/(edit|delete|reanchor)$/.exec(pathname)?.[1];
      if (!action) throw invalidRequest("Control endpoint not found.");
      if (typeof body.actor !== "string" || !body.actor.trim()) throw invalidRequest(`Review ${action} requires actor.`);
      if (action !== "reanchor" && (typeof body.threadId !== "string" || typeof body.targetId !== "string" || (action === "edit" && !textBody(body)))) throw invalidRequest("Edit/delete requires threadId, targetId, and edit text.");
      if (action === "reanchor" && (typeof body.threadId !== "string" || !body.threadId)) throw invalidRequest("A reanchor event needs threadId.");
      return appendReview(grant, body, action);
    });
    if (pathname.startsWith("/control/review/") && (table ? !commandReadsOnly(table) : !["threads", "visual"].includes(pathname.split("/").at(-1)!))) await recents.refresh();
    return result;
  }

  const imageAssets = new ImageAssets();

  async function unregisterAgent(documentId: string, path: string, agentId: string, owner = "local") {
    const removed = hostTurns.unregister(documentId, agentId, owner) || turns.unregister(path, agentId);
    await bodyAttribution.sync();
    return { removed };
  }

  async function agentRequest(request: Request, apiPath: string, document: { id: string; path: string }, target?: HostTarget): Promise<Response | undefined> {
    if (apiPath === "/agent-remove" && request.method === "POST") {
      const body = await requestJson(request);
      return json(await unregisterAgent(document.id, document.path, validAgentId(body.agentId)));
    }
    if (apiPath === "/agent-reach" && ["GET", "POST"].includes(request.method)) {
      const hostId = target?.host === PASEO_HOST ? target.hostId : undefined;
      const workspaceId = hostId ? target?.workspaceId : undefined;
      const inventory = hostId && workspaceId ? hostTurns.inventory("local", hostId) : undefined;
      const registrations = hostTurns.subscriptions().filter(s => s.owner === "local");
      const documentAgents = allTurnAgents(document.path, document.id);
      const names = new Map(privateStore.identities.resolve([...new Set([...registrations, ...documentAgents].map(s => s.agentId))], now()).map(i => [i.id, i.name]));
      const choices = agentChoices({ documentId: document.id, registrations, names, documentAgents, inventory, hostId, workspaceId });
      if (request.method === "GET") return json(choices, { headers: { "cache-control": "no-store" } });
      if (!hostId || !inventory || !workspaceId) throw invalidRequest("Agent delivery requires a connected Paseo workspace.");
      const body = await requestJson(request);
      const create = body.create === true;
      const agentId = create ? "paseo:new" : validAgentId(body.agentId);
      if (create ? !choices.create : !choices.groups.some(g => g.agents.some(a => a.id === agentId && !a.disabled))) throw invalidRequest("This agent is unavailable in this workspace.");
      const handoff = await agentPrompt(new URLSearchParams({ add: "1" }), document.id, document.path).json() as { prompt: string };
      const template = registrations.find(s => s.documentId === document.id && s.hostId === hostId && inventory.agents.some(a => a.id === (s.recipientId ?? s.agentId)));
      const signal = hostTurns.invite({ documentId: document.id, path: document.path, machineId: privateStore.localMachineId,
        agentId, hostId, owner: "local", operationId: turnIdentifier(body.operationId, "operation ID"), text: handoff.prompt,
        ...(create ? { create: { workspaceId, templateId: template ? template.recipientId ?? template.agentId : undefined } } : {}) });
      return json({ queued: true, signalId: signal.signalId });
    }
    if (apiPath === "/agent-chat" && (request.method === "GET" || request.method === "POST")) {
      const body = request.method === "POST" ? await requestJson(request) : Object.fromEntries(new URL(request.url).searchParams);
      const roleId = validAgentId(body.roleId);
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
      if (hostTurns.agents(document.id).some(s => s.agentId === agentId)) {
        const signal = await hostPress(document.id, agentId, body.operationId === undefined ? crypto.randomUUID() : turnIdentifier(body.operationId, "operation ID"));
        return json({ signalId: signal.signalId, agentId, ...hostTurns.agents(document.id).find(s => s.agentId === agentId) });
      }
      const press = turns.request(document.path, agentId);
      const name = () => privateStore.identities.resolve([agentId], now())[0]!.name;
      if (press === "unavailable") return error("agent_unavailable", turns.agents(document.path).find(agent => agent.agentId === agentId)?.reason ?? `${name()} is not waiting on this document.`, 409);
      if (press === "working") return error("agent_working", `${name()} is still taking its turn.`, 409);
      return json(press);
    }
    if (apiPath === "/turn-cancel" && request.method === "POST") {
      const body = await requestJson(request);
      const signal = hostTurns.cancel(document.id, validAgentId(body.agentId), turnIdentifier(body.signalId, "signal ID"));
      return json({ cancelled: true, signalId: signal.signalId });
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
      pickerAvailable: Boolean(pickFiles), locateFiles: Boolean(pickFiles),
    };
  }

  async function sessionApi(request: Request, session: Session, path: string): Promise<Response> {
    const apiPath = path.replace(/^\/s\/[^/]+\/api/, "") || "/";
    const stateChanging = request.method !== "GET" && request.method !== "HEAD";
    if (stateChanging && !sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
    try {
      const locationVersion = request.headers.get("x-tether-location-version") ?? new URL(request.url).searchParams.get("locationVersion");
      if (locationVersion !== null && Number(locationVersion) !== session.grant.locationVersion) throw Object.assign(new Error("The document location changed. Reopen this reader."),{code:"stale_location",status:409});
      if (session.shared && locationVersion === null && (apiPath === "/file" && request.method === "PUT" || apiPath === "/verify-save" && request.method === "POST")) throw invalidRequest("The reader's original location version is required.");
      if (apiPath === "/theme-events" && request.method === "GET") {
        const id = themeClient(request, session.target);
        const encoder = new TextEncoder();
        let cleanup = () => {};
        const stream = new ReadableStream({ start(controller) {
          let closed = false, last = "";
          const send = async (base: AppPreferences) => {
            const value = JSON.stringify(displayPreferences(await hostThemes.preferences(id, base)));
            if (closed || value === last) return;
            last = value;
            controller.enqueue(encoder.encode(`event: preferences\ndata: ${value}\n\n`));
          };
          const timer = setInterval(() => { if (!closed) controller.enqueue(encoder.encode(": heartbeat\n\n")); }, 20000);
          cleanup = () => { if (closed) return; closed = true; clearInterval(timer); clearTimeout(expiry); themeSubscribers.delete(send); recentsStreamClosers.delete(cleanup); request.signal.removeEventListener("abort", cleanup); try { controller.close(); } catch {} };
          controller.enqueue(encoder.encode("retry: 5000\n\n"));
          const expiry = setTimeout(() => cleanup(), 2000);
          themeSubscribers.add(send); recentsStreamClosers.add(cleanup); request.signal.addEventListener("abort", cleanup, { once: true });
          void preferenceWrites.then(async () => send(await preferences()));
        }, cancel() { cleanup(); } });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
      }
      if (apiPath === "/folio-options" && request.method === "GET") return json({ ...folioOptions(session.target), embedded: session.target?.host === PASEO_HOST && session.target.surface === "panel", apiBase: "folio/api", settingsUrl: "folio/settings" });
      if (apiPath === "/bootstrap" && request.method === "GET") {
        const document = await service.read(session.grant);
        const basePreferences = await preferences();
        return json({ protocol: PROTOCOL_VERSION, sessionId: session.id, sharedReader:session.shared === true, draft: session.shared ? null : views.draft(session.id), tableLayouts: session.shared ? [] : views.tableLayouts(session.id), scroll: session.shared ? 0 : views.position(session.id), zoom: session.shared ? basePreferences.defaultDocumentZoom ?? 100 : views.zoom(session.id, basePreferences.defaultDocumentZoom ?? 100), document: { ...document, machine: privateStore.machines.get(session.grant.machineId) }, directoryPicker: !session.shared && Boolean(pickMoveDirectory), capabilities: {...hostAdapter.capabilities(session.target),...(session.grant.machineId !== privateStore.localMachineId ? {revealFile:false} : {})}, updateControls: true, preferences: displayPreferences(await hostThemes.preferences(themeClient(request, session.target), basePreferences)), actor: options.actor ?? "assistant" });
      }
      if (apiPath === "/machine" && request.method === "GET") return json({ machine: privateStore.machines.get(session.grant.machineId) });
      if (apiPath === "/revisions" && request.method === "GET") {
        const from = new URL(request.url).searchParams.get("from");
        if (!from || !/^sha256:[a-f0-9]{64}$/.test(from)) throw invalidRequest("A body revision is required.");
        await bodyAttribution.flush();
        return json(await service.revisionChain(session.grant, from), { headers: { "cache-control": "no-store" } });
      }
      if (apiPath === "/seen" && request.method === "POST") {
        const body = await requestJson(request);
        if (body.focused !== true || body.visible !== true) return json({ saved: false });
        if (typeof body.bodyRevision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.bodyRevision) || !Number.isSafeInteger(body.threadSequence) || (body.threadSequence as number) < 0) throw invalidRequest("A seen marker needs a body revision and thread sequence.");
        const saved = await service.markSeen(session.grant, { bodyRevision: body.bodyRevision, threadSequence: body.threadSequence as number });
        if (saved) await recents.refresh();
        return json({ saved });
      }
      if (apiPath === "/reviewed" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.bodyRevision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.bodyRevision)) throw invalidRequest("A body revision is required.");
        return json({ saved: privateStore.bodyRevisions.reviewed(session.grant.documentId, body.bodyRevision) });
      }
      if (apiPath === "/history" && request.method === "GET") {
        const query: Record<string,unknown> = Object.fromEntries(new URL(request.url).searchParams);
        for (const key of ["limit","maxBytes","beforeSequence"]) if (query[key] !== undefined) query[key] = Number(query[key]);
        validateControlInput(query,"/control/document/history");
        return json(service.history(session.grant.documentId,query));
      }
      if (apiPath === "/verify-save" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.body !== "string" || typeof body.expectedBodyRevision !== "string") throw invalidRequest("Verification requires attempted text and its original base revision.");
        await service.barrier(session.grant);
        const document = await service.read(session.grant);
        return json({outcome:document.body === body.body ? "matches_edit" : document.bodyRevision === body.expectedBodyRevision ? "matches_base" : "diverged",document});
      }
      if (apiPath === "/position" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.scroll !== "number" || !Number.isFinite(body.scroll) || body.scroll < 0) throw invalidRequest("Invalid reader position.");
        if (body.zoom !== undefined && (typeof body.zoom !== "number" || !Number.isFinite(body.zoom) || body.zoom < 75 || body.zoom > 175)) throw invalidRequest("Invalid reader zoom.");
        if (session.shared) return json({saved:false,local:true});
        if (body.tableLayouts !== undefined && !validTableLayouts(body.tableLayouts)) throw invalidRequest("Invalid table layouts.");
        views.savePosition(session.id, body.scroll, body.zoom as number | undefined);
        if (body.tableLayouts !== undefined) views.saveTableLayouts(session.id, body.tableLayouts);
        return json({ saved: true });
      }
      if (apiPath === "/draft" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.body !== "string" || body.body.length > 8_000_000 || typeof body.baseRevision !== "string") return error("invalid_request", "Invalid draft.", 400);
        if (session.shared) return json({saved:false,persistent:false});
        views.saveDraft(session.id, { body: body.body, baseRevision: body.baseRevision, scroll: typeof body.scroll === "number" && Number.isFinite(body.scroll) ? Math.max(0, body.scroll) : 0, updatedAt: now() });
        return json({ saved: true });
      }
      if (apiPath === "/draft" && request.method === "DELETE") { views.clearDraft(session.id); return json({ cleared: true }); }
      if (apiPath === "/export" && request.method === "POST") return json(await service.exportReviews([session.grant]));
      if (apiPath === "/file" && request.method === "GET") {
        const value = await service.read(session.grant);
        const etag = `"${value.bodyRevision}:${value.ledgerRevision}:${privateStore.acknowledgementRevision({ documentId: session.grant.documentId })}"`;
        const headers = { etag, "cache-control": "no-store" };
        if (!sessions.has(session.id)) return error("session_expired", "Session revoked.", 401);
        return request.headers.get("if-none-match") === etag ? new Response(null, { status: 304, headers }) : json(value, { headers });
      }
      if (apiPath === "/visual-source" && request.method === "GET") {
        await service.barrier(session.grant);
        return json({ revision: imageAssets.loadedRevision(session.grant, new URL(request.url).searchParams.get("src") ?? "") ?? null });
      }
      if (apiPath === "/image" && request.method === "POST") {
        if (locationVersion === null) throw invalidRequest("The reader's original location version is required.");
        const upload = await readImageUpload(request);
        return json({ source: await service.uploadImage(session.grant, upload) });
      }
      if (apiPath === "/image" && request.method === "GET") {
        const source = new URL(request.url).searchParams.get("src") ?? "";
        const asset = await service.image(session.grant, source);
        imageAssets.record(session.grant, source, asset.etag);
        return imageResponse(asset, request);
      }
      if (apiPath === "/file" && request.method === "PUT") {
        const body = await requestJson(request);
        const content = typeof body.content === "string" ? body.content : typeof body.body === "string" ? body.body : undefined;
        const expected = expectedBodyRevision(body);
        if (content === undefined || !expected) return error("invalid_request", "A body and expectedBodyRevision are required.", 400);
        await bodyAttribution.flush();
        return json(await service.saveBody({ session: session.grant, body: content, authorId: HUMAN_ID, expectedBodyRevision: expected, expectedLocationVersion:typeof body.expectedLocationVersion === "number" ? body.expectedLocationVersion : undefined }));
      }
      if (apiPath === "/annotations" && request.method === "GET") {
        const actor = new URL(request.url).searchParams.get("actor") ?? options.actor ?? "assistant";
        const pending = await service.pendingRead(session.grant, actor);
        return json(pending);
      }
      if (apiPath === "/annotations/pending" && (request.method === "GET" || request.method === "POST")) {
        const body = request.method === "POST" ? await requestJson(request) : {};
        const actor = typeof body.actor === "string" ? body.actor : new URL(request.url).searchParams.get("actor") ?? options.actor ?? "assistant";
        return json(await service.pendingRead(session.grant, actor));
      }
      if (apiPath === "/annotations/thread" && request.method === "GET") {
        const threadId = new URL(request.url).searchParams.get("threadId") ?? new URL(request.url).searchParams.get("id");
        if (!threadId) return error("invalid_request", "A thread ID is required.", 400);
        return json(await service.thread(session.grant, threadId));
      }
      if (apiPath === "/annotations/evidence" && request.method === "GET") {
        const id = new URL(request.url).searchParams.get("threadId") ?? "";
        return new Response(new Uint8Array(await service.evidence(session.grant, id)), { headers: { "content-type": "image/png", "cache-control": "private, no-store" } });
      }
      const action = /^\/annotations\/(reply|resolve|reopen|edit|delete|reanchor|acknowledge)$/.exec(apiPath)?.[1];
      if (action && request.method === "POST") {
        const body = await requestJson(request);
        let event: AnnotationEventInput;
        if (action === "reply") {
          if (!textBody(body) || typeof body.threadId !== "string") throw invalidRequest("A reply needs threadId and body.");
          event = selectEvent({ ...body, type: "reply", body: textBody(body) }, "reply");
        } else if (action === "edit") {
          if (!textBody(body) || typeof body.threadId !== "string" || typeof body.targetId !== "string") throw invalidRequest("An edit needs threadId, targetId, and body.");
          event = selectEvent({ ...body, type: "edit", body: textBody(body) }, "edit");
        } else if (action === "delete") {
          if (typeof body.threadId !== "string" || typeof body.targetId !== "string") throw invalidRequest("A delete event needs threadId and targetId.");
          event = selectEvent({ ...body, type: "delete" }, "delete");
        } else if (action === "acknowledge") {
          if (typeof body.cursor !== "string" || !body.cursor) throw invalidRequest("An acknowledgement needs the cursor returned by pending.");
          event = selectEvent({ ...body, type: "ack" }, "ack");
        } else {
          if (typeof body.threadId !== "string") throw invalidRequest(`A ${action} event needs threadId.`);
          event = selectEvent({ ...body, type: action }, action);
        }
        return json(await browserAnnotation({ session: session.grant, event, cursor: typeof body.cursor === "string" ? body.cursor : undefined, operationId: typeof body.operationId === "string" ? body.operationId : undefined, evidenceData: body.evidenceData, currentVisualRevision: body.currentVisualRevision, expectedThreadSequence: typeof body.expectedThreadSequence === "number" ? body.expectedThreadSequence : undefined, expectedBodyRevision: action === "acknowledge" ? body.bodyRevision as string : expectedBodyRevision(body), expectedLedgerRevision: typeof body.expectedLedgerRevision === "string" ? body.expectedLedgerRevision : undefined }));
      }
      if (apiPath === "/annotations" && request.method === "POST") {
        const body = await requestJson(request);
        return json(await browserAnnotation({ session: session.grant, event: selectEvent(body), evidenceData: body.evidenceData, currentVisualRevision: body.currentVisualRevision, expectedThreadSequence: typeof body.expectedThreadSequence === "number" ? body.expectedThreadSequence : undefined, operationId: typeof body.operationId === "string" ? body.operationId : undefined, expectedBodyRevision: expectedBodyRevision(body), expectedLedgerRevision: typeof body.expectedLedgerRevision === "string" ? body.expectedLedgerRevision : undefined }));
      }
      if (apiPath === "/changes" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.clientId !== "string" || !body.clientId) return error("invalid_client", "A clientId is required.", 400);
        const revisions = await service.revisions(session.grant);
        const appearance = displayPreferences(await hostThemes.preferences(themeClient(request, session.target), await preferences()));
        const appearanceRevision = new Bun.CryptoHasher("sha256").update(JSON.stringify(appearance)).digest("hex");
        if (!sessions.has(session.id)) return error("session_expired", "Session revoked.", 401);
        return json({ ...revisions, acknowledgementRevision: privateStore.acknowledgementRevision({ documentId: session.grant.documentId }), appearanceRevision, identityRevision: privateStore.identities.revision(), ...(body.appearanceRevision === appearanceRevision ? {} : { preferences: appearance }) }, { headers: { "cache-control": "no-store" } });
      }
      if (apiPath === "/lease" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.clientId !== "string" || !body.clientId) return error("invalid_client", "A lease clientId is required.", 400);
        const read = await service.read(session.grant);
        return json({ path: read.path, bodyRevision: read.bodyRevision, ledgerRevision: read.ledgerRevision, revision: read.bodyRevision });
      }
      const agentResponse = await agentRequest(request, apiPath, { id: session.grant.documentId, path: session.grant.path }, session.target);
      if (agentResponse) return agentResponse;
      if (apiPath === "/turns" && request.method === "GET") return json({ agents: allTurnAgents(session.grant.path, session.grant.documentId!), identityRevision: privateStore.identities.revision() });
      if (apiPath === "/turn-prompt" && request.method === "GET") {
        const query = new URL(request.url).searchParams;
        if (query.has('documentId') && query.get('documentId') !== session.grant.documentId) return error('document_unauthorized', 'Use the document’s scoped reader or Folio session.', 403);
        return agentPrompt(query, session.grant.documentId!, session.grant.path, session.target);
      }
      if (apiPath === "/turn-events" && request.method === "GET") return turnEventStream(AbortSignal.any([request.signal, turnLifetime.signal]), fn => {
        const a = hostTurns.subscribe(fn), b = turns.subscribe(fn); return () => { a(); b(); };
      }, () => ({ agents: allTurnAgents(session.grant.path, session.grant.documentId!), identityRevision: privateStore.identities.revision() }), () => sessions.has(session.id), true);
      // Names, icons and colors for message authors and Go buttons; unknown IDs are registered on sight.
      if (apiPath === "/identities" && request.method === "GET") {
        const ids = [...new Set((new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean))];
        if (ids.length > 200 || ids.some(id => Buffer.byteLength(id) > INPUT_LIMITS.identifier)) throw invalidRequest("Request at most 200 identities.");
        return json({ identities: privateStore.identities.resolve(ids, now()), identityRevision: privateStore.identities.revision() }, { headers: { "cache-control": "no-store" } });
      }
      if (apiPath === "/release" && request.method === "POST") {
        const body = await requestJson(request);
        // A pagehide beacon also fires during reload, browser suspension, and
        // host-managed webview transitions. Preserve this compatibility response;
        // durable authorization is revoked only explicitly.
        session.lastSeen = now();
        return json({ ok: true });
      }
      if (apiPath === "/link" && request.method === "POST") {
        const body = await requestJson(request);
        if (body.restoreArchived !== true || typeof body.target !== "string") throw invalidRequest("Confirm restoring the linked document.");
        const format = body.format === "markdown" ? "markdown" : "wikilink";
        const grant = await service.resolveLink(session.grant,body.target,format,{restoreArchived:true});
        const ticket = await mintView(grant,session.target);
        return json({url:ticket.url + linkFragment(body.target,format)});
      }
      if (apiPath === "/link" && request.method === "GET") {
        // Opened by the reader as a new tab; the tab carries this session's cookie.
        const query = new URL(request.url).searchParams;
        const format = query.get("format") === "markdown" ? "markdown" : "wikilink";
        try {
          const target = query.get("target") ?? "";
          const grant = await service.resolveLink(session.grant,target,format);
          const ticket = await mintView(grant,session.target);
          return new Response(null, { status: 302, headers: { location: ticket.url + linkFragment(query.get('target') ?? '', format), "cache-control": "no-store" } });
        } catch (cause) {
          if ((cause as {code?:string}).code === "restore_required") return archivedLinkPage(query.get("target") ?? "",format);
          return linkErrorPage(cause instanceof Error ? cause.message : String(cause));
        }
      }
      if (apiPath === "/web-link" && request.method === "POST") {
        const body = await requestJson(request);
        if (!hostAdapter.capabilities(session.target).hostOpensWebLinks) throw invalidRequest("This host opens web links itself.");
        let url: URL;
        try { url = new URL(String(body.url)); } catch { throw invalidRequest("A web link is required."); }
        if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidRequest("Only http and https links can be opened.");
        await hostAdapter.openExternal(url.href);
        return json({ opened: true });
      }
      if (apiPath === '/file/reveal' && request.method === 'POST') {
        requireLocalMachine(session.grant.machineId);
        if (!hostAdapter.capabilities(session.target).revealFile || !hostAdapter.revealFile) throw invalidRequest('Revealing files is unavailable in this host.');
        // A file that is gone is shown by the nearest folder that still exists.
        await hostAdapter.revealFile(await nearestExisting(session.grant.realPath));
        return json({ revealed: true });
      }
      if (apiPath === '/file/move' && request.method === 'POST') {
        requireLocalMachine(session.grant.machineId);
        const body = await requestJson(request);
        let target = body.target;
        if (body.pickDirectory === true) {
          if (!pickMoveDirectory) throw invalidRequest('The native directory picker is unavailable.');
          const directory = await pickMoveDirectory();
          if (!directory) return json({ cancelled: true });
          target = join(directory, basename(session.grant.realPath));
        }
        if (typeof target !== 'string' || !isAbsolute(target)) throw invalidRequest('Enter an absolute destination path.');
        const result = await service.move(session.grant.realPath, target);
        await recents.refresh();
        return json(result);
      }
      if (apiPath === "/open" && request.method === "POST") {
        const body = await requestJson(request);
        if (typeof body.target !== "string" || !body.target.trim()) throw invalidRequest("A wikilink target is required.");
        if (body.format !== undefined && body.format !== "markdown" && body.format !== "wikilink") throw invalidRequest("Invalid link format.");
        const sourceUrl = `${daemon.origin}/s/${session.id}/`;
        if (session.grant.machineId === privateStore.localMachineId) {
          const path = await service.resolveWikilink(session.grant.path,body.target,body.format);
          if (![".md", ".markdown"].includes(extname(path).toLowerCase())) {
            if (nativeFileTarget(session.target)) {
              if (!hostAdapter.openLocalFile) throw invalidRequest("Native local-file opening is unavailable in this host.");
              await hostAdapter.openLocalFile({path,sourceUrl,target:session.target});
              return json({path,resolvedPath:path,opened:true});
            }
            if (!hostAdapter.capabilities(session.target).revealFile || !hostAdapter.revealFile) throw invalidRequest("Revealing local files is unavailable in this host.");
            await hostAdapter.revealFile(path); return json({path,resolvedPath:path,opened:false,revealed:true});
          }
        }
        const grant = await service.resolveLink(session.grant,body.target,body.format === "markdown" ? "markdown" : "wikilink",{restoreArchived:body.restoreArchived === true});
        const ticket = await mintView(grant, session.target);
        try { await hostAdapter.openView({ url: ticket.url + linkFragment(body.target, body.format as 'markdown' | 'wikilink' | undefined), path: grant.realPath, documentId: grant.documentId, machineId: grant.machineId, kind: "document", focus: true, target: session.target,
          ...readerPlacement(session.target, "source-pane", sourceUrl),
        }); }
        catch (cause) { discardView(ticket); throw cause; }
        return json({ path: grant.path, resolvedPath: grant.realPath, opened: true });
      }
      if (apiPath === "/preferences" && request.method === "GET") {
        return json(displayPreferences(await hostThemes.preferences(themeClient(request, session.target), await preferences())));
      }
      if (apiPath === "/preferences" && request.method === "PUT") {
        const body = await requestJson(request);
        const operation = preferenceWrites.then(async () => {
          const base = await preferences();
          const clientId = themeClient(request, session.target);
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
    if ((pathname.startsWith("/control/") || pathname === "/mcp") &&
      !checkedLocal) {
      const token = await readControlToken(config);
      if (!token || request.headers.get("authorization") !== `Bearer ${token}`) return error("forbidden", "Control authorization is required.", 403);
    }
    if (pathname === "/mcp") return handleMcp(request, operationDispatch, releaseVersion);
    if (pathname === "/favicon.png" && request.method === "GET") {
      return new Response(await readFile(resolve(runtimeRoot(), process.env.TETHER_INSTALL_ROOT ? "dist/favicon.png" : "src/web/favicon.png")), {
        headers: { "content-type": "image/png", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" },
      });
    }
    if (pathname === "/launch" && request.method === "GET") {
      const ticket = url.searchParams.get("ticket");
      if (!ticket) return error("ticket_missing", "A launch ticket is required.", 400);
      const pending = tickets.get(ticket);
      if (!pending) return error("ticket_invalid", "The launch ticket is invalid or already used.", 401);
      tickets.delete(ticket);
      if (pending.expiresAt <= now()) {
        service.close(pending.grant);
        return error("ticket_expired", "The launch ticket has expired.", 401);
      }
      if (pending.resumeId && !resumeMatches(pending.resumeId, pending.grant)) {
        service.close(pending.grant);
        return error("session_expired", "The saved view is no longer available.", 401);
      }
      if (checkedLocal) console.warn("/launch?ticket= is deprecated and will be removed in a later release; open the /s/VIEW_ID/ URL that tether open returns.");
      let session: Session;
      try { session = await retainReader(pending.grant, launchTarget(pending.target, url.searchParams.get("surface")), pending.resumeId, randomToken()); }
      catch (cause) { return codedError(cause, "launch_failed", 409); }
      const id = session.id;
      const root = sessionRoutes(id).root;
      const headers = launchCookies(viewCookie("tether_session", session.cookie, root), session.target, url.searchParams.get("themeClient"));
      headers.set("location", root); headers.set("cache-control", "no-store"); headers.set("referrer-policy", "no-referrer");
      return new Response(null, { status: 302, headers });
    }
    if (pathname === "/recents/launch" && request.method === "GET") {
      const ticket = url.searchParams.get("ticket");
      const pending = ticket ? recentsTickets.get(ticket) : undefined;
      if (!ticket || !pending) return error("ticket_invalid", "The Recents launch ticket is invalid or already used.", 401);
      recentsTickets.delete(ticket);
      if (pending.expiresAt <= now()) return error("ticket_expired", "The Recents launch ticket has expired.", 401);
      const session = retainFolio(pending.target, randomToken());
      const id = session.id;
      const root = `/r/${encodeURIComponent(id)}/`;
      const headers = launchCookies(viewCookie("tether_recents", session.cookie, root), session.target, url.searchParams.get("themeClient"));
      headers.set("location", `${root}?instance=${encodeURIComponent(daemon.instanceId)}${url.searchParams.get("embedded") === "1" ? "&embedded=1" : ""}`); headers.set("cache-control", "no-store"); headers.set("referrer-policy", "no-referrer");
      return new Response(null, { status: 302, headers });
    }
    if (checkedLocal && request.method === "GET" && isViewPath(pathname)
      && (url.searchParams.has("surface") || url.searchParams.has("themeClient"))) {
      const id = decodeURIComponent(pathname.split("/")[2]!);
      const saved = pathname.startsWith("/s/") ? views.get(id) : savedView(id, "folio");
      const session = pathname.startsWith("/s/") ? await sessionFrom(request, pathname) : recentsSessions.get(id) ?? saved;
      if (session instanceof Response) return session;
      if (session) {
        if (url.searchParams.has("surface")) {
          session.target = launchTarget(session.target, url.searchParams.get("surface"));
          if (saved) views.put({ ...saved, target: session.target });
        }
        const headers = launchCookies("", session.target, url.searchParams.get("themeClient"));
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
      return assets ? assets(request) : new Response(fallbackHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    const readerFolio = /^\/s\/([^/]+)\/folio\/(.*)$/.exec(pathname);
    if (pathname.startsWith("/r/") || readerFolio) {
      const match = readerFolio ?? /^\/r\/([^/]+)\/(.*)$/.exec(pathname);
      let session: Session | RecentsSession;
      if (readerFolio) {
        const authorized = await sessionFrom(request, pathname);
        if (authorized instanceof Response) return authorized;
        session = authorized;
      } else {
        const id = match ? decodeURIComponent(match[1]) : "";
        let recent = recentsSessions.get(id);
        const saved = !recent ? savedView(id, "folio") : null;
        if (!recent && saved && (checkedLocal || verifiesCookie(cookieValue(request, "tether_recents"), saved.verifier))) {
          recent = { id, cookie: "", verifier: saved.verifier, createdAt: saved.createdAt, lastSeen: now(), target: saved.target };
          recentsSessions.set(id, recent);
        }
        if (!recent) return error("session_expired", "The Recents session has expired.", 401);
        if (!checkedLocal && !verifiesCookie(cookieValue(request, "tether_recents"), recent.verifier ?? cookieVerifier(recent.cookie))) return error("unauthorized", "A scoped Recents cookie is required.", 401);
        session = recent;
      }
      session.lastSeen = now();
      const suffix = `/${match![2]}`;
      if (request.method === "POST" && suffix.startsWith("/api/fly/")) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "Local-owner Settings requires the daemon origin.", 403);
        try { return json(await localFlySettings(daemon, suffix.slice("/api/fly/".length), await requestJson(request))); } catch (cause) { return controlError(cause); }
      }
      if (request.method === 'GET' && suffix === '/api/preferences') {
        const value = displayPreferences(await hostThemes.preferences(themeClient(request, session.target), await preferences()));
        return json({ ...folioTheme({ theme: value.theme, design: value.customThemes?.find(theme => theme.id === value.theme) }), uiScale: value.uiScale ?? 1, committedUiScale: value.committedUiScale, commentTextSize: value.commentTextSize ?? 16, defaultDocumentZoom: value.defaultDocumentZoom ?? 100 });
      }
      if (request.method === 'POST' && (suffix === '/api/preferences' || suffix === '/api/preferences-preview')) {
        if (!sameOrigin(request, daemon.origin)) return error('origin_mismatch', 'State-changing requests must use the daemon origin.', 403);
        try {
          const body = await requestJson(request);
          if (suffix === '/api/preferences-preview') { previewScale(body); return json({ previewed: true }); }
          return json(await saveAppearance(body));
        } catch (cause) { return controlError(cause); }
      }
      if (request.method === "GET" && suffix === "/api/turn-prompt") {
        try {
          const documentId = url.searchParams.get('documentId');
          if (!documentId) throw invalidRequest('A Folio prompt needs a document ID.');
          const record = await folioRecord({ documentId });
          return agentPrompt(url.searchParams, record.id, record.path, session.target);
        } catch (cause) { return controlError(cause); }
      }
      if (["/api/agent-remove", "/api/agent-reach", "/api/agent-chat", "/api/turn", "/api/turn-cancel", "/api/identities/rename"].includes(suffix)) {
        if (request.method !== "GET" && !sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = request.method === "GET" ? Object.fromEntries(url.searchParams) : await requestJson(request.clone());
          if (typeof body.documentId !== "string") throw invalidRequest("A Folio agent action needs a document ID.");
          const record = await folioRecord({ documentId: body.documentId });
          if (suffix === "/api/identities/rename" && !allTurnAgents(record.path, record.id).some(agent => agent.agentId === body.id)) throw invalidRequest("This agent is not registered on the document.");
          return (await agentRequest(request, suffix.slice(4), record, session.target)) ?? error("not_found", "Agent action not found.", 404);
        } catch (cause) { return controlError(cause); }
      }
      if (request.method === "GET" && suffix === "/api/files") return json(await recents.files());
      const updateResponse = await updateRequest(request, suffix, session.target);
      if (updateResponse) return updateResponse;
      if (request.method === "GET" && (suffix === "/api/snapshot" || suffix === "/api/presence")) {
        const value = displayPreferences(await hostThemes.preferences(themeClient(request, session.target), await preferences()));
        recents.keepFolioActive();
        return json({ ...(suffix === "/api/snapshot" ? { ...await recents.cachedFolioSnapshot(), options: folioOptions(session.target) } : {}), instanceId, hostUpdates: true,
          ...listenerNotice(),
          preferences: { ...folioTheme({ theme: value.theme, design: value.customThemes?.find(theme => theme.id === value.theme) }), uiScale: value.uiScale ?? 1, committedUiScale: value.committedUiScale, commentTextSize: value.commentTextSize ?? 16, defaultDocumentZoom: value.defaultDocumentZoom ?? 100 } });
      }
      if (request.method === "GET" && suffix === "/api/events") return recentsEventStream(request, themeClient(request, session.target));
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
      if (request.method === "POST" && suffix === "/api/lease") { return json({ ok: true }); }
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
          const grant = await service.openById(record.id,{restoreArchived:body.restoreArchived === true});
          const launch = await mintView(grant, session.target);
          try {
            await hostAdapter.openView({
              url: launch.url + (body.openThreads === true ? "#tether-threads" : ""),
              path: grant.realPath, documentId: grant.documentId, machineId: grant.machineId,
              kind: "document",
              focus: true,
              allowFocusedFallback: true,
              ...readerPlacement(session.target, "focused-workspace"),
              target: session.target,
            });
          }
          catch (cause) { discardView(launch); throw cause; }
          return json({ opened: true, path: grant.path, documentId:grant.documentId });
        } catch (cause) { return codedError(cause, "open_failed", 400); }
      }
      if (request.method === "POST" && ["/api/action", "/api/batch", "/api/settings", "/api/import", "/api/clear-unpinned", "/api/service"].includes(suffix)) {
        if (!sameOrigin(request, daemon.origin)) return error("origin_mismatch", "State-changing requests must use the daemon origin.", 403);
        try {
          const body = await requestJson(request);
          const action = suffix === "/api/action" || suffix === "/api/batch" ? String(body.action) : suffix.slice(5);
          if (["reveal", "default", "trash"].includes(action)) {
            const selected = folioReferences(body);
            if (!selected[0]) throw invalidRequest("A Folio document is required.");
            const path = await folioFile(selected[0]);
            if (action === "reveal") { if (!hostAdapter.revealFile) throw invalidRequest("Reveal is unavailable."); await hostAdapter.revealFile(path); }
            if (action === "default") await hostAdapter.openExternal(path);
            if (action === "trash") { if (body.confirmed !== true) throw invalidRequest("Confirm moving the file to Trash."); await trashFile(path); await recents.remove(path, session.target); }
            return json({ action, path });
          }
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
        if (pathname.startsWith("/control/shared/") && request.method === "POST") {
          return json(await localFlySettings(daemon, pathname.slice("/control/shared/".length), await requestJson(request)));
        }
        if (pathname === "/control/chat" && request.method === "POST") {
          try { const body = await requestJson(request); return json((body.operation as { kind?: string })?.kind === "wait" ? await chatStore.wait(body, request.signal) : chatStore.operate(body)); }
          catch (cause) { if (cause instanceof ChatStateError) return error("chat_state", cause.message, 409); throw cause; }
        }
        if (pathname === "/control/activate" && request.method === "POST") { maintenanceEnabled = true; return json({ activated: true }); }
        if (pathname === "/control/recovery/views" && request.method === "POST") {
          const body = await requestJson(request);
          const route = (view: RecoveryKey) => ({ ...view, url: view.kind === "document" ? `${daemon.origin}${sessionRoutes(view.id).root}` : `${daemon.origin}/r/${view.id}/?instance=${instanceId}` });
          if (body.keys !== undefined) {
            if (!Array.isArray(body.keys) || body.keys.length > RECOVERY_BATCH_SIZE || body.keys.some((key: any) => !key || typeof key.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(key.id) || !["document", "folio"].includes(key.kind))) throw invalidRequest("Request at most 100 valid view IDs and kinds.");
            const found = (body.keys as RecoveryKey[]).filter(key => {
              if (key.kind === "document" ? sessions.has(key.id) : recentsSessions.has(key.id)) return true;
              return savedView(key.id, key.kind) !== null;
            });
            return json({ views: found.map(route) });
          }
          // Compatibility only. New callers always use indexed requested-ID lookup.
          const inventory = new Map<string, RecoveryKey>();
          if (options.persistentViews) for (const view of views.list(RECOVERY_INVENTORY_LIMIT + 1)) inventory.set(view.id, { id: view.id, kind: view.kind });
          for (const session of sessions.values()) inventory.set(session.id, { id: session.id, kind: "document" });
          for (const session of recentsSessions.values()) inventory.set(session.id, { id: session.id, kind: "folio" });
          if (inventory.size > RECOVERY_INVENTORY_LIMIT) return error("inventory_too_large", "Use requested-ID recovery for more than 10000 saved views.", 409);
          return json({ views: [...inventory.values()].map(route) });
        }
        if (pathname === "/control/updates/check" && request.method === "POST") return json(await updates.status(true));
        if (pathname === "/control/session/revoke" && request.method === "POST") {
          const body = await requestJson(request);
          if (typeof body.id !== "string") throw invalidRequest("A session ID is required.");
          daemon.revokeSession(body.id);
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
          const grant = typeof body.documentId === "string" ? await service.openById(body.documentId,{restoreArchived:body.restoreArchived === true,existingReader:typeof body.resumeId === "string"}) : await service.open(typeof body.path === "string" ? body.path : "",{restoreArchived:body.restoreArchived === true,existingReader:typeof body.resumeId === "string"});
          if (body.resumeId !== undefined && (typeof body.resumeId !== "string" || !resumeMatches(body.resumeId, grant))) {
            service.close(grant);
            throw invalidRequest("The saved view must belong to this document and remain authorized.");
          }
          const target = hostTarget(body.target);
          maintenanceEnabled = true;
          const ticket = await mintView(grant, target, body.resumeId as string | undefined);
          const go = await agentGo({ documentId: grant.documentId! }, body);
          return json({ ...ticket, path: grant.path, documentId:grant.documentId, revocable: true, ...(go ? { go } : {}) });
        }
        if (pathname.startsWith("/control/folio/") && request.method === "POST") {
          const body = await requestJson(request, false);
          return json(await operationDispatch(pathname, body));
        }
        if (pathname === "/control/recents/launch" && request.method === "POST") {
          const body = await requestJson(request);
          maintenanceEnabled = true;
          return json(mintRecentsView(hostTarget(body.target)));
        }
        if (pathname === "/control/recents/add" && request.method === "POST") {
          try {
            const body = await requestJson(request);
            if (typeof body.path !== "string" || !body.path.trim()) throw invalidRequest("A recent Markdown path is required.");
            const result = await recents.record(body.path, hostTarget(body.target)), go = await agentGo({ path: result.entry.path }, body);
            return json({ path: result.entry.path, recentCount: result.entries.length, hostSynchronized: result.hostSynchronized, ...(go ? { go } : {}) });
          } catch (cause) {
            return error("command_failed", cause instanceof Error ? cause.message : String(cause), 500);
          }
        }
        // Bridges redeem single-use tickets; they never choose what to type or where.
        if (pathname === "/control/delivery/redeem" && request.method === "POST") {
          const body = await requestJson(request);
          return json(localTurns.redeemRequest(body.ticket, body.kind));
        }
        if (pathname.startsWith("/control/hosts/") && request.method === "POST") {
          const [host, operation] = pathname.slice("/control/hosts/".length).split("/");
          if (host !== PASEO_HOST) return error("not_found", "Unknown pull host.", 404);
          const body = await requestJson(request);
          if (operation === "reader") {
            const { readSharedCredential } = await import("../remote/shared-client");
            const { createSharedReaderLink } = await import("../remote/reader-receiver");
            if (typeof body.connectionPath !== "string" || !body.reader || typeof body.reader !== "object") throw invalidRequest("A private connection and shared document are required.");
            const credential = await readSharedCredential(body.connectionPath);
            if (credential.expiresAt <= now()) throw invalidRequest("The receiving connection has expired.");
            const value = body.reader as Record<string, unknown>;
            if (typeof value.documentId !== "string" || typeof value.url !== "string") throw invalidRequest("A shared document ID and URL are required.");
            const reader = createSharedReaderLink(credential.origin, value.documentId, value.url);
            const target = hostTarget(body.target);
            if (!target || target.host !== PASEO_HOST) throw invalidRequest("A receiving Paseo workspace is required.");
            const intent = pullQueue.enqueue(host, { kind: "document", origin: "agent", sharedReader: { origin: reader.origin, documentId: reader.documentId, url: reader.url }, target });
            return json({ id: intent.id, origin: intent.origin, expiresAt: intent.expiresAt });
          }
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
            maintenanceEnabled = true;
            return json({ ...await pullQueue.wait(host, after, folio, timeoutMs, request.signal, body.agentChatHost === undefined ? undefined : turnIdentifier(body.agentChatHost, "Paseo host ID")), instanceId });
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
        if (pathname === "/control/turn/events" && request.method === "GET") {
          const hostId = turnIdentifier(url.searchParams.get("hostId"), "host ID");
          return turnEventStream(AbortSignal.any([request.signal, turnLifetime.signal]), fn => hostTurns.subscribe(fn), () => hostTurns.snapshot("local", hostId));
        }
        if (["/control/turn/adapter", "/control/turn/status", "/control/turn/send", "/control/turn/cancel", "/control/turn/takeover", "/control/turn/assign", "/control/turn/resume"].includes(pathname) && request.method === "POST") return json(await turnOperation(pathname.split("/").pop()!, await requestJson(request), "local", true));
        if (["/control/turn/wait", "/control/turn/register", "/control/turn/unregister", "/control/turn/received"].includes(pathname) && request.method === "POST") {
          const body = await requestJson(request);
          if (pathname === "/control/turn/register" && body.hostId) return json(await turnOperation("register", body));
          if (pathname === "/control/turn/unregister") return json(await turnOperation("unregister", body));
          if (pathname === "/control/turn/received") {
            const agentId = validAgentId(body.agentId);
            if (typeof body.signalId !== "string" || body.signalId.length > 200) throw invalidRequest("A signal ID is required.");
            // Turns Tether delivers itself are accepted when turn wait returns them.
            const pulled = hostTurns.signal(body.signalId);
            if (pulled && isLocalHost(pulled.hostId)) {
              const documentId = await withControlDocument(body, async grant => grant.documentId);
              return json({ received: pulled.agentId === agentId && pulled.documentId === documentId && ["accepted", "completed"].includes(pulled.state) });
            }
            const path = await withControlDocument(body, async grant => grant.path);
            return json({ received: turns.received(path, agentId, body.signalId) });
          }
          if (pathname === "/control/turn/register" && (typeof body.agentId !== "string" || !delivery.supports(body.agentId))) throw invalidRequest("This host cannot deliver turns. Use turn wait instead.");
          const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 0), 0), 25_000);
          if (!Number.isFinite(timeoutMs) || (body.after !== undefined && typeof body.after !== "string")) throw invalidRequest("Invalid turn wait.");
          if (typeof body.actor !== "string" || !body.actor.trim() || body.actor.length > 200) throw invalidRequest("A turn wait needs --actor.");
          if (isHumanId(body.actor)) throw invalidRequest(`"${HUMAN_ID}" is the human reader, not an agent.`);
          if (body.label !== undefined && (typeof body.label !== "string" || body.label.length > MAX_LABEL_LENGTH)) throw invalidRequest(`A label must be ${MAX_LABEL_LENGTH} characters or fewer.`);
          // A pull session may sign as itself only for a role Tether already delivers to it.
          if (body.agentId === undefined && turnRoutes.signedPullSession(body.session) &&
            hostTurns.subscriptions().some(s => s.recipientId === body.session && isLocalHost(s.hostId))) { body.agentId = body.session; delete body.issueAgentId; }
          delete body.session;
          // Authorize the path and sign the agent, then release the grant so a long wait never extends file access.
          let agentId = "", documentId = "";
          const session = typeof body.agentId === "string" ? body.agentId : undefined;
          const signedPath = await signed(body, async () => {
            const path = await withControlDocument(body, async (grant) => { documentId = grant.documentId!; return grant.path; });
            agentId = body.actor as string;
            return { path };
          }) as { path: string; agent?: unknown };
          if (isHumanId(agentId)) throw invalidRequest("The human reader cannot register an agent turn.");
          // A role Tether delivers itself (local push or pull) waits on its durable registration.
          if (pathname === "/control/turn/wait" && session && hostTurns.subscriptions().some(s => s.documentId === documentId && s.agentId === agentId && (s.recipientId ?? s.agentId) === session && isLocalHost(s.hostId))) {
            const waited = await localTurns.pull({ documentId, roleId: agentId, recipientId: session, after: body.after as string | undefined, timeoutMs, abort: AbortSignal.any([request.signal, turnLifetime.signal]) });
            await bodyAttribution.sync();
            return json(signedPath.agent ? { ...waited, agent: signedPath.agent } : waited);
          }
          if (pathname === "/control/turn/register") return json({ registration: await turns.register(signedPath.path, agentId, (body.label as string | undefined)?.trim() || undefined), ...(signedPath.agent ? { agent: signedPath.agent } : {}) });
          const waited = await turns.wait(signedPath.path, agentId, (body.label as string | undefined)?.trim() || undefined, body.after as string | undefined, timeoutMs, request.signal);
          await bodyAttribution.sync();
          return json(signedPath.agent ? { ...waited, agent: signedPath.agent } : waited);
        }
        if (request.method === "POST" && (pathname.startsWith("/control/document/") || pathname.startsWith("/control/review/"))) {
          const body = await requestJson(request, false);
          return json(await operationDispatch(pathname, body));
          }
        if (pathname === "/control/status" && request.method === "GET") return json({ service: SERVICE_ID, protocol: PROTOCOL_VERSION, instanceId, origin: daemon.origin, pid: process.pid, sessions: sessions.size, version: releaseVersion, accountCheck, ...(options.listenerCollisionPort ? { listenerCollision: { code: "listener_port_occupied", previousPort: options.listenerCollisionPort, origin: daemon.origin, message: listenerCollisionMessage(options.listenerCollisionPort, daemon.port) } } : {}) });
        if (pathname === "/control/stop" && request.method === "POST") {
          // A deliberate stop tells waiting agents to exit; a takeover or relocation restart lets them reconnect.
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
      const session = await sessionFrom(request, pathname);
      if (session instanceof Response) return session;
      const sessionRoot = sessionRoutes(session.id).root;
      const suffix = pathname.slice(sessionRoot.length - 1);
      // Bundled documentation artwork only; this grants no arbitrary file access.
      if (request.method === "GET" && /^\/(?:docs\/)?assets\/tether-banner(?:(?:-tagline)?\.png|-(?:dark|light)\.webp)$/.test(suffix)) {
        return new Response(await readFile(resolve(runtimeRoot(), "docs/assets", suffix.split("/").at(-1)!)), {
          headers: { "content-type": suffix.endsWith(".webp") ? "image/webp" : "image/png", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" },
        });
      }
      const updateResponse = await updateRequest(request, suffix, session.target, session.grant.realPath);
      if (updateResponse) return updateResponse;
      if (suffix.startsWith("/api/")) return sessionApi(request, session, pathname);
      if (options.web) {
        return options.web(request, session);
      }
      if (suffix === "/" || suffix === "") return new Response(fallbackHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      return error("not_found", "Session resource not found.", 404);
    }
    return error("not_found", "Not found.", 404);
  }

  const requests = new Set<Promise<Response>>();
  async function quit(deliberate: boolean): Promise<void> {
    if (options.quit) return options.quit(deliberate);
    try { if (deliberate) await stopHostBridges(config); } finally { await daemon.stop(); }
  }
  let bunServer: ReturnType<typeof Bun.serve>;
  // Longer than the Folio stream keepalive (20s) so idle streams are not cut.
  try { bunServer = Bun.serve({ hostname: LOOPBACK, port: options.port ?? 0, idleTimeout: 60, fetch: async (request: Request, server) => {
    if (checkedLocal) {
      const peer = server?.requestIP(request) ?? null;
      if (!await accountAllows(peer && { address: peer.address, port: peer.port, serverPort: server.port! })) return accountRefused();
    }
    if (request.headers.get("host") !== new URL(daemon.origin).host) return error("host_mismatch", "The request must use the Tether listener address.", 403);
    if (stopped || deliberateStop) return stoppingError();
    const viewId = /^\/(?:s|r)\/([^/]+)\//.exec(new URL(request.url).pathname)?.[1];
    if (viewId) activeViews.set(viewId, (activeViews.get(viewId) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released || !viewId) return;
      released = true;
      const count = (activeViews.get(viewId) ?? 1) - 1;
      if (count) activeViews.set(viewId, count); else activeViews.delete(viewId);
    };
    const pending = requestHandler(request).then(secureReaderHtml).then(response => {
      if (response.headers.get("content-type")?.includes("text/event-stream") && response.body) {
        const reader = response.body.getReader();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) { try { const item = await reader.read(); if (item.done) { release(); controller.close(); } else controller.enqueue(item.value); } catch (cause) { release(); controller.error(cause); } },
          async cancel(reason) { try { await reader.cancel(reason); } finally { release(); } },
        });
        request.signal.addEventListener("abort", release, { once: true });
        response = new Response(body, { status: response.status, headers: response.headers });
      } else release();
      response = new Response(response.body, { status: response.status, headers: response.headers });
      response.headers.set("referrer-policy", "no-referrer");
      const match = /^\/(s|r)\/([^/]+)\/(?:api\/(?:bootstrap|lease|changes|snapshot))?$/.exec(new URL(request.url).pathname);
      if (checkedLocal || !response.ok || !match) return response;
      const session = match[1] === "s" ? sessions.get(match[2]!) : recentsSessions.get(match[2]!);
      const name = match[1] === "s" ? "tether_session" : "tether_recents";
      const cookie = cookieValue(request, name);
      if (!session || !verifiesCookie(cookie, session.verifier ?? cookieVerifier(session.cookie))) return response;
      // Includes old session-only cookies and verifier-only restored sessions.
      const headers = new Headers(response.headers);
      headers.set("set-cookie", viewCookie(name, cookie!, `/${match[1]}/${match[2]}/`));
      headers.set("cache-control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    });
    void pending.catch(release);
    requests.add(pending);
    void pending.finally(() => requests.delete(pending)).catch(() => {});
    return pending;
  } }); } catch (cause) {
    if (!options.service) privateStore.close();
    throw cause;
  }
  const boundPort = bunServer.port!;
  daemon = {
    server: bunServer,
    port: boundPort,
    origin: originFor(boundPort),
    instanceId,
    config,
    service,
    hostTurns, turnOperation, agentGo,
    library: createSharedLibrary({
      service, recents, instanceId, documentOperation,
      preferences: async client => displayPreferences(await hostThemes.preferences(client, await preferences())),
      previewAppearance: previewScale,
      observeTheme: async (client, theme) => { if (!isThemeClient(client)) throw invalidRequest("Invalid theme client."); await hostThemes.observe(client, theme); },
      saveAppearance: async (body, client) => {
        if (!client) return saveAppearance(body);
        const { theme, paseoTheme, ...other } = body;
        if (paseoTheme !== undefined && !isPaseoThemeMode(paseoTheme)) throw invalidRequest("Host theme unavailable");
        if (theme !== undefined || paseoTheme !== undefined) await hostThemes.select(client, { theme: theme as AppPreferences["theme"], paseoTheme }, await preferences());
        return hostThemes.preferences(client, Object.keys(other).length ? await saveAppearance(other) : await preferences());
      },
      assets: request => options.webAssets?.(request) ?? options.web?.assets?.(request) ?? new Response("Application assets unavailable.", { status: 404 }),
      reader: grant => {
        const id = randomToken();
        const session: Session = { id, grant, cookie: "", createdAt: now(), lastSeen: now(), shared: true };
        sessions.set(id, session);
        return {
          close: async () => { sessions.delete(id); service.close(grant); },
          request: async (resource, request) => {
            if (!sessions.has(id)) return error("session_expired", "Reader closed.", 401);
            const url = new URL(resource, `${daemon.origin}/s/${id}/`);
            if (url.origin !== daemon.origin || !url.pathname.startsWith(`/s/${id}/`)) throw invalidRequest("Invalid reader resource.");
            const forwarded = new Request(url, { method: request.method, headers: { origin: daemon.origin, "content-type": request.headers.get("content-type") ?? "application/json", ...(request.headers.has("x-tether-location-version") ? {"x-tether-location-version":request.headers.get("x-tether-location-version")!} : {}), ...(request.headers.has("if-none-match") ? { "if-none-match": request.headers.get("if-none-match")! } : {}) }, body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body, signal: request.signal });
            if (resource.startsWith("api/")) return sessionApi(forwarded, session, url.pathname);
            return options.web?.(forwarded, session) ?? new Response("Application assets unavailable.", { status: 404 });
          },
        };
      },
    }),
    ready,
    closed,
    stop: () => {
      if (stopping) return stopping;
      stopped = true;
      settleReady(); // Release requests waiting for startup before draining them.
      if (timer) clearInterval(timer);
      timer = undefined;
      for (const close of [...recentsStreamClosers]) close();
      clearTimeout(previewTimer);
      pullQueue.close();
      turnLifetime.abort();
      turns.close();
      localTurns.stop();
      chatStore.close();
      stopping = (async () => {
      stopBodyHost(); stopBodyWatcher();
      await bodyAttribution.flush();
      privateStore.bodyRevisions.finishAll();
      await daemon.shared?.stop();
      await initialization;
      await maintenance.catch(() => {});
      await Promise.allSettled([...requests, ...restoring.values()]);
      for (const session of sessions.values()) service.close(session.grant);
      sessions.clear();
      for (const pending of tickets.values()) service.close(pending.grant);
      tickets.clear();
      recentsTickets.clear();
      recentsSessions.clear();
      for (const close of [...recentsStreamClosers]) close();
      await Bun.sleep(0); // Flush closed event streams before dropping keep-alive sockets.
      await bunServer.stop(true);
      if (!options.service) privateStore.close();
      await removeDiscovery(config, instanceId);
      settleReady();
      resolveClosed();
      })();
      return stopping;
    },
    mintTicket,
    revokeSession: id => {
      const session = sessions.get(id);
      viewGeneration++;
      if (session) { sessions.delete(id); service.close(session.grant); }
      recentsSessions.delete(id);
      views.forget(id);
    },
    sessions,
  };

  initialization = (async () => {
    try {
      await prepareConfig(config);
      // Requests await ready, so migration cannot race a preference mutation.
      await migrateInterfaceScale();
      await service.recoverMoves();
      if (stopped) return;
      // Host bridges, cleanup handlers, turn transport and older CLIs still use this token.
      // Remove it only after those consumers have separate auth and older CLIs are retired.
      await ensureControlToken(config);
      if (maintenanceEnabled) await recents.expire();
      if (stopped) return;
      const publish = () => writeDiscovery(config, { protocol: PROTOCOL_VERSION, instanceId, pid: process.pid, origin: daemon.origin, startedAt: new Date(startedAt).toISOString() });
      if (options.publishStartup) await options.publishStartup(publish); else await publish();
      if (stopped) { await removeDiscovery(config, instanceId); return; }
      let lastExpiry = now();
      let lastFolioCheck = now();
      let lastEviction = now();
      timer = setInterval(() => {
        const current = now();
        if (maintenanceEnabled && !maintenanceRunning && current - lastExpiry >= 60_000) {
          lastExpiry = current; maintenanceRunning = true;
          maintenance = recents.expire().catch(() => {}).finally(() => { maintenanceRunning = false; });
        }
        if (!maintenanceRunning && current - lastFolioCheck >= 30_000) {
          lastFolioCheck = current; maintenanceRunning = true;
          maintenance = recents.reconcileFolio().catch(() => {}).finally(() => { maintenanceRunning = false; });
        }
        if (current - lastEviction >= 30_000 && !requests.size && !restoring.size) {
          lastEviction = current;
          for (const [id, session] of sessions) if (!session.shared && !activeViews.has(id) && !restoring.has(id) && current - session.lastSeen >= sessionIdleMs && views.get(id)) {
            sessions.delete(id); service.evict(session.grant);
          }
          for (const [id, session] of recentsSessions) if (!activeViews.has(id) && current - session.lastSeen >= sessionIdleMs && views.get(id)) recentsSessions.delete(id);
        }
        for (const [ticket, pending] of tickets) {
          if (pending.expiresAt <= current) {
            tickets.delete(ticket);
            service.close(pending.grant);
          }
        }
        for (const [ticket, pending] of recentsTickets) if (pending.expiresAt <= current) recentsTickets.delete(ticket);
      }, 500);
      settleReady();
    } catch (cause) { settleReady(cause); void daemon.stop(); }
  })();

  return daemon;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<TetherDaemon> {
  const config = options.config ?? resolveConfig();
  const { readRemoteBinding } = await import("../remote/binding");
  if (await readRemoteBinding(config)) throw new Error("This profile is a client of a shared hub and cannot start a local library.");
  await assertAuthority(config);
  await prepareConfig(config);
  const { readSharedConfig, startSharedProfile } = await import("./shared-profile");
  const sharedConfig = await readSharedConfig(config);
  if (sharedConfig && !sharedConfig.active) throw new Error("Restored shared service is fenced. Stop the previous authority and run tether shared activate --confirm.");
  const listenerPath = join(config.runtimeDir, "listener.json");
  let port = options.port;
  if (port === undefined) {
    try {
      const saved = JSON.parse(readFileSync(listenerPath, "utf8"));
      if (Number.isSafeInteger(saved.port) && saved.port > 0 && saved.port < 65536) port = saved.port;
    } catch { /* First launch allocates a port and remembers it. */ }
  }
  let configured = { ...options, config, port, keepAlive: options.keepAlive || !!sharedConfig, persistentViews: options.persistentViews ?? true };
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
    console.warn(listenerCollisionMessage(port, daemon.port));
  }
  try {
    // Complete synchronous listener bookkeeping before async initialization
    // can publish discovery and let a launcher observe a successful startup.
    writeFileSync(listenerPath, JSON.stringify({ port: daemon.port }), { mode: 0o600 });
    await daemon.ready;
    if (sharedConfig) daemon.shared = await startSharedProfile(daemon, sharedConfig);
    return daemon;
  } catch (cause) {
    await daemon.stop().catch(() => {});
    throw cause;
  }
}

export async function createLaunchTicket(daemon: TetherDaemon, path: string): Promise<Ticket> {
  return daemon.mintTicket(await daemon.service.open(path));
}
