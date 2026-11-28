import type { Revision } from "../core/annotation-ledger";

export const PROTOCOL_VERSION = 1 as const;
export const SERVICE_ID = "tether" as const;

export type DiscoveryRecord = {
  protocol: typeof PROTOCOL_VERSION;
  instanceId: string;
  pid: number;
  origin: string;
  startedAt: string;
  /** Present when the service has no account check (Linux) and its control routes need the control token. */
  controlToken?: true;
};

export type HostCapabilities = {
  embeddedBrowser: boolean;
  fileNavigatorHook: boolean;
  revealFile: boolean;
  /** The reader opens local Markdown links itself, as new tabs through `api/link`, instead of asking the host. */
  pageOpensLinks?: boolean;
  /** Host delegates its Find shortcut to the page. */
  pageFind?: boolean;
  /** The page's new windows go nowhere; the reader asks Tether to open web links in the default browser. */
  hostOpensWebLinks?: boolean;
};

export type AppPreferences = import("./themes").ThemePreferences;

export type SerializableAnnotationState = {
  header?: { baseBodyRevision?: string; documentId?: string };
  events: unknown[];
  threads: unknown[];
  acknowledgements: unknown[];
  maxSequence: number;
  unresolvedCount: number;
};

export type DocumentSnapshot = {
  /** Persisted reader attention cursor at the time this snapshot was loaded. */
  seenThreadSequence?: number;
  machine?: import("./machine-path").FileMachine;
  documentId?: string;
  machineId?: string;
  locationVersion?: number;
  path: string;
  body: string;
  content: string;
  bodyRevision: Revision;
  ledgerRevision: Revision;
  revision: Revision;
  annotations: SerializableAnnotationState;
  readOnly?: boolean;
  /** Reader capability supplied by a service; independent of annotation integrity. */
  bodyEditable?: boolean;
  /** Optional host-rendered diagrams, keyed by trimmed Mermaid source; null means rendering failed. */
  diagramPreviews?: Record<string, string | null>;
  ledgerError?: string;
};

export type SessionBootstrap = {
  protocol: typeof PROTOCOL_VERSION;
  sessionId: string;
  document: DocumentSnapshot;
  capabilities: HostCapabilities;
  directoryPicker?: boolean;
  updateControls?: boolean;
  preferences: AppPreferences;
  actor: string;
  draft?: { body: string; baseRevision: string; locationVersion: number | null; scroll: number; updatedAt: number } | null;
  scroll?: number;
  zoom?: number;
  tableLayouts?: import("./table-layout").TableLayout[];
  review?: ReviewRecord;
  drawer?: { open: boolean; scroll: number; thread: string | null } | null;
};

/** What a reader resumes a review from: the version the human last read, and the changes he has marked seen since, as editor steps. */
export type ReviewRecord = { lastRead: { bodyRevision: string; body: string } | null; marks: unknown[] };

export type ProtocolSuccess<T = unknown> = {
  protocol: typeof PROTOCOL_VERSION;
  ok: true;
  command: string;
  data: T;
};

export type ProtocolFailure = {
  protocol: typeof PROTOCOL_VERSION;
  ok: false;
  command: string;
  error: { code: string; message: string; details?: unknown };
};

export type ProtocolResponse<T = unknown> = ProtocolSuccess<T> | ProtocolFailure;

export type BrowserSessionRoutes = {
  root: string;
  api: string;
};

export function sessionRoutes(sessionId: string): BrowserSessionRoutes {
  const root = `/s/${encodeURIComponent(sessionId)}/`;
  return { root, api: `${root}api` };
}
