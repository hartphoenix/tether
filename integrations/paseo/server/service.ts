import { TetherError, type TetherRunner } from "./tether-cli";
import type { ServiceCause } from "../shared/contracts";

/**
 * Why Tether can't be reached, from `tether daemon status` (requirement change 36): quit by the user, running but
 * not answering, or running. Anything else, a stopped service that wasn't quit included, can't be told apart from a
 * passing outage, so the view keeps waiting.
 */
export async function serviceCause(run: TetherRunner): Promise<ServiceCause> {
  try {
    const status = await run(["daemon", "status"]) as { running?: boolean; quit?: boolean; controlIssue?: unknown };
    if (!status.running) return status.quit ? "quit" : "unknown";
    return status.controlIssue ? "unresponsive" : "running";
  } catch (cause) {
    return cause instanceof TetherError && cause.code === "daemon_unreachable" ? "unresponsive" : "unknown";
  }
}

/** Start or restart Tether, as the person asked, then say how it is. A failed action reads as its outcome. */
export async function serviceAction(run: TetherRunner, action: "start" | "restart"): Promise<ServiceCause> {
  try { await run(["daemon", action]); } catch { /* The status below says what came of it. */ }
  return serviceCause(run);
}
