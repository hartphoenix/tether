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
