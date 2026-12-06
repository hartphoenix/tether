import { QUIT_MESSAGE, QUIT_TERMINAL_FIX, RESTART_ACTION, START_ACTION, UNRESPONSIVE_MESSAGE } from "../shared/errors";

/** Why Tether can't be reached (requirement change 36), or "running". */
export type ServiceCause = "running" | "quit" | "unresponsive" | "unknown";
export type ServiceAction = "start" | "restart";
/** `command` is shown after the fix, with a Copy button: the full path, since `tether` may not be on PATH. */
export type CauseNotice = { message: string; fix?: string; command?: string; action?: { label: string; run: () => void } };
declare global { interface Window { __tetherService?: { cause?: ServiceCause } } }

/** The service said, as it stopped, that the user quit it. Shared by every view on the page. */
let quitAnnounced = false;
/** The command that starts Tether, as the service said while it ran. */
let command: string | undefined;
export function noteCommand(value: string): void { command = value; }
/** The full command to paste into Terminal, when the service has said where Tether is. */
export function serviceCommand(args: string): string | undefined { return command && `${command} ${args}`; }
/** A button that copies a command to paste into Terminal. */
export function copyAction(text: string): { label: string; run: () => void } {
  return { label: "Copy", run: () => { void navigator.clipboard.writeText(text).catch(() => {}); } };
}
/** Paseo's pane names a per-mount channel; through it the page asks why, and asks for Start or Restart. */
const channel = () => window.__tetherHostState?.service;

/**
 * An outage, as one page view sees it. Without a host, only a quit is known, from the service as it stopped, and
 * its fix is in Terminal. In Paseo the plugin asks `tether daemon status`: once when the outage begins, which
 * shows a quit at once, and again when retrying stops, which shows a quit or a service that doesn't answer, each
 * with its button. Otherwise the ring stays, with no instruction, until the view is shown again.
 */
export function createOutage(show: (view: { notice?: CauseNotice; ring?: string }) => void, resume: () => void) {
  let asked = false, stopped = false, acting = false;
  const describe = (cause: ServiceCause): CauseNotice | undefined => {
    const host = typeof channel() === "string";
    if (cause === "quit") return host ? { message: QUIT_MESSAGE, action: { label: START_ACTION, run: () => act("start") } }
      : { message: QUIT_MESSAGE, ...(serviceCommand("daemon start") ? { fix: QUIT_TERMINAL_FIX, command: serviceCommand("daemon start") } : {}) };
    if (cause === "unresponsive" && host) return { message: UNRESPONSIVE_MESSAGE, action: { label: RESTART_ACTION, run: () => act("restart") } };
    return undefined;
  };
  const answer = (cause: ServiceCause) => {
    // Tether is back, as after Start or Restart: connect now, not at the next retry.
    if (cause === "running") { if (stopped || acting) { stopped = acting = false; show({ ring: "Connecting to Tether…" }); resume(); } return; }
    acting = false;
    const notice = describe(cause);
    if (cause === "quit" && notice) { show({ notice }); return; }
    if (stopped) show(notice ? { notice } : { ring: "Waiting for Tether…" });
  };
  const ask = () => { const name = channel(); if (name) console.info(name + "status"); else answer(quitAnnounced ? "quit" : "unknown"); };
  const act = (action: ServiceAction) => {
    const name = channel();
    if (!name) return;
    acting = true;
    show({ ring: action === "start" ? "Starting Tether…" : "Restarting Tether…" });
    console.info(name + action);
  };
  const listener = () => { const cause = window.__tetherService?.cause; if (cause) answer(cause); };
  window.addEventListener("tether-service", listener);
  return {
    /** A failure that will be retried; the first of an outage asks why. */
    retrying() { if (!asked) { asked = true; ask(); } },
    /** Retrying stopped. */
    stopped() { stopped = true; ask(); },
    connected() { asked = stopped = acting = false; quitAnnounced = false; },
    dispose() { window.removeEventListener("tether-service", listener); },
  };
}

/** The service's word, as the user quits it, that it is going. */
export function noteQuit(): void { quitAnnounced = true; }
