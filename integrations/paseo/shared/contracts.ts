import { goDocumentActions } from "../../../src/shared/folio-document-actions";
import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const pathSchema = z.string().min(1).max(32768);
const idSchema = z.string().min(1).max(256);
// Missing generations are accepted by validation only to return a useful reload error.
const generationInput = { generation: z.string().max(128).optional() };
export const connectionSchema = z.object({ generation: z.string(), tetherPath: z.string(), profile: z.string() });
export type Connection = z.infer<typeof connectionSchema>;

/** The subset of a Tether Folio entry the plugin renders. */
export const folioEntrySchema = z.object({
  documentId: z.string().uuid().optional(),
  machineId: z.string().optional(),
  path: z.string(),
  name: z.string(),
  directory: z.string(),
  repository: z.string().nullable(),
  pinned: z.boolean(),
  missing: z.boolean(),
  attentionCount: z.number(),
  view: z.enum(["active", "archive"]).optional(),
  hasConversation: z.boolean().optional(),
  agents: z.array(z.object({ agentId: idSchema, receiverId: idSchema, name: z.string(), icon: z.string().nullable(), colorSlot: z.number().nullable(), state: z.string(), reason: z.string().optional() })).optional(),
  seen: z.object({ bodyRevision: z.string(), threadSequence: z.number().int().min(0) }).nullable().optional(),
  unread: z.boolean().optional(),
  openedAt: z.number(),
});
export type FolioEntry = z.infer<typeof folioEntrySchema>;

/** A reader tab for a client that can open tabs, resolved to its Paseo workspace. */
export const documentIntentSchema = z.object({
  kind: z.literal("document").optional(),
  id: z.string(),
  url: z.string(),
  workspaceId: z.string(),
  documentId: z.string().uuid().optional(),
  /** Legacy daemons identify reader panels by canonical path. */
  path: z.string().optional(),
});
export const agentChatIntentSchema = z.object({ kind: z.literal("agent-chat"), id: idSchema, workspaceId: idSchema, roleId: idSchema, documentId: z.string().uuid() });
export const intentSchema = z.union([documentIntentSchema, agentChatIntentSchema]);
export type DocumentIntent = z.infer<typeof documentIntentSchema>;
export type Intent = z.infer<typeof intentSchema>;

/** A document announced to one workspace's header button. */
export const noticeSchema = z.object({ path: z.string().optional(), name: z.string(), documentId: z.string().uuid().optional(), machineId: z.string().optional() });
export type Notice = z.infer<typeof noticeSchema>;

/** A role registered on some document, as a chat's Go menu shows it before its documents load. */
export const goAgentSchema = z.object({ agentId: idSchema, receiverId: idSchema, name: z.string(), icon: z.string().nullable(), colorSlot: z.number().nullable() });
export type GoAgent = z.infer<typeof goAgentSchema>;

export const statusSchema = z.object({
  connected: z.boolean(),
  tether: z.string().nullable(),
  error: z.string().nullable(),
  /** The connection stopped retrying after failing for five minutes; it waits for Reconnect or a person's next action. */
  stopped: z.boolean().optional(),
});
export type HubStatus = z.infer<typeof statusSchema>;

export const pumpBatchSchema = z.object({
  connection: connectionSchema.nullable(),
  revision: z.number(),
  folioRevision: z.number().optional(),
  intents: z.array(intentSchema),
  folio: z.array(folioEntrySchema).nullable(),
  notices: z.record(z.string(), noticeSchema),
  /** Whether the Tether header button is shown at all. */
  buttons: z.boolean(),
  /** Whether readers open as plugin panels instead of browser tabs. */
  readerPanels: z.boolean().optional(),
  status: statusSchema,
  /** Paseo agents (`paseo:<id>`) that have documents, with the role their Go menu shows. */
  goAgents: z.record(z.string(), goAgentSchema).optional(),
});
export type PumpBatch = z.infer<typeof pumpBatchSchema>;

/**
 * The installation's state for one client, at once and on each change. An executor (a client that can open tabs) also gets the
 * intents it is to carry out; `agentChat` while it can open an agent's chat.
 */
export const pumpEvents = defineSubscription({
  name: "tether.events",
  input: z.object({ executor: z.boolean(), agentChat: z.boolean() }),
  event: pumpBatchSchema,
});

/** A person acted (Reconnect, or a Paseo view became visible or focused): restart connections that stopped retrying. */
export const reconnectRpc = defineRpc({ name: "tether.reconnect", input: z.object({}), output: z.object({ restarted: z.boolean() }) });

/** Why a view can't reach Tether (requirement change 36), or "running". */
export type ServiceCause = "running" | "quit" | "unresponsive" | "unknown";
/** A view that can't reach Tether asks why, once per outage; Start and Restart are the person's own actions. */
export const serviceRpc = defineRpc({
  name: "tether.service",
  input: z.object({ action: z.enum(["status", "start", "restart"]), generation: z.string().max(128).optional() }),
  output: z.object({ cause: z.enum(["running", "quit", "unresponsive", "unknown"]) }),
});

/** Resolve immediately before navigation, never when the user queues the intent. */
export const agentChatRpc = defineRpc({
  name: "tether.agent-chat",
  input: z.object({ ...generationInput, roleId: idSchema, documentId: z.string().uuid() }),
  output: z.object({ agentId: idSchema, hostId: idSchema }),
});

export const ackRpc = defineRpc({
  name: "tether.ack",
  input: z.object({ ...generationInput, ids: z.array(idSchema).max(256) }),
  output: z.object({ acknowledged: z.number() }),
});

/** Ask Tether to open a document for the user in a workspace; the tab arrives as an intent. */
export const openRpc = defineRpc({
  name: "tether.open",
  input: z.object({ ...generationInput, path: pathSchema.optional(), documentId: z.string().uuid().optional(), workspaceId: idSchema, openThreads: z.boolean().optional() }).refine(value => Boolean(value.documentId || value.path)),
  output: z.object({ queued: z.boolean() }),
});

export const pinRpc = defineRpc({
  name: "tether.pin",
  input: z.object({ ...generationInput, path: pathSchema.optional(), documentId: z.string().uuid().optional(), pinned: z.boolean() }).refine(value => Boolean(value.documentId || value.path)),
  output: z.object({ pinned: z.boolean() }),
});

/** A connection's profile setting as given, empty for the recorded default. */
const profileIdentity = z.string().max(64);

export const folioViewSchema = z.object({ url: z.string().url() });
export type FolioView = z.infer<typeof folioViewSchema>;

/** Expected settings bind the launch to the client's cached connection, not a new executable. */
export const folioViewRpc = defineRpc({
  name: "tether.folio-view",
  input: z.object({ ...generationInput, workspaceId: idSchema, tetherPath: z.string().max(32768), profile: profileIdentity }),
  output: folioViewSchema,
});

export const tetherSettings = defineSettings({
  id: "tether",
  scope: "host",
  version: 1,
  schema: z.object({
    tetherPath: z.string().trim().max(32768).default(""),
    /** Empty follows Tether's recorded default profile, which bare `tether` resolves. */
    profile: z.string().trim().regex(/^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63})?$/, "Leave empty, or use 1–64 letters, numbers, underscores or hyphens").default(""),
    buttons: z.boolean().default(true),
    readerPanels: z.boolean().default(true),
  }),
});
export type TetherSettings = z.infer<typeof tetherSettings.schema>;

export const themeRpc = defineRpc({
  name: "tether.theme",
  input: z.object({ ...generationInput, clientId: z.string().uuid(), theme: z.string().max(128).nullable(), tetherPath: z.string().max(32768), profile: profileIdentity }),
  output: z.object({ updated: z.boolean() }),
});


export const turnStatusRpc = defineRpc({ name: "tether.turn-status", input: z.object({}), output: z.object({ connected: z.boolean(), stage: z.string().optional(), connections: z.number().optional(), hostId: z.string().optional() }) });

/** Registrations follow the role's current receiver; the pump supplies invalidations. */
export const agentDocumentsRpc = defineRpc({ name: "tether.agent-documents",
  input: z.object({ ...generationInput, agentId: idSchema }), output: z.object({ rows: z.array(folioEntrySchema), revealFiles: z.boolean() }) });

/** The same scoped agent actions used by reader and Folio menus. */
export const agentMenuRpc = defineRpc({ name: "tether.agent-menu",
  input: z.object({ ...generationInput, workspaceId: idSchema, documentId: z.string().uuid(),
    action: z.enum(["prompt", "rename", "remove", "go", "reach", "send", "chat-available", "chat"]),
    agentId: idSchema.optional(), name: z.string().max(80).optional(), additional: z.boolean().optional(),
    create: z.boolean().optional(), operationId: idSchema.optional() }),
  output: z.unknown() });

/** Deliberately narrower than the Folio HTTP action endpoint. */
export const documentMenuRpc = defineRpc({ name: "tether.document-menu",
  input: z.object({ ...generationInput, workspaceId: idSchema, documentId: z.string().uuid(),
    action: z.enum(goDocumentActions), confirmed: z.boolean().optional() }).strict(),
  output: z.object({ copiedPath: z.string().optional(), confirmationRequired: z.boolean().optional() }) });
