/**
 * What an error means, in one table: to the person (category, message, actions)
 * and to a client deciding whether to retry (outcome, retrySafe).
 * The reader, the Folio, the CLI and the agent tools all read it.
 */

export type ErrorCategory = "connection" | "access" | "file" | "conflict" | "unexpected";
export type ErrorAction = "retry" | "show-in-folder" | "reload";
export type Outcome = "applied" | "not_applied" | "partially_applied" | "outcome_unknown";
/** Whether the change applied, and whether repeating the identical request is harmless. */
export type ErrorFacts = { outcome: Outcome; retrySafe: boolean };
export type Failure = { status?: number; code?: string; message?: string };

/** A request that never reached the service, or whose answer never arrived. */
export const UNREACHABLE_CODE = "transport_unavailable";

export const CONNECTION_MESSAGE = "Reconnecting to Tether… If you quit Tether, start it again.";
export const ACCESS_MESSAGE = "This view no longer has access. Reopen it from Tether.";
export const UNEXPECTED_MESSAGE = "Tether couldn't display this document.";
export const FOLIO_UNAVAILABLE_MESSAGE = "Tether couldn't load the Folio.";

const connectionCodes = new Set([UNREACHABLE_CODE, "daemon_unavailable", "daemon_unreachable", "service_stopping", "service_stopped", "connector_disconnected"]);
const conflictCodes = new Set(["stale_revision", "conflict"]);
const fileMessages: Record<string, string> = {
  file_missing: "This file isn't at its saved location. It may have been moved, renamed or deleted.",
  file_access_denied: "Tether doesn't have permission to read this file.",
  not_a_file: "The saved location no longer holds a file.",
  path_changed: "This file's path now leads somewhere else, or the file changed while Tether was reading it.",
  file_too_large: "This file is larger than Tether's 16 MiB limit.",
  location_changing: "Tether is moving this file. Try again in a moment.",
};
const outcomes = new Set<string>(["applied", "not_applied", "partially_applied", "outcome_unknown"]);

/** A gateway's answer without Tether's error code means Tether behind it can't be reached. */
const gatewayStatuses = new Set([502, 503, 504]);

export function errorCategory(failure: Failure): ErrorCategory {
  const code = failure.code ?? "";
  if (connectionCodes.has(code) || !code && gatewayStatuses.has(failure.status ?? 0)) return "connection";
  if (code in fileMessages) return "file";
  if (conflictCodes.has(code)) return "conflict";
  if (failure.status === 401 || failure.status === 403) return "access";
  return "unexpected";
}

/** What a page shows: what happened, and the actions that help. `subject` names what failed to load. */
export function describeError(failure: Failure, subject: "document" | "folio" = "document"): { category: ErrorCategory; message: string; detail?: string; actions: ErrorAction[] } {
  const category = errorCategory(failure);
  if (category === "connection") return { category, message: CONNECTION_MESSAGE, actions: ["retry"] };
  if (category === "access") return { category, message: ACCESS_MESSAGE, actions: [] };
  if (category === "file") return { category, message: fileMessages[failure.code!]!, actions: ["retry", "show-in-folder"] };
  if (category === "conflict") return { category, message: failure.message ?? "", actions: [] };
  const message = subject === "folio" ? FOLIO_UNAVAILABLE_MESSAGE : UNEXPECTED_MESSAGE;
  return { category, message, ...(failure.message ? { detail: failure.message } : {}), actions: ["reload"] };
}

/**
 * Fill in the outcome and retry safety the thrower did not declare.
 * A read changes nothing, and neither does a refusal (status 400 to 499) unless
 * its thrower says otherwise. Otherwise the outcome is unknown, and a retry is
 * safe only when the request is replayable: it carries an operation ID whose
 * receipt prevents a second application.
 */
export function errorFacts(status: number, details: unknown, request: { read?: boolean; replayable?: boolean } = {}): ErrorFacts {
  if (request.read) return { outcome: "not_applied", retrySafe: true };
  const declared = details && typeof details === "object" ? details as { outcome?: unknown; retrySafe?: unknown } : {};
  const outcome = typeof declared.outcome === "string" && outcomes.has(declared.outcome) ? declared.outcome as Outcome
    : status >= 400 && status < 500 ? "not_applied" : "outcome_unknown";
  const retrySafe = typeof declared.retrySafe === "boolean" ? declared.retrySafe
    : outcome === "not_applied" || outcome === "outcome_unknown" && request.replayable === true;
  return { outcome, retrySafe };
}

/** Details with the facts every error carries. */
export function withErrorFacts(status: number, details: unknown, request: { read?: boolean; replayable?: boolean } = {}): Record<string, unknown> {
  const base = details && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : details === undefined ? {} : { detail: details };
  return { ...base, ...errorFacts(status, details, request) };
}
