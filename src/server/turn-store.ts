import type { Database } from "bun:sqlite";

export type SavedTurn = {
  path: string;
  agentId: string;
  label?: string;
  state: "ready" | "queued" | "working" | "unavailable";
  reason?: string;
  signalId?: string;
  acceptedAt?: string;
};

/**
 * Registrations for agents that wait with `turn wait`: those with no host
 * endpoint. A registration points at its latest press's receipt, so a restart
 * shows a press it dropped. Pending work is never replayed on startup.
 */
export class TurnStore {
  constructor(private readonly db: Database) {}
  private local(): string {
    return (this.db.query("SELECT value FROM settings WHERE key='local_machine_id'").get() as { value: string }).value;
  }
  restore(): SavedTurn[] {
    return (this.db.query(`SELECT d.path, r.participant_id AS agentId, r.label, s.payload FROM registrations r
      JOIN documents d ON d.id=r.document_id
      LEFT JOIN endpoints e ON e.participant_id=r.participant_id
      LEFT JOIN turn_signals s ON s.id=r.invitation_id
      WHERE d.machine_id=? AND e.host_id IS NULL`).all(this.local()) as { path: string; agentId: string; label: string | null; payload: string | null }[])
      .map(row => {
        const turn: SavedTurn = { path: row.path, agentId: row.agentId, ...(row.label ? { label: row.label } : {}), state: "ready" };
        const last = row.payload ? JSON.parse(row.payload) as Partial<SavedTurn> : undefined;
        if (last?.signalId && (last.state === "queued" || last.state === "working")) {
          Object.assign(turn, { state: "unavailable", signalId: last.signalId, ...(last.acceptedAt ? { acceptedAt: last.acceptedAt } : {}),
            reason: last.acceptedAt
              ? "Tether restarted after host acceptance; turn completion is unknown. No replay attempted."
              : "Tether restarted before delivery was confirmed; held press dropped, delivery may be uncertain. No replay attempted." });
        } else if (last?.signalId && last.state === "unavailable") Object.assign(turn, { state: "unavailable", signalId: last.signalId, ...(last.reason ? { reason: last.reason } : {}) });
        return turn;
      });
  }
  save(turn: SavedTurn): void {
    // An endpoint left with a host but no registrations no longer routes anything; this registration waits.
    this.db.query(`UPDATE endpoints SET host_id=NULL, owner=NULL WHERE participant_id=? AND host_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM registrations WHERE participant_id=?)`).run(turn.agentId, turn.agentId);
    this.db.query(`INSERT INTO registrations(document_id,participant_id,label,invitation_id)
      SELECT id,$agent,$label,CASE WHEN EXISTS ($hosted) THEN NULL ELSE $signal END FROM documents WHERE machine_id=$machine AND path=$path
      ON CONFLICT(document_id,participant_id) DO UPDATE SET label=excluded.label, invitation_id=excluded.invitation_id
        WHERE NOT EXISTS ($hosted)`.replaceAll("$hosted", "SELECT 1 FROM endpoints WHERE participant_id=$agent AND host_id IS NOT NULL"))
      .run({ agent: turn.agentId, label: turn.label ?? null, signal: turn.signalId ?? null, machine: this.local(), path: turn.path });
  }
  /**
   * Never changes or removes a host-delivered registration, which belongs to HostTurns. A new one for a
   * participant with a host endpoint is written and reads as host-delivered, as the conversion does.
   */
  remove(path: string, agentId: string): void {
    this.db.query(`DELETE FROM registrations WHERE participant_id=?
      AND document_id=(SELECT id FROM documents WHERE machine_id=? AND path=?)
      AND NOT EXISTS (SELECT 1 FROM endpoints WHERE participant_id=? AND host_id IS NOT NULL)`)
      .run(agentId, this.local(), path, agentId);
  }
  receipt(signalId: string): Record<string, unknown> | undefined {
    const row = this.db.query("SELECT payload FROM turn_signals WHERE id=?").get(signalId) as { payload: string } | null;
    return row ? JSON.parse(row.payload) : undefined;
  }
  record(signal: { signalId: string } & Record<string, unknown>): void {
    this.db.query("INSERT INTO turn_signals VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload")
      .run(signal.signalId, JSON.stringify(signal));
  }
}
