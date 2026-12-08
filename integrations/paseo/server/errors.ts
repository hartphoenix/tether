import { PASEO_PLUGIN_RELOAD } from "../shared/plugin-version";

export class TetherError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "TetherError";
  }
}

/** Failures that may pass by themselves: Tether didn't answer in time or couldn't be reached. A refusal is never retried. */
const TRANSIENT = new Set(["tether_timeout", "transport_unavailable", "daemon_unreachable", "daemon_start_timeout"]);
export function transientTether(error: unknown): boolean {
  return error instanceof TetherError && TRANSIENT.has(error.code);
}

export const timedOut = "Tether timed out. The command may already have completed; check its result before retrying.";

const messages: Record<string, string> = {
  daemon_stopped: "Tether is stopped. Choose Start Tether in Tether's Folio to start it.",
  profile_missing: "This Tether profile's folder is missing. Choose Start Tether in Tether's Folio to create it.",
  chat_state: "Annotation state changed. Refresh annotations before retrying.",
  usage: "This Tether command is unsupported. Update Tether and reload the plugin.",
  host_not_connected: "Paseo is not connected to Tether. Reopen Folio and try again.",
  daemon_unreachable: "Tether could not be reached. Check the connection in plugin settings.",
  daemon_start_timeout: "Tether did not become ready in time. Check daemon status before retrying.",
  file_not_found: "The document could not be found. Check its location.",
  path_not_found: "The document could not be found. Check its location.",
  permission_denied: "Tether cannot access this document. Check file permissions.",
  tether_failed: "Tether could not complete the command. Check daemon status and plugin settings.",
  // The CLI's own request to the service timed out or was cut off.
  transport_unavailable: timedOut,
};

/**
 * A coded failure from Tether, as the plugin says it: the CLI's envelope and the connection's JSON answers carry the same
 * codes. A known code gets its message here; the reload refusal keeps Tether's own words; anything else is `tether_failed`.
 */
export function tetherError(code: unknown, message?: unknown): TetherError {
  const known = typeof code === "string" && Object.hasOwn(messages, code) ? code : "tether_failed";
  return new TetherError(known, known === "usage" && message === PASEO_PLUGIN_RELOAD ? PASEO_PLUGIN_RELOAD : messages[known]!);
}
