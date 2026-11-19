import type { ReaderEvent } from "../shared/reader-events";
import { UNREACHABLE_CODE } from "../shared/errors";
import { answered, responseFailure, type ApiFailure } from "./api-error";

export type { ReaderEvent };

/**
 * Holds the reader view's socket open until `signal` aborts, handing each event to `receive` one at a time.
 * Resolves only when aborted. Rejects when the socket closes or `receive` fails; a socket the service refused
 * rejects with the service's reason, so a forgotten view is not mistaken for a lost connection.
 */
export function readerEvents(url: string, signal: AbortSignal, handlers: { opened(): void; receive(event: ReaderEvent): Promise<void> | void }): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    const socket = new WebSocket(new URL(url, location.href).href.replace(/^http/, "ws"));
    let opened = false, failure: unknown, work: Promise<void> = Promise.resolve();
    const abort = () => socket.close(1000);
    signal.addEventListener("abort", abort, { once: true });
    socket.onopen = () => { opened = true; handlers.opened(); };
    socket.onmessage = message => {
      let event: ReaderEvent;
      try { event = JSON.parse(String(message.data)); } catch { return; }
      work = work.then(() => failure === undefined ? handlers.receive(event) : undefined).catch(error => { failure ??= error; socket.close(1000); });
    };
    socket.onclose = () => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) return resolve();
      void work.then(async () => reject(failure ?? (opened ? lost() : await refusal(url))));
    };
  });
}

function lost(): ApiFailure {
  return Object.assign(new Error("Tether can't be reached."), { code: UNREACHABLE_CODE });
}

/** The browser gives no reason for a refused socket; the same route, asked plainly, does. */
async function refusal(url: string): Promise<ApiFailure> {
  try {
    const response = await answered(url, { cache: "no-store" });
    // 426 means the view is fine and only the socket failed.
    return response.status === 426 || response.ok ? lost() : await responseFailure(response);
  } catch (error) { return error as ApiFailure; }
}
