import type { Database } from "bun:sqlite";
import { LOCAL_HOSTS, deliveryOf, isLocalHost } from "../hosts/routes/local";
import { settled, unsettledSql, type HostSubscription, type HostSignal, type ReachInventory } from "../../integrations/paseo/shared/turns";
export type { HostSubscription, HostSignal } from "../../integrations/paseo/shared/turns";

/**
 * How long a Go a host took but cannot look up waits for the agent's first call on the document,
 * when the host never reports the agent idle. Proposed in evidence/F1.md; the value is Hart's.
 */
export const UNCONFIRMED_GO_LIMIT_MS = 2 * 60 * 60_000;
/** What the reader shows for one agent on a document. `underway` is the working name of a Go in flight. */
export type AgentState = "ready" | "busy" | "underway" | "failed" | "unavailable";
export const GO_REASONS = {
  idleWithoutCall: "The agent went idle without opening the document.",
  limit: `The agent didn't open the document within ${UNCONFIRMED_GO_LIMIT_MS / 3_600_000} hours.`,
  replaced: "Replaced by a later Go.",
} as const;
/** `held` counts the adapter's open event streams; while one is open the lease needs no renewal. */
type Lease = { instance: string; token: string; until: number; held?: number };
type Activity = { running: boolean };
const fail = (message: string, status = 409) => Object.assign(new Error(message), { code: "turn_conflict", status });
const key = (documentId: string, agentId: string) => JSON.stringify([documentId, agentId]);
const recipient = (subscription: Pick<HostSubscription, "agentId" | "recipientId">) => subscription.recipientId ?? subscription.agentId;
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** The marker that ends every Go message; Paseo shows it as a document chip. It names the agent the Go is for: its name, or its placeholder until it names itself. */
/** `title` is the document's title as the Folio shows it, so a chat can name the document without listing any. */
const goMarker = (path: string, documentId: string, signalId: string, name?: string, title?: string) => `<tether-turn path="${xml(path)}" document-id="${xml(documentId)}" signal-id="${signalId}"${name ? ` agent="${xml(name)}"` : ""}${title ? ` title="${xml(title)}"` : ""} />`;
/** A review carried in a Go: JSON with `<` escaped, so the block's end tag never occurs inside it. */
const goReview = (review: string) => `<tether-review>${review.replaceAll("<", "\\u003c")}</tether-review>`;
/** The review a Go's message carries, parsed; the message is its one copy. */
export const carriedReview = (text: string): unknown => {
  const block = /<tether-review>([^]*)<\/tether-review>/.exec(text)?.[1];
  return block === undefined ? undefined : JSON.parse(block);
};
/** The human's request a Go carries: one note, or several in the order written, the earliest first. */
export type GoRequest = string | string[];
const requestOf = (signal: HostSignal): GoRequest | undefined => {
  const request = (carriedReview(signal.text) as { request?: unknown } | undefined)?.request;
  return typeof request === "string" || Array.isArray(request) && request.every(item => typeof item === "string") ? request as GoRequest : undefined;
};
/** Rows of unsettled invitations; settled ones stay for receipts and are never read in bulk. */
const UNSETTLED = unsettledSql();

/**
 * Durable Go invitations: one lifecycle for every host. A press is never refused. A send is
 * repeated only by an adapter that proved the earlier one did not arrive.
 */
export class HostTurns {
  private listeners = new Set<() => void>();
  private progress = new Set<(signal: HostSignal) => void>();
  private leases = new Map<string, Lease>();
  private revision: number;
  private inventories = new Map<string, ReachInventory>();
  /** Whether each host reports its recipient running a turn: a live fact, never stored. */
  private activities = new Map<string, Activity>();
  private limitTimer?: ReturnType<typeof setTimeout>;
  constructor(private db: Database, private now = Date.now) {
    this.revision = (db.query("SELECT revision FROM host_turn_meta").get() as { revision: number }).revision;
    this.schedule();
  }
  connected(owner: string, hostId: string): boolean {
    return this.live(this.leases.get(key(owner, hostId)));
  }
  private live(lease: Lease | undefined): lease is Lease {
    return !!lease && (!!lease.held || lease.until > this.now());
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** Called with each Go that arrives (accepted) or whose turn finishes (completed). */
  onProgress(listener: (signal: HostSignal) => void): () => void { this.progress.add(listener); return () => { this.progress.delete(listener); }; }
  private progressed(signal: HostSignal): void {
    if (signal.handoff || signal.state !== "accepted" && signal.state !== "completed") return;
    for (const listener of this.progress) listener(signal);
  }
  private changed(): void {
    this.db.query("UPDATE host_turn_meta SET revision=revision+1").run();
    this.revision++;
    this.schedule();
    for (const listener of this.listeners) listener();
  }
  close(): void { clearTimeout(this.limitTimer); }
  /**
   * Every registration, with the host that delivers to its participant. The endpoint and the path each
   * have one home. A participant with no host endpoint (a session that pulls its Go with `tether wait`) is pulled.
   */
  subscriptions(): HostSubscription[] {
    return (this.db.query(`SELECT r.document_id, r.participant_id, r.invitation_id, r.availability,
        e.receiver_id, COALESCE(e.host_id, '${LOCAL_HOSTS.terminal}') AS host_id, COALESCE(e.owner, 'local') AS owner, d.path, d.machine_id
      FROM registrations r LEFT JOIN endpoints e ON e.participant_id=r.participant_id
      JOIN documents d ON d.id=r.document_id ORDER BY r.rowid`).all() as Array<Record<string, string | null>>).map(row => {
      const subscription: HostSubscription = { documentId: row.document_id!, path: row.path!, machineId: row.machine_id!, agentId: row.participant_id!,
        recipientId: row.receiver_id ?? row.participant_id!, hostId: row.host_id!, owner: row.owner! };
      if (row.invitation_id) subscription.signalId = row.invitation_id;
      if (row.availability) subscription.availability = row.availability;
      return subscription;
    });
  }
  private registration(documentId: string, agentId: string): HostSubscription | undefined {
    return this.subscriptions().find(s => s.documentId === documentId && s.agentId === agentId);
  }
  /** Store a registration and its participant's endpoint. */
  private put(s: HostSubscription): void {
    this.db.transaction(() => {
      this.db.query(`INSERT INTO endpoints(participant_id,receiver_id,host_id,owner) VALUES(?,?,?,?)
        ON CONFLICT(participant_id) DO UPDATE SET host_id=excluded.host_id, owner=excluded.owner,
        receiver_id=COALESCE(excluded.receiver_id, endpoints.receiver_id)`)
        .run(s.agentId, recipient(s) === s.agentId ? null : recipient(s), s.hostId, s.owner);
      this.db.query(`INSERT INTO registrations(document_id,participant_id,invitation_id,availability) VALUES(?,?,?,?)
        ON CONFLICT(document_id,participant_id) DO UPDATE SET invitation_id=excluded.invitation_id, availability=excluded.availability`)
        .run(s.documentId, s.agentId, s.signalId ?? null, s.availability ?? null);
    })();
  }
  signal(id: string): HostSignal | undefined {
    const row = this.db.query("SELECT payload FROM host_turn_signals WHERE id=?").get(id) as { payload: string } | null;
    return row ? JSON.parse(row.payload) : undefined;
  }
  private saveSignal(signal: HostSignal): void {
    this.db.query("INSERT INTO host_turn_signals VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload")
      .run(signal.signalId, signal.operationId, JSON.stringify(signal));
  }
  /** End an unsettled invitation; a pending one, never sent, is cancelled rather than failed. */
  private retire(signal: HostSignal, reason: string): void {
    if (settled(signal.state)) return;
    signal.state = signal.state === "pending" ? "cancelled" : "failed";
    signal.reason = reason;
    delete signal.wait;
    this.saveSignal(signal);
  }
  /** The connected Paseo host whose inventory lists this agent session, for a caller that didn't say. */
  hostOf(owner: string, recipientId: string): string | undefined {
    for (const [id, inventory] of this.inventories) {
      const [holder, hostId] = JSON.parse(id) as [string, string];
      if (holder === owner && this.connected(owner, hostId) && inventory.agents.some(agent => agent.id === recipientId)) return hostId;
    }
    return undefined;
  }
  inventory(owner: string, hostId: string): ReachInventory | undefined {
    return this.connected(owner, hostId) ? this.inventories.get(key(owner, hostId)) : undefined;
  }
  reportInventory(owner: string, hostId: string, token: string, inventory: ReachInventory): void {
    this.checkLease(owner, hostId, token);
    this.inventories.set(key(owner, hostId), inventory);
  }
  /** Every unsettled invitation. */
  private unsettled(): HostSignal[] {
    return (this.db.query(`SELECT payload FROM host_turn_signals WHERE ${UNSETTLED}`).all() as { payload: string }[])
      .map(row => JSON.parse(row.payload) as HostSignal);
  }
  /** Invitations of one registration, oldest first. */
  private invitationsOf(documentId: string, agentId: string): HostSignal[] {
    return this.unsettled().filter(s => !s.handoff && s.documentId === documentId && s.agentId === agentId)
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  }
  invite(input: Omit<HostSignal, "signalId" | "requestedAt" | "state" | "handoff">): HostSignal {
    const prior = this.db.query("SELECT payload FROM host_turn_signals WHERE operation_id=?").get(input.operationId) as { payload: string } | null;
    if (prior) {
      const existing = JSON.parse(prior.payload) as HostSignal;
      if (!existing.handoff || existing.documentId !== input.documentId || existing.agentId !== input.agentId || existing.hostId !== input.hostId) throw fail("Operation ID was already used for another invitation.");
      return existing;
    }
    const signal: HostSignal = { ...input, handoff: true, signalId: crypto.randomUUID(), requestedAt: new Date(this.now()).toISOString(), state: "pending" };
    this.saveSignal(signal); this.changed(); return signal;
  }
  created(owner: string, hostId: string, token: string, signalId: string, agentId: string): HostSignal {
    this.checkLease(owner, hostId, token);
    const signal = this.signal(signalId);
    if (!signal?.handoff || !signal.create || signal.owner !== owner || signal.hostId !== hostId || signal.state !== "pending") throw fail("Creation is no longer pending.");
    signal.recipientId = agentId;
    delete signal.create;
    this.saveSignal(signal); this.changed(); return signal;
  }
  register(input: HostSubscription): HostSubscription {
    const existing = this.registration(input.documentId, input.agentId);
    // One endpoint per participant: while it has registrations, a new one must use the same host and receiver.
    const current = existing ?? this.subscriptions().find(s => s.agentId === input.agentId);
    if (current && (current.hostId !== input.hostId || current.owner !== input.owner)) throw fail("The agent is registered to a different host connection.");
    if (current && recipient(current) !== recipient(input)) throw fail("Use role takeover to change the receiving session.");
    const subscription = { ...input, availability: existing?.availability ?? (isLocalHost(input.hostId) ? "Checking agent delivery" : undefined), signalId: existing?.signalId };
    this.put(subscription);
    this.changed();
    return subscription;
  }
  /** Rebind every document without replaying invitations sent to the previous session. */
  takeOver(agentId: string, recipientId: string, hostId: string, owner: string, expectedRecipient: string): void {
    const subscriptions = this.subscriptions().filter(s => s.agentId === agentId);
    if (!subscriptions.length) throw fail("This role has no Go registration.");
    for (const s of subscriptions) {
      if (s.owner !== owner) throw fail("This role belongs to a different connection.", 403);
      // The receiver has one home; Identities.takeOver may already have moved it to the new session.
      if (recipient(s) !== expectedRecipient && recipient(s) !== recipientId) throw fail("The role changed. Copy a fresh role takeover prompt.");
    }
    this.db.transaction(() => {
      for (const s of subscriptions) {
        if (recipient(s) === recipientId && s.hostId === hostId) continue;
        for (const signal of this.invitationsOf(s.documentId, s.agentId)) this.retire(signal, "Role taken over; invitation retired without replay. The previous session may already have received it.");
        this.put({ ...s, recipientId, hostId, signalId: undefined, availability: undefined });
      }
    })();
    this.changed();
  }
  unregister(documentId: string, agentId: string, owner?: string): boolean {
    const subscription = this.registration(documentId, agentId);
    if (!subscription) return false;
    if (owner && owner !== "local" && subscription.owner !== owner) throw fail("This registration belongs to a different connection.", 403);
    for (const signal of this.invitationsOf(documentId, agentId)) this.retire(signal, "Registration removed; delivery may already have been accepted.");
    this.db.query("DELETE FROM registrations WHERE document_id=? AND participant_id=?").run(documentId, agentId);
    this.changed();
    return true;
  }
  /**
   * Build an invitation for a press; publishing it is a separate durable step. `review` is what the
   * Go carries: the agent's review as `review` returns it; `seen`, what that review showed. `name` is the agent's.
   */
  prepare(documentId: string, agentId: string, operationId: string, review?: string, seen?: HostSignal["seen"], name?: string, forwards?: string[], title?: string): HostSignal {
    const prior = this.db.query("SELECT payload FROM host_turn_signals WHERE operation_id=?").get(operationId) as { payload: string } | null;
    if (prior) {
      const signal = JSON.parse(prior.payload) as HostSignal;
      if (signal.documentId !== documentId || signal.agentId !== agentId) throw fail("Operation ID was already used for a different turn.");
      return signal;
    }
    const subscription = this.registration(documentId, agentId);
    if (!subscription) throw fail("This agent is not registered on the document.");
    const signalId = crypto.randomUUID();
    const marker = goMarker(subscription.path, documentId, signalId, name, title);
    return { ...subscription, signalId, operationId, state: "pending", requestedAt: new Date(this.now()).toISOString(),
      text: review === undefined ? marker : `${goReview(review)}\n\n${marker}`, ...(review !== undefined && seen ? { seen } : {}), ...(forwards?.length ? { forwards } : {}) };
  }
  /**
   * Publish a prepared invitation once. A press is never refused: an earlier press of the same
   * registration that no adapter has claimed yet is replaced, since this one carries all it would.
   */
  enqueue(signal: HostSignal, capture?: (s: HostSignal) => string): HostSignal {
    const existing = this.signal(signal.signalId) ?? (this.db.query("SELECT payload FROM host_turn_signals WHERE operation_id=?").get(signal.operationId) as { payload: string } | null)?.payload;
    if (existing) return typeof existing === "string" ? JSON.parse(existing) : existing;
    if (!this.registration(signal.documentId, signal.agentId)) throw fail("This agent is not registered on the document.");
    this.db.transaction(() => {
      // The Gos whose undelivered requests this one carries aren't owed again.
      for (const id of signal.forwards ?? []) { const earlier = this.signal(id); if (earlier) { earlier.forwarded = true; this.saveSignal(earlier); } }
      for (const earlier of this.invitationsOf(signal.documentId, signal.agentId)) {
        if (earlier.state !== "pending") continue;
        // A press over a Go held by unsent text asks to send that text with it (requirement change 37).
        if (earlier.wait?.input === "draft") signal.withDraft = true;
        this.retire(earlier, GO_REASONS.replaced);
      }
      if (capture) signal.text = capture(signal);
      this.saveSignal(signal);
      this.db.query("UPDATE registrations SET invitation_id=? WHERE document_id=? AND participant_id=?").run(signal.signalId, signal.documentId, signal.agentId);
    })();
    this.changed();
    return signal;
  }
  /**
   * The human's request in an unsettled Go of this registration whose route carried no review, for `review`
   * to return; a route that carried the review delivered it already.
   */
  request(documentId: string, agentId: string): GoRequest | undefined {
    const signal = this.invitationsOf(documentId, agentId).filter(s => s.uncarried).at(-1);
    return signal ? requestOf(signal) : undefined;
  }
  /**
   * The requests the agent hasn't received, which the next press carries first, oldest first: those of each Go
   * of the registration that failed before arriving, is still unclaimed and so is replaced by the press, or was
   * retired unsent by a takeover or unregistering (cancelled with a reason; the human's own cancel gives none),
   * unless a later press already carried them (`forwarded`). A Go still in flight isn't counted: it may arrive.
   */
  undelivered(documentId: string, agentId: string): { signalIds: string[]; notes: string[] } {
    const rows = this.db.query(`SELECT payload FROM host_turn_signals WHERE json_extract(payload, '$.documentId')=? AND json_extract(payload, '$.agentId')=?
      AND (json_extract(payload, '$.state')='pending' OR json_extract(payload, '$.state')='failed' AND json_extract(payload, '$.acceptedAt') IS NULL
        OR json_extract(payload, '$.state')='cancelled' AND json_extract(payload, '$.reason') IS NOT NULL)
      AND json_extract(payload, '$.forwarded') IS NULL AND json_extract(payload, '$.handoff') IS NULL
      AND instr(json_extract(payload, '$.text'), '<tether-review>{"request"') = 1`).all(documentId, agentId) as { payload: string }[];
    const owed = rows.map(row => JSON.parse(row.payload) as HostSignal).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
    return { signalIds: owed.map(s => s.signalId), notes: owed.flatMap(s => { const request = requestOf(s); return request === undefined ? [] : typeof request === "string" ? [request] : request; }) };
  }
  /** A reader may withdraw a press no adapter has claimed. */
  cancel(documentId: string, agentId: string, signalId: string): HostSignal {
    const signal = this.signal(signalId);
    if (!signal || signal.handoff || signal.documentId !== documentId || signal.agentId !== agentId) throw fail("This queued turn is no longer current.");
    if (signal.state === "cancelled") return signal;
    if (signal.state !== "pending") throw fail("This turn has already started delivery and cannot be cancelled.");
    // No reason: the human withdrew it, so its request isn't owed (`undelivered`).
    signal.state = "cancelled";
    delete signal.wait; delete signal.reason;
    this.saveSignal(signal);
    this.changed();
    return signal;
  }
  /** The reader's view of each agent on a document, from its latest Go and its host's live reports. */
  agents(documentId: string) {
    return this.subscriptions().filter(s => s.documentId === documentId).map(s => {
      const signal = s.signalId ? this.signal(s.signalId) : undefined;
      const underway = !!signal && !settled(signal.state);
      const unavailable = !this.connected(s.owner, s.hostId) ? "The host turn adapter is disconnected" : s.availability;
      const busy = this.activities.get(this.activityKey(s.owner, s.hostId, recipient(s)))?.running === true;
      const state: AgentState = underway ? "underway" : unavailable ? "unavailable" : signal?.state === "failed" ? "failed" : busy ? "busy" : "ready";
      // A Go underway says what holds it: first the host's own unavailability, since nothing moves until it returns.
      const reason = state === "unavailable" ? unavailable : state === "underway" ? unavailable ?? signal!.reason : state === "failed" ? signal!.reason : undefined;
      return { agentId: s.agentId, delivery: deliveryOf(s.hostId), state,
        ...(reason ? { reason } : {}), ...(signal ? { signalId: signal.signalId } : {}),
        ...(signal?.state === "pending" ? { cancellable: true } : {}),
        ...(underway && !unavailable && signal!.wait ? { wait: signal!.wait } : {}) };
    });
  }
  /**
   * Grant one adapter instance a host connection. An out-of-process adapter renews it within 45 seconds or loses it;
   * the service's own adapter for a host it delivers to itself holds it until it releases it as the service stops.
   */
  lease(owner: string, hostId: string, instance: string): { token: string; until: number } {
    const id = key(owner, hostId), lease = this.leases.get(id), live = this.live(lease);
    if (live && lease.instance !== instance) throw fail("Another adapter owns this host connection.");
    const next: Lease = { instance, token: lease?.instance === instance ? lease.token : crypto.randomUUID(), until: isLocalHost(hostId) ? Infinity : this.now() + 45_000,
      ...(live && lease.instance === instance && lease.held ? { held: lease.held } : {}) };
    this.leases.set(id, next);
    if (!live) this.changed();
    return { token: next.token, until: next.until };
  }
  /**
   * An out-of-process adapter's open event stream holds its lease for as long as it stays open; call the returned function when
   * it closes. A lease granted within the last 45 seconds outlives the close, so an adapter reconnecting does not lose the one it just took.
   */
  /** The live lease's token for this host, if any: an event stream holds the lease it finds, and the next when it changes. */
  leaseToken(owner: string, hostId: string): string | undefined {
    const lease = this.leases.get(key(owner, hostId));
    return this.live(lease) ? lease.token : undefined;
  }
  hold(owner: string, hostId: string): () => void {
    const id = key(owner, hostId), lease = this.leases.get(id);
    if (!this.live(lease)) return () => {};
    lease.held = (lease.held ?? 0) + 1;
    const token = lease.token;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const current = this.leases.get(id);
      if (current?.token !== token || !current.held) return;
      current.held -= 1;
      if (!this.live(current)) this.changed();
    };
  }
  release(owner: string, hostId: string, token: string): void {
    const id = key(owner, hostId);
    if (this.leases.get(id)?.token === token) { this.leases.delete(id); this.changed(); }
  }
  /** Refuse a host adapter whose lease is not current. */
  checkLease(owner: string, hostId: string, token: string): void {
    const lease = this.leases.get(key(owner, hostId));
    if (!this.live(lease) || lease.token !== token) throw fail("The host lease expired.");
  }
  /** Whether an invitation still belongs to a live registration and its receiver (or is a handoff). */
  private current(signal: HostSignal): boolean {
    if (signal.handoff) return true;
    const registration = this.registration(signal.documentId, signal.agentId);
    return !!registration && recipient(registration) === recipient(signal) && registration.hostId === signal.hostId;
  }
  verify(owner: string, hostId: string, token: string, signalId: string): void {
    this.checkLease(owner, hostId, token);
    const signal = this.signal(signalId);
    if (!signal || signal.owner !== owner || signal.hostId !== hostId || signal.state !== "dispatching" || !this.current(signal)) throw fail("Signal is no longer dispatchable.");
  }
  snapshot(owner: string, hostId: string) {
    const subscriptions = this.subscriptions().filter(s => s.owner === owner && s.hostId === hostId);
    const live = new Set(subscriptions.map(s => key(s.documentId, s.agentId)));
    return { revision: this.revision, subscriptions, signals: this.unsettled().filter(s => s.owner === owner && s.hostId === hostId && (s.handoff || live.has(key(s.documentId, s.agentId))))
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt)) };
  }
  /** `carries: false` on a claim: the route sends no review, so the Go shows the agent nothing. */
  update(owner: string, hostId: string, token: string, signalId: string, action: "claim" | "requeue" | "sent" | "accepted" | "completed" | "failed", input: { position?: unknown; reason?: string; carries?: boolean } = {}): HostSignal {
    this.checkLease(owner, hostId, token);
    const signal = this.signal(signalId);
    if (!signal || signal.owner !== owner || signal.hostId !== hostId) throw fail("Signal does not belong to this host connection.", 403);
    if (!this.current(signal)) throw fail("Signal is no longer current.");
    const at = new Date(this.now()).toISOString();
    if (action === "claim") {
      if (signal.state !== "pending") throw fail("Signal was already claimed; inspect acceptance instead of sending again.");
      signal.state = "dispatching"; signal.position = input.position; delete signal.wait;
      if (input.carries === false) { delete signal.seen; signal.uncarried = true; } else delete signal.uncarried;
    } else if (action === "requeue") {
      // Only for a send proven not to have reached the agent: it may be sent again.
      if (signal.state !== "dispatching") throw fail("Only an unsent claim can be requeued.");
      signal.state = "pending"; delete signal.position; delete signal.wait; signal.reason = input.reason?.slice(0, 400);
      signal.resent = (signal.resent ?? 0) + 1;
    } else if (action === "sent") {
      // The host took it; only the agent's first call on the document will prove it arrived.
      if (signal.state === "accepted" || signal.state === "sent") return signal;
      if (signal.state !== "dispatching") throw fail("Signal is not being sent.");
      signal.state = "sent"; signal.sentAt = at; delete signal.reason;
    } else if (action === "accepted") {
      if (!["dispatching", "sent", "accepted"].includes(signal.state)) throw fail("Signal is not awaiting acceptance.");
      signal.state = "accepted"; signal.sentAt ??= at; signal.acceptedAt ??= at; delete signal.reason;
    } else if (action === "completed") {
      if (signal.state !== "accepted" && signal.state !== "completed") throw fail("Completion requires confirmed acceptance.");
      signal.state = "completed"; delete signal.reason;
    } else {
      if (settled(signal.state)) return signal;
      signal.state = "failed"; signal.reason = input.reason?.slice(0, 400) ?? "The host could not deliver this Go.";
    }
    this.saveSignal(signal); this.changed(); this.progressed(signal); return signal;
  }
  /**
   * The agent made a call on the document: any Go of its registration there that was sent but not
   * yet proven to arrive has arrived. The cheapest check, available on every host.
   */
  arrived(documentId: string, agentId: string): void {
    const proven = this.invitationsOf(documentId, agentId).filter(s => s.state === "dispatching" || s.state === "sent");
    if (!proven.length) return;
    const at = new Date(this.now()).toISOString();
    for (const signal of proven) { signal.state = "accepted"; signal.sentAt ??= at; signal.acceptedAt = at; delete signal.reason; this.saveSignal(signal); }
    this.changed();
    for (const signal of proven) this.progressed(signal);
  }
  private activityKey(owner: string, hostId: string, recipientId: string): string { return JSON.stringify([owner, hostId, recipientId]); }
  /**
   * A host reports whether a recipient is running a turn. Idle at `at` (default now) ends each Go
   * it had accepted before then, and fails each it took but never saw the agent act on.
   * `error` is the host's report that the turn itself failed.
   */
  activity(owner: string, hostId: string, token: string, recipientId: string, running: boolean, input: { at?: number; error?: string } = {}): void {
    this.checkLease(owner, hostId, token);
    const id = this.activityKey(owner, hostId, recipientId), was = this.activities.get(id)?.running;
    this.activities.set(id, { running });
    let changed = was !== running;
    const ended: HostSignal[] = [];
    if (!running) {
      const at = input.at ?? this.now();
      for (const signal of this.unsettled()) {
        if (signal.handoff || signal.owner !== owner || signal.hostId !== hostId || recipient(signal) !== recipientId || !this.current(signal)) continue;
        if (signal.state === "accepted" && Date.parse(signal.acceptedAt!) <= at) {
          if (input.error) { signal.state = "failed"; signal.reason = input.error.slice(0, 400); } else { signal.state = "completed"; delete signal.reason; }
        } else if (signal.state === "sent" && Date.parse(signal.sentAt!) < at) {
          signal.state = "failed"; signal.reason = GO_REASONS.idleWithoutCall;
        } else continue;
        this.saveSignal(signal); changed = true; ended.push(signal);
      }
    }
    if (changed) this.changed();
    for (const signal of ended) this.progressed(signal);
  }
  /** Fail each Go a host took but cannot look up, once the agent has not acted on it within the limit. */
  expire(): void {
    let changed = false;
    for (const signal of this.unsettled()) {
      if (signal.state !== "sent" || Date.parse(signal.sentAt!) + UNCONFIRMED_GO_LIMIT_MS > this.now()) continue;
      signal.state = "failed"; signal.reason = GO_REASONS.limit; this.saveSignal(signal); changed = true;
    }
    if (changed) this.changed();
  }
  private schedule(): void {
    clearTimeout(this.limitTimer);
    const sent = this.db.query(`SELECT MIN(json_extract(payload, '$.sentAt')) AS at FROM host_turn_signals WHERE json_extract(payload, '$.state') = 'sent'`).get() as { at: string | null };
    const due = sent.at ? Date.parse(sent.at) + UNCONFIRMED_GO_LIMIT_MS : Infinity;
    if (!Number.isFinite(due)) return;
    this.limitTimer = setTimeout(() => this.expire(), Math.max(0, due - this.now()) + 10);
    this.limitTimer.unref?.();
  }
  /** Explain a pending press without changing its state. */
  note(owner: string, hostId: string, token: string, signalId: string, reason: string, wait?: HostSignal["wait"]): void {
    this.checkLease(owner, hostId, token);
    const signal = this.signal(signalId);
    if (!signal || signal.owner !== owner || signal.hostId !== hostId || signal.state !== "pending" || (signal.reason === reason && JSON.stringify(signal.wait) === JSON.stringify(wait))) return;
    signal.reason = reason.slice(0, 400);
    if (wait) signal.wait = wait; else delete signal.wait;
    this.saveSignal(signal); this.changed();
  }
  availability(owner: string, hostId: string, token: string, agentId: string, reason?: string, documentId?: string): void {
    this.checkLease(owner, hostId, token);
    for (const s of this.subscriptions().filter(s => s.owner === owner && s.hostId === hostId && recipient(s) === agentId && (!documentId || s.documentId === documentId))) {
      if (s.availability === reason) continue;
      s.availability = reason;
      this.db.query("UPDATE registrations SET availability=? WHERE document_id=? AND participant_id=?").run(reason ?? null, s.documentId, s.agentId);
      this.changed();
    }
  }
  revoke(owner: string): void { for (const id of this.leases.keys()) if (JSON.parse(id)[0] === owner) this.leases.delete(id); this.changed(); }
}

/** Snapshots recover every durable state transition; event IDs are resume hints, not acknowledgements. */
export function turnEventStream(signal: AbortSignal, subscribe: (fn: () => void) => () => void, snapshot: () => unknown): Response {
  let close = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const encoder = new TextEncoder();
      const send = () => {
        if (closed) return;
        const value = snapshot() as { revision?: number };
        controller.enqueue(encoder.encode(`id: ${value.revision ?? 0}\nevent: turns\ndata: ${JSON.stringify(value)}\n\n`));
      };
      const off = subscribe(send);
      const timer = setInterval(() => { if (!closed) controller.enqueue(encoder.encode(": heartbeat\n\n")); }, 15_000);
      close = () => { if (closed) return; closed = true; clearInterval(timer); off(); signal.removeEventListener("abort", close); try { controller.close(); } catch {} };
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close(); else send();
    },
    cancel() { close(); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
