import { localTransport, type LibraryTransport } from "./transport";
import type { Connection, FolioEntry, HubStatus, Intent, Notice, PumpBatch } from "../shared/contracts";
import { folioEntrySchema, folioViewSchema, type FolioView } from "../shared/contracts";
import type { TetherRunner } from "./tether-cli";

/** One intent as `tether paseo wait` returns it. */
type TetherIntent = {
  id: string;
  seq: number;
  url?: string;
  path?: string;
  documentId?: string;
  machineId?: string;
  kind: "document" | "recents" | "agent-chat";
  roleId?: string;
  origin: "user" | "agent";
  target?: Record<string, string>;
  expiresAt: number;
};
export type WaitBatch = { cursor: number; folio: number; intents: TetherIntent[]; instanceId: string };

/** The Paseo lookup the hub needs, supplied from a handler context. */
export type PaseoLookup = {
  terminalWorkspace(terminalId: string): Promise<string | null>;
};

export type HubOptions = {
  run: TetherRunner;
  connection?: Connection;
  now?: () => number;
  leaseMs?: number;
  pumpMs?: number;
  waitSeconds?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Whether header-button notices are wanted; read on every pump. */
  buttons?: () => boolean;
  /** Whether readers open as plugin panels; read on every pump. */
  readerPanels?: () => boolean;
  agentChatHost?: () => string | undefined;
  /** Verified local identity, independent of the turn adapter's connection state. */
  readerHost?: () => Promise<string>;
};

/**
 * `freshUntil` bounds staleness: a request no client carried out in time is dropped, so a Paseo window
 * that opens later does not open a panel or chat the user asked for long ago. Tether sets the bound
 * (its own queue drops the intent at the same moment); no intent carries a ticket.
 */
type Held = { intent: Intent; leaseUntil: number; freshUntil: number; notices: Map<string, Announced> };
type Announced = { path?: string; documentId?: string; machineId?: string; at: number };
/** One `folio list --view all` run for agent documents, at the Folio revision it started from. */
type AgentFolio = { revision: number; rows: Promise<FolioEntry[]>; settled: boolean };

function fileName(path: string): string {
  return path.split("/").pop()?.replace(/\.(md|markdown)$/i, "") ?? path;
}

function folioEntries(files: Array<Record<string, unknown>>): FolioEntry[] {
  return files.map(file => ({
    ...(typeof file.id === "string" ? { documentId: file.id } : {}),
    ...(typeof file.machineId === "string" ? { machineId: file.machineId } : {}),
    path: String(file.path),
    name: String(file.name ?? fileName(String(file.path))),
    directory: String(file.directory ?? ""),
    repository: typeof file.repository === "string" ? file.repository : null,
    pinned: file.pinned === true,
    missing: file.missing === true,
    ...folioEntrySchema.pick({ agents: true, seen: true, unread: true, view: true, hasConversation: true }).parse(file),
    attentionCount: typeof file.attentionCount === "number" ? file.attentionCount : 0,
    openedAt: typeof file.openedAt === "number" ? file.openedAt : 0,
  }));
}

/**
 * The plugin's single piece of state. It pulls Tether's queue for the whole
 * installation, hands each user intent to exactly one client that can open
 * tabs (leased until acked), and turns agents' announcements into
 * per-workspace notices. Focus moves only on a user's action.
 */
export class Hub {
  private readonly transport: LibraryTransport;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private running = false;
  private stopped = false;
  private revision = 0;
  private folioRevision = 0;
  private agentChatUntil = 0;
  private cursor = 0;
  private folioVersion = -1;
  private instanceId: string | null = null;
  private folio: FolioEntry[] | null = null;
  private agentFolio?: AgentFolio;
  /** The one list queued behind a running one, shared by everyone who asked after it started. */
  private agentFolioNext?: Promise<FolioEntry[]>;
  /** Each client's last reported theme; a re-send of the same theme changes nothing. */
  private readonly themes = new Map<string, string | null>();
  private readonly held = new Map<string, Held>();
  private readonly notices = new Map<string, Announced>();
  private readonly waiters = new Set<() => void>();
  private lookup: PaseoLookup | null = null;
  private status: HubStatus = { connected: false, tether: null, error: null };

  constructor(private readonly options: HubOptions) {
    this.transport = localTransport(options.run, options.readerHost);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  /** Remember how to reach Paseo; the handler context is the only source. */
  attach(lookup: PaseoLookup): void { this.lookup = lookup; }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.stopped = true;
    this.wake();
  }

  presentationChanged(): void { this.changed(); }

  private assertActive(): void {
    if (this.stopped) throw new Error("Tether connection changed. Retry from the current view.");
  }

  private changed(): void {
    this.revision += 1;
    this.wake();
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private setStatus(next: HubStatus): void {
    if (next.connected === this.status.connected && next.error === this.status.error && next.tether === this.status.tether) return;
    this.status = next;
    this.changed();
  }

  private async loop(): Promise<void> {
    let backoff = 1_000;
    while (this.running) {
      try {
        await this.pullOnce();
        backoff = 1_000;
      } catch (cause) {
        if (this.stopped) break;
        // A Tether release older than the Paseo channel rejects `tether paseo` as unknown.
        const outdated = (cause as { code?: unknown }).code === "usage";
        const error = outdated ? "This Tether version doesn't support Paseo. Update Tether, or set a newer tether command in settings." : cause instanceof Error ? cause.message : String(cause);
        this.setStatus({ connected: false, tether: this.status.tether, error });
        await this.sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  /** One `tether paseo wait` round: absorb intents, then refresh Folio if it changed. */
  async pullOnce(): Promise<void> {
    this.assertActive();
    const batch = await this.transport.pull(this.cursor, this.folioVersion, this.options.waitSeconds ?? 20, this.agentChatUntil > this.now() ? this.options.agentChatHost?.() : undefined);
    this.assertActive();
    if (batch.instanceId !== this.instanceId) {
      // A restarted daemon numbers intents and Folio versions from scratch.
      this.instanceId = batch.instanceId;
      this.cursor = 0;
      this.folioVersion = -1;
      this.folio = null;
      this.held.clear();
      this.notices.clear();
      this.status = { connected: false, tether: batch.instanceId, error: null };
    }
    const acknowledged: string[] = [];
    for (const intent of batch.intents) {
      this.cursor = Math.max(this.cursor, intent.seq);
      if (this.held.has(intent.id)) continue;
      if (intent.kind === "agent-chat") {
        const workspaceId = await this.workspaceFor(intent.target);
        this.assertActive();
        if (intent.origin !== "user" || !workspaceId || !intent.roleId || !intent.documentId) { acknowledged.push(intent.id); continue; }
        this.held.set(intent.id, { intent: { kind: "agent-chat", id: intent.id, roleId: intent.roleId, documentId: intent.documentId, workspaceId }, leaseUntil: 0, freshUntil: intent.expiresAt, notices: new Map() });
        this.changed();
        continue;
      }
      if (intent.origin === "agent" || intent.kind !== "document") {
        acknowledged.push(intent.id);
        if (intent.origin === "agent" && intent.path) {
          const workspace = await this.workspaceFor(intent.target);
          this.assertActive();
          this.announce(intent, workspace);
        }
        continue;
      }
      const workspaceId = await this.workspaceFor(intent.target);
      this.assertActive();
      if (!workspaceId || !intent.url) { acknowledged.push(intent.id); continue; }
      this.held.set(intent.id, { intent: { id: intent.id, url: intent.url, workspaceId, ...(intent.path ? { path: intent.path } : {}), ...(intent.documentId ? { documentId: intent.documentId } : {}) }, leaseUntil: 0, freshUntil: intent.expiresAt,
        notices: new Map([...this.notices].filter(([, notice]) => (notice.documentId ? notice.documentId === intent.documentId : notice.path === intent.path))),
      });
      this.changed();
    }
    this.cursor = Math.max(this.cursor, batch.cursor);
    for (let index = 0; index < acknowledged.length; index += 256) {
      await this.transport.acknowledge(acknowledged.slice(index, index + 256));
      this.assertActive();
    }
    if (batch.folio !== this.folioVersion) {
      await this.refreshFolio();
      this.assertActive();
      this.folioVersion = batch.folio;
    }
    this.setStatus({ connected: true, tether: batch.instanceId, error: null });
  }

  private async workspaceFor(target?: Record<string, string>): Promise<string | null> {
    if (target?.workspaceId) return target.workspaceId;
    if (target?.terminalId && this.lookup) return this.lookup.terminalWorkspace(target.terminalId).catch(() => null);
    return null;
  }

  /** Named from Folio when it knows the document, so the title stays current. */
  private notice(value: Announced): Notice {
    const entry = this.folio?.find(entry => value.documentId ? entry.documentId === value.documentId : entry.path === value.path);
    return { path: value.path, ...(value.documentId ? { documentId: value.documentId } : {}), ...(value.machineId ? { machineId: value.machineId } : {}), name: entry?.name ?? fileName(value.path ?? "Document") };
  }

  private announce(intent: TetherIntent, workspaceId: string | null): void {
    if (!workspaceId) return;
    this.notices.set(workspaceId, { path: intent.path, documentId: intent.documentId, machineId: intent.machineId, at: this.now() });
    this.changed();
  }

  private async refreshFolio(): Promise<void> {
    const data = await this.transport.list();
    this.assertActive();
    const entries = folioEntries(data.files);
    this.folio = entries;
    this.folioRevision += 1;
    // A notice lasts until its document is opened anywhere, which records a newer open.
    for (const [workspaceId, notice] of this.notices) {
      if ((entries.find(entry => notice.documentId ? entry.documentId === notice.documentId : entry.path === notice.path)?.openedAt ?? 0) > notice.at) this.notices.delete(workspaceId);
    }
    this.changed();
  }

  private nextChange(ms?: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => { if (timer) clearTimeout(timer); this.waiters.delete(done); resolve(); };
      const timer = ms === undefined ? undefined : setTimeout(done, Math.max(ms, 1));
      this.waiters.add(done);
    });
  }

  /** Unleased intents still fresh; stale ones are dropped. */
  private offerable(): Held[] {
    const current = this.now();
    for (const [id, held] of this.held) if (held.freshUntil <= current) this.held.delete(id);
    return [...this.held.values()].filter(held => held.leaseUntil <= current);
  }

  /** Long-poll for clients. Executors lease intents; others only read state. */
  async pump(revision: number, executor: boolean, agentChat = false): Promise<PumpBatch> {
    if (agentChat) this.agentChatUntil = this.now() + 55_000;
    let expired = false;
    const deadline = setTimeout(() => { expired = true; this.wake(); }, this.options.pumpMs ?? 25_000);
    try {
      while (this.running && !expired && this.revision <= revision && !(executor && this.offerable().some(held => held.intent.kind !== "agent-chat" || agentChat))) {
        // Wake early for a lease that lapses before the deadline.
        const lapses = executor ? [...this.held.values()].map(held => held.leaseUntil - this.now()).filter(ms => ms > 0) : [];
        await this.nextChange(lapses.length ? Math.min(...lapses) : undefined);
      }
    } finally { clearTimeout(deadline); }
    const leaseUntil = this.now() + (this.options.leaseMs ?? 10_000);
    const intents = executor ? this.offerable().filter(held => held.intent.kind !== "agent-chat" || agentChat).map(held => { held.leaseUntil = leaseUntil; return held.intent; }) : [];
    return {
      connection: this.options.connection ?? null,
      revision: this.revision,
      folioRevision: this.folioRevision,
      intents,
      folio: this.folio,
      notices: this.options.buttons?.() === false ? {} : Object.fromEntries([...this.notices].map(([workspaceId, notice]) => [workspaceId, this.notice(notice)])),
      buttons: this.options.buttons?.() !== false,
      readerPanels: this.options.readerPanels?.() === true,
      status: this.status,
    };
  }

  /** Reuse the Folio change stream; include archived registrations in the badge. */
  async agentDocuments(agentId: string): Promise<FolioEntry[]> {
    return (await this.agentRows()).filter(row => row.agents?.some(agent => agent.receiverId === `paseo:${agentId}`));
  }

  /** Lists never overlap: a newer revision waits for the running list, then one follow-up serves all who asked. */
  private agentRows(): Promise<FolioEntry[]> {
    this.assertActive();
    const current = this.agentFolio;
    if (current?.revision === this.folioRevision) return current.rows;
    if (current && !current.settled) {
      return this.agentFolioNext ??= current.rows.then(() => {}, () => {}).then(() => { this.agentFolioNext = undefined; return this.agentRows(); });
    }
    const rows = this.transport.list("all").then(data => { this.assertActive(); return folioEntries(data.files); });
    const run: AgentFolio = this.agentFolio = { revision: this.folioRevision, rows, settled: false };
    void rows.then(() => { run.settled = true; }, () => { run.settled = true; if (this.agentFolio === run) this.agentFolio = undefined; });
    return rows;
  }

  async ack(ids: string[]): Promise<number> {
    this.assertActive();
    const done = ids.filter(id => this.held.has(id));
    for (let index = 0; index < done.length; index += 256) {
      const chunk = done.slice(index, index + 256);
      await this.transport.acknowledge(chunk);
      this.assertActive();
      for (const id of chunk) {
        const held = this.held.get(id);
        // The client opened the tab. Retire only announcements that this launch
        // consumed; a newer announcement, even for the same path, stays pending.
        for (const [workspaceId, notice] of held?.notices ?? []) {
          if (this.notices.get(workspaceId) === notice) {
            this.notices.delete(workspaceId);
            this.changed();
          }
        }
        this.held.delete(id);
      }
    }
    return done.length;
  }

  /** Open a document for the user; the tab returns through `pump` as an intent. */
  async open(path: string, workspaceId: string, openThreads = false): Promise<void> {
    this.assertActive();
    await this.transport.open(path, workspaceId, openThreads);
    this.assertActive();
  }

  async agentChat(documentId: string, roleId: string) {
    this.assertActive();
    const hostId = this.options.agentChatHost?.();
    if (!hostId) throw new Error("Agent chat navigation is unavailable.");
    const receiver = await this.transport.agentChat(documentId, roleId, hostId);
    this.assertActive();
    if (receiver.hostId !== this.options.agentChatHost?.()) throw new Error("The role changed Paseo hosts.");
    return receiver;
  }

  async theme(clientId: string, theme: string | null): Promise<{ updated: boolean }> {
    this.assertActive();
    await this.transport.theme(clientId, theme);
    if (this.themes.has(clientId) && this.themes.get(clientId) === theme) return { updated: true };
    this.themes.set(clientId, theme);
    this.folioRevision += 1;
    this.changed();
    return { updated: true };
  }

  async pin(path: string, pinned: boolean): Promise<void> {
    this.assertActive();
    await this.transport.pin(path, pinned);
  }

  /** A Folio view URL for this client's workspace. */
  async folioView(workspaceId: string): Promise<FolioView> {
    this.assertActive();
    return folioViewSchema.parse(await this.transport.folio(workspaceId));
  }
}
