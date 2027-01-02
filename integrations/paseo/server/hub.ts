import { localTransport, type LibraryTransport } from "./transport";
import type { TetherConnection } from "./connection";
import { PASEO_PLUGIN_RELOAD } from "../shared/plugin-version";
import type { Connection, FolioEntry, GoAgent, HubStatus, Intent, Notice, PumpBatch } from "../shared/contracts";
import { RECONNECT_GIVE_UP_MS, reconnectDelay, withRetries } from "../shared/retry";
import { TetherError, transientTether } from "./errors";
import { folioEntrySchema, folioViewSchema, type FolioView } from "../shared/contracts";

/** One intent as Tether's event stream carries it. */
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
/** What the stream's `host` event carries: every pending intent, the Folio version, and which agent-chat host Tether shows intents to. */
export type WaitBatch = { cursor: number; folio: number; intents: TetherIntent[]; instanceId: string; goAgents?: Record<string, GoAgent>; agentChatHost?: string | null };

/** The Paseo lookup the hub needs, supplied from a handler context. */
export type PaseoLookup = {
  terminalWorkspace(terminalId: string): Promise<string | null>;
};

export type HubOptions = {
  /** The plugin's connection to Tether; tests supply a fake with the same surface. */
  tether: Pick<TetherConnection, "on" | "start" | "reconnect" | "request" | "instance">;
  connection?: Connection;
  now?: () => number;
  leaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Whether header-button notices are wanted; read on every pump. */
  buttons?: () => boolean;
  /** Whether readers open as plugin panels; read on every pump. */
  readerPanels?: () => boolean;
  agentChatHost?: () => string | undefined;
  /** Whether the Go connection stopped retrying; clients then offer Reconnect as for the wait. */
  goStopped?: () => boolean;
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

const GO_STOPPED = "Tether's Go connection to Paseo stopped after failing for five minutes. Reconnect to try again.";

/** A failed documents list, said plainly with what to do; the Go menu shows it beside its retry. */
function agentDocumentsError(cause: unknown): Error {
  if (cause instanceof TetherError && transientTether(cause)) return new TetherError(cause.code, "Tether didn't answer in time. Try again; if it keeps happening, restart Tether.");
  return cause instanceof Error ? cause : new Error(String(cause));
}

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
  private stopped = false;
  private offs: Array<() => void> = [];
  /** The newest `host` batch not yet carried out; batches are absorbed one at a time, and only the newest matters. */
  private pending: WaitBatch | null = null;
  private absorbing = false;
  /** A batch whose retries stopped after five minutes; Reconnect carries it out again. */
  private abandoned: WaitBatch | null = null;
  private agentChatTold: string | null = null;
  /** What Tether is being told now; a batch arriving meanwhile doesn't ask again. */
  private agentChatAsking: string | null | undefined;
  private revision = 0;
  private folioRevision = 0;
  /** Clients' subscriptions that show an agent chat: while any is open, Tether shows this plugin agent-chat intents. */
  private agentChatWatchers = 0;
  private cursor = 0;
  private folioVersion = -1;
  private instanceId: string | null = null;
  private folio: FolioEntry[] | null = null;
  /** Which Paseo agents have documents, as Tether's wait last said. */
  private goAgents: Record<string, GoAgent> = {};
  /** Each agent's documents list under way; asks for the same agent while it runs share it. */
  private readonly agentLists = new Map<string, Promise<FolioEntry[]>>();
  /** Each client's last reported theme, sent to Tether once, and again only after Tether restarts. */
  private readonly themes = new Map<string, string | null>();
  private readonly held = new Map<string, Held>();
  private readonly notices = new Map<string, Announced>();
  private readonly waiters = new Set<() => void>();
  private lookup: PaseoLookup | null = null;
  private status: HubStatus = { connected: false, tether: null, error: null };

  constructor(private readonly options: HubOptions) {
    this.transport = localTransport(options.tether, options.readerHost ?? (async () => ""));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  /** Remember how to reach Paseo; the handler context is the only source. */
  attach(lookup: PaseoLookup): void { this.lookup = lookup; }

  start(): void {
    if (this.stopped || this.offs.length) return;
    this.offs = [
      this.options.tether.on("status", status => this.connectionChanged(status)),
      this.options.tether.on("host", batch => this.receive(batch as WaitBatch)),
    ];
    this.options.tether.start();
  }

  /** A person acted: restart the connection if it stopped retrying. Returns whether it restarted. */
  reconnect(): boolean {
    if (this.stopped) return false;
    const abandoned = this.abandoned;
    // The connection too: the replay may make no request, and Start or Restart Tether expects both to start again.
    const restarted = this.options.tether.reconnect();
    if (abandoned && !this.pending) { this.receive(abandoned); return true; }
    return restarted;
  }

  stop(): void {
    this.stopped = true;
    for (const off of this.offs) off();
    this.offs = [];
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
    if (next.connected === this.status.connected && next.error === this.status.error && next.tether === this.status.tether && !!next.stopped === !!this.status.stopped) return;
    this.status = next;
    this.changed();
  }

  /** The connection went down or stopped: clients show why, and Reconnect once it stopped retrying. */
  private connectionChanged(status: { connected: boolean; error: TetherError | null; stopped: boolean }): void {
    if (status.connected) return;
    // A Tether older than this plugin has no Paseo connection to offer; a newer one asks for a plugin reload.
    const error = status.error?.code === "usage" && status.error.message !== PASEO_PLUGIN_RELOAD
      ? "This Tether version doesn't support Paseo. Update Tether, or set a newer tether command in settings."
      : status.error?.message ?? null;
    this.setStatus({ connected: false, tether: this.status.tether, error, ...(status.stopped ? { stopped: true } : {}) });
  }

  /** A `host` batch arrived: carry it out after any under way, retrying a failure while no newer batch comes. */
  private receive(batch: WaitBatch): void {
    this.pending = batch;
    this.abandoned = null;
    if (this.absorbing) return;
    this.absorbing = true;
    void (async () => {
      let attempt = 0, failingSince = 0;
      while (this.pending && !this.stopped) {
        const next = this.pending;
        try {
          await this.absorb(next);
          if (this.pending === next) this.pending = null;
          attempt = 0; failingSince = 0;
        } catch (cause) {
          if (this.stopped) break;
          failingSince ||= this.now();
          const stop = this.now() - failingSince >= RECONNECT_GIVE_UP_MS;
          this.setStatus({ connected: false, tether: this.status.tether, error: cause instanceof Error ? cause.message : String(cause), ...(stop ? { stopped: true } : {}) });
          if (stop) { this.abandoned = next; this.pending = null; break; }
          await this.sleep(reconnectDelay(attempt++));
        }
      }
      this.absorbing = false;
    })();
  }

  /** One batch: absorb intents, then refresh Folio if it changed. */
  async absorb(batch: WaitBatch): Promise<void> {
    this.assertActive();
    if (batch.instanceId !== this.instanceId) {
      // A restarted daemon numbers intents and Folio versions from scratch, and has forgotten the clients' themes.
      if (this.instanceId !== null) void this.resendThemes();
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
      // The stream sends every pending intent each time; those already carried out wait only for their acknowledgement.
      if (intent.seq <= this.cursor || this.held.has(intent.id)) continue;
      this.cursor = Math.max(this.cursor, intent.seq);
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
    if (batch.goAgents && JSON.stringify(batch.goAgents) !== JSON.stringify(this.goAgents)) {
      this.goAgents = batch.goAgents;
      this.changed();
    }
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
    this.agentChatTold = batch.agentChatHost ?? null;
    await this.syncAgentChat();
  }

  /**
   * Tether shows agent-chat intents to this plugin only while a client's subscription shows an agent chat. Tether is told
   * whenever what it last said it shows (`agentChatTold`) differs.
   */
  private async syncAgentChat(): Promise<void> {
    const wanted = this.agentChatWatchers > 0 ? this.options.agentChatHost?.() ?? null : null;
    if (wanted === this.agentChatTold || wanted === this.agentChatAsking || !this.instanceId) return;
    this.agentChatAsking = wanted;
    try {
      await this.transport.agentChatHost(wanted);
      this.agentChatTold = wanted;
    } finally { if (this.agentChatAsking === wanted) this.agentChatAsking = undefined; }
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
  /**
   * A client's subscription: the hub's state at once, then again on each change, until `signal` ends it. An executor's
   * batches also carry the intents it is to carry out, each leased to it until acknowledged or the lease lapses.
   */
  async watch(executor: boolean, agentChat: boolean, signal: AbortSignal, push: (batch: PumpBatch) => unknown): Promise<void> {
    const wake = () => this.wake();
    signal.addEventListener("abort", wake, { once: true });
    if (agentChat) { this.agentChatWatchers += 1; void this.syncAgentChat().catch(() => {}); }
    try {
      let revision = -1;
      while (!signal.aborted && !this.stopped) {
        while (!signal.aborted && !this.stopped && this.revision <= revision && !(executor && this.offerable().some(held => held.intent.kind !== "agent-chat" || agentChat))) {
          // Wake for a lease that lapses, so its intent is offered again.
          const lapses = executor ? [...this.held.values()].map(held => held.leaseUntil - this.now()).filter(ms => ms > 0) : [];
          await this.nextChange(lapses.length ? Math.min(...lapses) : undefined);
        }
        if (signal.aborted || this.stopped) return;
        const batch = this.batch(executor, agentChat);
        revision = batch.revision;
        await push(batch);
      }
    } finally {
      signal.removeEventListener("abort", wake);
      if (agentChat) { this.agentChatWatchers -= 1; void this.syncAgentChat().catch(() => {}); }
    }
  }

  /** The hub's state for a client now; an executor's leases what it is to carry out. */
  batch(executor: boolean, agentChat = false): PumpBatch {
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
      status: this.status.stopped || !this.options.goStopped?.() ? this.status : { ...this.status, stopped: true, error: this.status.error ?? GO_STOPPED },
      goAgents: this.goAgents,
    };
  }

  /**
   * One agent's documents, archived ones included, through a query for that agent alone. Asks for the same agent while one runs
   * share it; a failure that may pass by itself is retried on phase B's terms.
   */
  agentDocuments(agentId: string): Promise<FolioEntry[]> {
    this.assertActive();
    let rows = this.agentLists.get(agentId);
    if (!rows) {
      rows = withRetries(() => this.transport.list("all", `paseo:${agentId}`), transientTether, this.sleep)
        .then(data => { this.assertActive(); return folioEntries(data.files); }, cause => { throw agentDocumentsError(cause); })
        .finally(() => this.agentLists.delete(agentId));
      this.agentLists.set(agentId, rows);
    }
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

  /** A client's theme reaches Tether only when it changes; Tether learns it again after a restart from `resendThemes`. */
  async theme(clientId: string, theme: string | null): Promise<{ updated: boolean }> {
    this.assertActive();
    if (this.themes.has(clientId) && this.themes.get(clientId) === theme) return { updated: true };
    await this.transport.theme(clientId, theme);
    this.themes.set(clientId, theme);
    return { updated: true };
  }

  /** A theme whose re-send keeps failing is forgotten, so the client's next report sends it. */
  private async resendThemes(): Promise<void> {
    for (const [clientId, theme] of [...this.themes]) {
      await withRetries(() => this.transport.theme(clientId, theme), transientTether, this.sleep)
        .catch(() => { if (this.themes.get(clientId) === theme) this.themes.delete(clientId); });
      if (this.stopped) return;
    }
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
