import type { Database } from "bun:sqlite";
import {
  PLACEHOLDER_NAME, ACTIVE_AGENT_MS, AGENT_COLOR_COUNT, AGENT_ICON_NAMES, HUMAN_ID, MAX_AGENT_ID_LENGTH, MAX_AGENT_NAME_LENGTH,
  isHumanId, nameKey, type Identity,
} from "../shared/agent-identity";

type Row = { id: string; name: string; name_source: "agent" | "human"; icon: string; color_slot: number; kind: "agent"; created_at: number; last_seen_at: number | null };

/** `nameKept`: the agent asked for another name than the human gave it. */
export type AgentClaim = { identity: Identity; created: boolean; nameKept: boolean };

function fail(code: string, message: string, status: number): never {
  throw Object.assign(new Error(message), { code, status, details: { outcome: "not_applied" } });
}

const unnamed = (row: Row) => row.name_source === "agent" && PLACEHOLDER_NAME.test(row.name);
const toIdentity = (row: Row): Identity => ({ id: row.id, name: row.name, icon: row.icon, colorSlot: row.color_slot, kind: "agent", ...(unnamed(row) ? { unnamed: true as const } : {}) });
const humanIdentity: Identity = { id: HUMAN_ID, name: HUMAN_ID, icon: null, colorSlot: null, kind: "human" };

export function validAgentId(id: unknown): string {
  if (typeof id !== "string" || !id.trim() || id !== id.trim() || id.length > MAX_AGENT_ID_LENGTH || /\p{Cc}/u.test(id)) fail("invalid_agent_id", `An agent ID is 1–${MAX_AGENT_ID_LENGTH} characters without surrounding spaces or control characters.`, 400);
  return id;
}

function validName(name: unknown): string {
  const value = typeof name === "string" ? name.trim().normalize("NFC") : "";
  if (!value || value.length > MAX_AGENT_NAME_LENGTH || /\p{Cc}/u.test(value)) fail("invalid_agent_name", `An agent name is 1–${MAX_AGENT_NAME_LENGTH} characters without control characters.`, 400);
  if (isHumanId(value)) fail("agent_name_reserved", `"${HUMAN_ID}" is reserved for the human reader.`, 409);
  return value;
}

/**
 * Agent identities in the private store. IDs never change. An agent names itself
 * once; the human may rename it. Until it does, its name is a placeholder.
 * Each identity keeps the icon and color it was given, so old
 * messages look as they did.
 */
export class Identities {
  private readonly listeners = new Set<() => void>();
  constructor(private readonly db: Database) {}

  /** Called after the revision changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Changes whenever a name, icon or color the reader shows could change. */
  revision(): number {
    return Number((this.db.query("SELECT value FROM settings WHERE key='identity_revision'").get() as { value: string }).value);
  }

  private bump(): void {
    this.db.query("UPDATE settings SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='identity_revision'").run();
    // Delivered after the current task, so a transaction that bumps it has finished first.
    if (this.listeners.size) queueMicrotask(() => { for (const listener of [...this.listeners]) { try { listener(); } catch { /* not the bump's failure */ } } });
  }

  private row(id: string): Row | null {
    return this.db.query("SELECT * FROM identities WHERE id=?").get(id) as Row | null;
  }

  private rows(): Row[] { return this.db.query("SELECT * FROM identities").all() as Row[]; }

  /** Host sessions may change; attribution and mention IDs never do. */
  signingId(sessionId: string): string {
    const binding = this.db.query("SELECT participant_id AS role_id FROM endpoints WHERE receiver_id=?").get(sessionId) as { role_id: string } | null;
    if (binding) return binding.role_id;
    if (this.db.query("SELECT 1 FROM retired_role_sessions WHERE session_id=?").get(sessionId)) {
      fail("agent_role_reassigned", "This session's role was taken over. Stop using its identity; the new session owns it.", 409);
    }
    return sessionId;
  }

  receiver(roleId: string): string {
    return (this.db.query("SELECT receiver_id AS session_id FROM endpoints WHERE participant_id=? AND receiver_id IS NOT NULL").get(roleId) as { session_id: string } | null)?.session_id ?? roleId;
  }

  takeOver(roleId: string, sessionId: string, expectedReceiver: string, now = Date.now()): Identity {
    validAgentId(roleId); validAgentId(sessionId);
    if (!this.row(roleId)) fail("agent_role_missing", "The role no longer exists.", 409);
    const current = this.receiver(roleId);
    if (current !== expectedReceiver && current !== sessionId) fail("agent_role_changed", "The role has changed receivers. Copy a fresh role takeover prompt.", 409);
    const other = this.db.query("SELECT participant_id AS role_id FROM endpoints WHERE receiver_id=?").get(sessionId) as { role_id: string } | null;
    if (other && other.role_id !== roleId) fail("agent_role_conflict", "This session already holds a different role.", 409);
    this.db.query("INSERT OR IGNORE INTO retired_role_sessions VALUES(?)").run(current);
    this.db.query("INSERT INTO endpoints(participant_id,receiver_id) VALUES(?,?) ON CONFLICT(participant_id) DO UPDATE SET receiver_id=excluded.receiver_id").run(roleId, sessionId);
    this.db.query("UPDATE identities SET last_seen_at=? WHERE id=?").run(now, roleId);
    return toIdentity(this.row(roleId)!);
  }

  private conflict(name: string, id: string, now: number): Row | undefined {
    const key = nameKey(name);
    return this.rows().find(row => row.id !== id && row.last_seen_at !== null && row.last_seen_at >= now - ACTIVE_AGENT_MS && nameKey(row.name) === key);
  }

  /** Least recently used icon no active agent holds, else the least recently used of all; then a color unlike that icon's last holder. */
  availableIcons(now = Date.now()): string[] {
    const held = new Set(this.rows().filter(row => row.last_seen_at !== null && row.last_seen_at >= now - ACTIVE_AGENT_MS).map(row => row.icon));
    return AGENT_ICON_NAMES.filter(icon => !held.has(icon));
  }

  private assignment(now: number, requestedIcon?: string): { icon: string; colorSlot: number } {
    const rows = this.rows();
    const used = (row: Row) => row.last_seen_at ?? row.created_at;
    const held = new Set(rows.filter(row => row.last_seen_at !== null && row.last_seen_at >= now - ACTIVE_AGENT_MS).map(row => row.icon));
    const lastUse = new Map<string, Row>();
    for (const row of rows) if (!lastUse.has(row.icon) || used(row) > used(lastUse.get(row.icon)!)) lastUse.set(row.icon, row);
    const free = AGENT_ICON_NAMES.filter(icon => !held.has(icon));
    const pool = free.length ? free : [...AGENT_ICON_NAMES];
    const age = (icon: string) => { const holder = lastUse.get(icon); return holder ? used(holder) : -Infinity; };
    if (requestedIcon !== undefined && !AGENT_ICON_NAMES.includes(requestedIcon as typeof AGENT_ICON_NAMES[number])) fail("invalid_agent_icon", "Choose an icon returned by turn status.", 400);
    if (requestedIcon !== undefined && held.has(requestedIcon)) fail("agent_icon_taken", "That icon is held by an active agent. Run turn status and choose an available icon.", 409);
    const icon = requestedIcon ?? pool.reduce((best, next) => age(next) < age(best) ? next : best);
    const excluded = lastUse.get(icon)?.color_slot;
    const colorUse = new Map<number, number>();
    for (const row of rows) colorUse.set(row.color_slot, Math.max(colorUse.get(row.color_slot) ?? -Infinity, used(row)));
    const slots = Array.from({ length: AGENT_COLOR_COUNT }, (_, index) => index + 1).filter(slot => slot !== excluded);
    const colorSlot = slots.reduce((best, next) => (colorUse.get(next) ?? -Infinity) < (colorUse.get(best) ?? -Infinity) ? next : best);
    return { icon, colorSlot };
  }

  private insert(id: string, name: string, now: number, lastSeen: number | null, requestedIcon?: string): Row {
    const { icon, colorSlot } = this.assignment(now, requestedIcon);
    this.db.query("INSERT INTO identities(id,name,name_source,icon,color_slot,kind,created_at,last_seen_at) VALUES(?,?,'agent',?,?,'agent',?,?)")
      .run(id, name, icon, colorSlot, now, lastSeen);
    this.bump();
    return this.row(id)!;
  }

  /** A placeholder no identity holds. */
  private placeholder(): string {
    const taken = new Set(this.rows().map(row => nameKey(row.name)));
    let name: string;
    do name = `agent-${Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("")}`; while (taken.has(name));
    return name;
  }

  /** A fresh daemon-issued ID for an agent whose host offers none. */
  issue(): string {
    let id: string;
    do id = `tether:${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`; while (this.row(id));
    return id;
  }

  /**
   * An agent's command: register or touch `id`. The first name it gives is its
   * name and later ones are ignored. A name another active agent holds is
   * refused. Without a name, or with one shaped like a placeholder, a new
   * agent gets a placeholder and an unnamed one keeps it.
   */
  claim(id: string, requestedName?: string, now = Date.now(), requestedIcon?: string): AgentClaim {
    validAgentId(id);
    if (isHumanId(id)) fail("agent_id_reserved", `"${HUMAN_ID}" is reserved for the human reader.`, 409);
    const requested = requestedName === undefined ? "" : validName(requestedName);
    const name = PLACEHOLDER_NAME.test(requested) ? "" : requested;
    return this.db.transaction((): AgentClaim => {
      const existing = this.row(id);
      if (existing && requestedIcon !== undefined && existing.icon !== requestedIcon) fail("agent_icon_fixed", "An existing identity keeps its icon. Omit --icon.", 409);
      const naming = !!name && (!existing || unnamed(existing));
      if (naming) {
        const holder = this.conflict(name, id, now);
        if (holder) fail("agent_name_taken", `Another agent is named "${holder.name}". Choose a different name and pass it as --actor.`, 409);
      }
      if (!existing) return { identity: toIdentity(this.insert(id, name || this.placeholder(), now, now, requestedIcon)), created: true, nameKept: false };
      if (naming) { this.db.query("UPDATE identities SET name=? WHERE id=?").run(name, id); this.bump(); }
      this.db.query("UPDATE identities SET last_seen_at=? WHERE id=?").run(now, id);
      const nameKept = existing.name_source === "human" && !!name && nameKey(existing.name) !== nameKey(name);
      return { identity: toIdentity(this.row(id)!), created: false, nameKept };
    }).immediate();
  }

  find(id: string): Identity | undefined {
    const row = this.row(id);
    return row ? toIdentity(row) : undefined;
  }

  /** Mark a known agent seen without naming it. Unknown IDs are ignored. */
  touch(id: string, now = Date.now()): void {
    this.db.query("UPDATE identities SET last_seen_at=? WHERE id=?").run(now, id);
  }

  /** An archived agent holds nothing: its name and icon are free at once, as if 24 hours had passed. */
  release(id: string): void {
    this.db.query("UPDATE identities SET last_seen_at=NULL WHERE id=?").run(id);
  }

  /** Remove an identity created for a command that then failed, so its name is free again. */
  discard(id: string): void {
    if (this.db.query("DELETE FROM identities WHERE id=?").run(id).changes) this.bump();
  }

  /** The human renames an agent. The name then outranks the agent's own. */
  rename(id: string, requestedName: string, now = Date.now()): Identity {
    validAgentId(id);
    if (isHumanId(id)) fail("agent_id_reserved", "The human reader's name can't be changed here.", 409);
    const name = validName(requestedName);
    return this.db.transaction((): Identity => {
      if (!this.row(id)) this.insert(id, id, now, null);
      const holder = this.conflict(name, id, now);
      if (holder) fail("agent_name_taken", `Another active agent is already named "${holder.name}". Choose a name that's easy to tell apart.`, 409);
      this.db.query("UPDATE identities SET name=?,name_source='human' WHERE id=?").run(name, id);
      this.bump();
      return toIdentity(this.row(id)!);
    }).immediate();
  }

  /**
   * Identities for every requested ID. Unknown IDs and legacy plain strings are
   * registered on first sight with their ID as name, without counting as seen.
   */
  resolve(ids: readonly string[], now = Date.now()): Identity[] {
    return this.db.transaction(() => ids.map(id => {
      if (isHumanId(id)) return humanIdentity;
      if (!id.trim()) fail("invalid_agent_id", "An identity ID can't be empty.", 400);
      return toIdentity(this.row(id) ?? this.insert(id, id.trim(), now, null));
    })).immediate();
  }
}
