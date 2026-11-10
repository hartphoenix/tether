import { folioEntryResult } from "../shared/operations";

/** Project application results, leaving browser snapshots and explicit diagnostics intact. */
export function commandResult(command: string, payload: unknown): unknown {
  if (!["folio.add", "folio.archive", "folio.restore", "folio.pin", "folio.settings", "folio.import"].includes(command) || !payload || typeof payload !== "object") return payload;
  const result = folioEntryResult(payload as Record<string, unknown>);
  if (command === "folio.import" && result.registration) result.registration = folioEntryResult(result.registration as Record<string, unknown>);
  return result;
}
