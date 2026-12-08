import { useSyncExternalStore } from "react";
import type { Connection, FolioEntry, GoAgent, HubStatus, Intent, Notice, PumpBatch } from "../shared/contracts";
import { RefusedLaunch } from "./theme-sync";

export type Delivery = Intent & { generation: string; source: string };
export type Opener = (intent: Delivery) => void | Promise<void>;
export type FolioScope = "project" | "all";

export type TetherState = {
  connection: Connection | null;
  folio: FolioEntry[] | null;
  folioRevision?: number;
  notices: Readonly<Record<string, Notice>>;
  buttons: boolean;
  /** Readers open as plugin panels instead of browser tabs. */
  readerPanels: boolean;
  status: HubStatus;
  /** Paseo agents (`paseo:<id>`) that have documents; a chat shows its Go menu only for these. */
  goAgents: Readonly<Record<string, GoAgent>>;
  /** Shared by every Folio panel, so Folio reads the same in every workspace. */
  query: string;
  scope: FolioScope;
};

let state: TetherState = {
  connection: null,
  folio: null,
  notices: {},
  buttons: true,
  readerPanels: false,
  status: { connected: false, tether: null, error: null },
  goAgents: {},
  query: "",
  scope: "project",
};
const listeners = new Set<() => void>();

export function getState(): TetherState { return state; }

export function setState(patch: Partial<TetherState>): void {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
}

export function subscribeState(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTetherState<T>(select: (value: TetherState) => T): T {
  return useSyncExternalStore(subscribeState, () => select(state));
}

// Mounted Folio panels lend their `openBrowser`; the oldest one opens every tab.
const openers = new Set<Opener>();
const agentOpeners = new Set<Opener>();
export function hasAgentOpener(): boolean { return agentOpeners.size > 0; }
const waiting: Delivery[] = [];
// In panel mode, documents open as plugin panels, which need no mounted Folio.
let panelOpener: Opener | null = null;

export function hasOpener(): boolean { return panelOpener !== null || openers.size > 0; }

function openerFor(intent: Delivery): Opener | undefined {
  if (intent.kind === "agent-chat") return agentOpeners.values().next().value;
  return (intent.path ? panelOpener : null) ?? openers.values().next().value;
}

// A re-offered intent (lapsed lease, lost ack) must never open a second tab.
const opened = new Set<string>();
const opening = new Set<string>();

/** Run an intent now if a panel can open it; otherwise hold it for the next panel. */
export function runOrHold(intent: Delivery, onOpened: (intent: Delivery) => void): boolean {
  if (intent.generation !== state.connection?.generation || intent.source !== sourceKey()) return true;
  const key = JSON.stringify([intent.source, intent.id]);
  if (opened.has(key)) { onOpened(intent); return true; }
  if (opening.has(key)) return true;
  const open = openerFor(intent);
  if (!open) {
    if (!waiting.some(held => held.id === intent.id)) waiting.push(intent);
    return false;
  }
  const complete = () => {
    opened.add(key);
    if (opened.size > 200) opened.delete(opened.values().next().value!);
    onOpened(intent);
  };
  let result: ReturnType<Opener>;
  try { result = open(intent); }
  catch (cause) {
    // A browser tab refused a ticket URL; retire the intent instead of having it offered again.
    if (!(cause instanceof RefusedLaunch)) throw cause;
    complete();
    return true;
  }
  if (result) {
    opening.add(key);
    void result.then(complete, () => {}).finally(() => opening.delete(key));
  } else complete();
  return true;
}

/** Told when an opener comes or goes: the pump's subscription asks for what this client can now carry out. */
const openerListeners = new Set<() => void>();
export function subscribeOpeners(listener: () => void): () => void {
  openerListeners.add(listener);
  return () => { openerListeners.delete(listener); };
}
function openersChanged(): void { for (const listener of [...openerListeners]) listener(); }

export function lendAgentOpener(open: Opener, onOpened: (intent: Delivery) => void): () => void {
  agentOpeners.add(open);
  for (const intent of waiting.splice(0)) runOrHold(intent, onOpened);
  openersChanged();
  return () => { agentOpeners.delete(open); openersChanged(); };
}

export function lendOpener(open: Opener, onOpened: (intent: Delivery) => void): () => void {
  openers.add(open);
  for (const intent of waiting.splice(0)) runOrHold(intent, onOpened);
  openersChanged();
  return () => { openers.delete(open); openersChanged(); };
}

/** Installs the reader-panel opener, which takes every intent that names its document. */
export function setPanelOpener(open: Opener, onOpened: (intent: Delivery) => void): () => void {
  panelOpener = open;
  for (const intent of waiting.splice(0)) runOrHold(intent, onOpened);
  openersChanged();
  return () => { if (panelOpener === open) { panelOpener = null; openersChanged(); } };
}

/** Stable across connection generations, so returning to a daemon preserves deduplication. */
export function sourceKey(): string {
  return JSON.stringify([state.connection?.tetherPath, state.connection?.profile, state.status.tether]);
}

export function acceptBatch(batch: PumpBatch): void {
  if (state.connection?.generation !== batch.connection?.generation || state.status.tether !== batch.status.tether) waiting.length = 0;
  setState({ connection: batch.connection, folio: batch.folio, folioRevision: batch.folioRevision, notices: batch.notices, buttons: batch.buttons, readerPanels: batch.readerPanels === true, status: batch.status, goAgents: batch.goAgents ?? {} });
}

/** The plugin server stopped answering; `stopped` once retries have given up and only Reconnect or a person's action resumes. */
export function disconnect(stopped = false): void {
  waiting.length = 0;
  // Which agents have documents is kept: their Go menus stay, and say that Tether can't be reached when opened.
  setState({ connection: null, folio: null, folioRevision: undefined, notices: {}, status: stopped
    ? { connected: false, tether: null, error: "Paseo's Tether plugin stopped answering. Reconnect; if that doesn't help, restart Paseo.", stopped: true }
    : { connected: false, tether: null, error: "Connection interrupted. Retrying…" } });
}
