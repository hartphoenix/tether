import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import { z } from "zod";
import { ackRpc } from "../shared/contracts";
import { getState, setPanelOpener, subscribeState, type Delivery } from "./state";
import { isDesktop } from "./web";

/**
 * Readers as a single parameterized plugin panel (`reader`), without a
 * browser's address bar. Paseo coalesces tabs by document identity and persists
 * each tab's params in its own layout; the mounted component updates its tab
 * title via `tab.setTitle`.
 *
 * Opens arrive as intents. A user's open reveals the document's tab; a mounted
 * panel that asked for a fresh launch receives it without moving focus.
 */
type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;
type PanelHost = Pick<PluginClientContext, "addWorkspacePanel" | "workspaceLayout" | "rpc">;
export const READER_PANEL = "reader";
export const readerParamsSchema = z.object({
  path: z.string(),
  documentId: z.string().optional(),
});
export type ReaderParams = z.infer<typeof readerParamsSchema>;
export type ReaderDocument = { path: string; name: string; documentId?: string };
export type ReaderComponent = ComponentType<PluginWorkspacePanelProps<ReaderParams>>;

// v3 renews sessions that predate Paseo server binding for agent-chat navigation.
const SESSIONS_KEY = "tether.reader-sessions.v3";
const MAX_SAVED = 100;
const RELAUNCH_MS = 30_000;

// Launch URLs for panels that haven't mounted yet, by document identity and workspace.
const pending = new Map<string, string>();
// Mounted panels waiting for a fresh launch they requested.
const waiters = new Map<string, (url: string) => void>();
const relaunching = new Map<string, number>();
const mounted = new Map<string, (url: string) => void>();
let host: PanelHost | null = null;
let storage: Storage | null = null;

const parse = (key: string): any => {
  try { return JSON.parse(storage?.getItem(key) ?? "null"); } catch { return null; }
};
const write = (key: string, value: unknown) => { try { storage?.setItem(key, JSON.stringify(value)); } catch {} };
const launchKey = (identity: string, workspaceId: string) => JSON.stringify([identity, workspaceId]);

export function readerIdentity(params: Readonly<ReaderParams>): string {
  return params.documentId ? `id:${params.documentId}` : params.path;
}

export function fileName(path: string): string {
  return path.split("/").pop()?.replace(/\.(md|markdown)$/i, "") || path;
}

function isWorkspaceUnavailable(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "PluginWorkspaceUnavailableError";
}

/** The panel opener: hands the document its launch and opens or reveals its tab unless it asked. */
export function openReader(intent: Delivery): void {
  if (intent.kind === "agent-chat" || !host || !intent.path) return;
  const params: ReaderParams = {
    path: intent.path,
    ...(intent.documentId ? { documentId: intent.documentId } : {}),
  };
  const identity = readerIdentity(params);
  const key = launchKey(identity, intent.workspaceId);
  const requested = (relaunching.get(key) ?? 0) > Date.now();
  relaunching.delete(key);
  const waiter = waiters.get(key);
  const reopen = mounted.get(key);
  const previousPending = pending.get(key);
  let storedPending = false;
  if (waiter) { waiters.delete(key); waiter(intent.url); }
  // An open tab keeps its session unless the link targets a heading.
  else if (reopen) { if (new URL(intent.url).hash) reopen(intent.url); }
  else { pending.set(key, intent.url); storedPending = true; }
  if (!requested) {
    try {
      host.workspaceLayout(intent.workspaceId).open({ panelId: READER_PANEL, params });
    } catch (cause) {
      if (storedPending && pending.get(key) === intent.url) {
        if (previousPending !== undefined) pending.set(key, previousPending);
        else pending.delete(key);
      }
      if (isWorkspaceUnavailable(cause)) return;
      throw cause;
    }
  }
}

/** A launch handed to this panel before it mounted. */
export function takeLaunch(identity: string, workspaceId: string): string | undefined {
  const key = launchKey(identity, workspaceId);
  const url = pending.get(key);
  pending.delete(key);
  return url;
}

/** Ask Tether for a fresh launch; it returns as an intent that doesn't move focus. */
export function relaunch(identity: string, workspaceId: string, request: () => Promise<unknown>): Promise<string> {
  const key = launchKey(identity, workspaceId);
  return new Promise((resolve, reject) => {
    waiters.set(key, resolve);
    relaunching.set(key, Date.now() + RELAUNCH_MS);
    request().catch(cause => {
      if (waiters.get(key) === resolve) waiters.delete(key);
      relaunching.delete(key);
      reject(cause);
    });
  });
}

/** While mounted, a panel takes launches that target a heading. */
export function mountReader(identity: string, workspaceId: string, reopen: (url: string) => void): () => void {
  const key = launchKey(identity, workspaceId);
  mounted.set(key, reopen);
  return () => {
    if (mounted.get(key) === reopen) mounted.delete(key);
    waiters.delete(key);
  };
}

export function savedSession(cacheKey: string): string | undefined {
  const value = parse(SESSIONS_KEY)?.[cacheKey];
  return typeof value === "string" ? value : undefined;
}

export function saveSession(cacheKey: string, url: string | undefined): void {
  const sessions: Record<string, string> = { ...(parse(SESSIONS_KEY) ?? {}) };
  delete sessions[cacheKey];
  if (url) sessions[cacheKey] = url;
  write(SESSIONS_KEY, Object.fromEntries(Object.entries(sessions).slice(-MAX_SAVED)));
}

/** Registers the parameterized reader panel and opens readers as panels while the setting is on. Returns cleanup. */
export function startReaderPanels(client: PanelHost, Component: ReaderComponent, store: Storage | null = typeof localStorage === "undefined" ? null : localStorage): () => void {
  host = client;
  storage = store;
  const removePanel = client.addWorkspacePanel({
    id: READER_PANEL,
    title: "Reader",
    icon: "Dna",
    locations: ["workspace"],
    params: readerParamsSchema,
    identity: readerIdentity,
    Component,
  });
  let release: (() => void) | undefined;
  const acknowledge = (intent: Delivery) => { void client.rpc(ackRpc, { ids: [intent.id], generation: intent.generation }).catch(() => {}); };
  const sync = () => {
    const wanted = getState().readerPanels && isDesktop();
    if (wanted && !release) release = setPanelOpener(openReader, acknowledge);
    if (!wanted && release) { release(); release = undefined; }
  };
  sync();
  const unsubscribe = subscribeState(sync);
  return () => {
    unsubscribe();
    release?.();
    removePanel();
    for (const map of [pending, waiters, relaunching, mounted]) map.clear();
    host = storage = null;
  };
}
