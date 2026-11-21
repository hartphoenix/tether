import { diagnosticValue } from "../shared/diagnostics";

/** A Folio result without terminal-host sync internals; a failed sync becomes a warning. */
function folioEntryResult(payload: Record<string, unknown>): Record<string, unknown> {
  const { entries, hostSynchronized, hostSyncStatus, hostSequence, hostIssue, ...result } = payload;
  if (Array.isArray(result.added)) result.added = (result.added as Array<{ path: string }>).map(({ path }) => ({ path }));
  if (hostSyncStatus === "failed") result.warnings = [{
    code: "host_sync_failed",
    message: "The document operation completed, but recent-document shortcuts could not be updated.",
    details: diagnosticValue(hostIssue),
  }];
  return result;
}

/** Project Folio results, leaving browser snapshots and explicit diagnostics intact. */
export function commandResult(command: string, payload: unknown): unknown {
  if (!["folio.archive", "folio.pin", "folio.settings", "folio.import"].includes(command) || !payload || typeof payload !== "object") return payload;
  const result = folioEntryResult(payload as Record<string, unknown>);
  if (command === "folio.import" && result.registration) result.registration = folioEntryResult(result.registration as Record<string, unknown>);
  return result;
}
