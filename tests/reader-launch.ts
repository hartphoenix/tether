import type { HostTarget } from "../src/hosts/host-adapter";
import type { TetherDaemon } from "../src/server/server";

/**
 * Open a reader view as a host would. On macOS the launch URL is the view itself; without the
 * account check (Linux) it is a ticket whose redirect sets the view's cookie.
 */
export async function openReader(daemon: TetherDaemon, documentId: string, target?: HostTarget) {
  return enterView((await daemon.launchView(documentId, target)).url);
}

/** The view a launch URL leads to, as a browser reaches it: directly on macOS, through the ticket's redirect without the account check. */
export async function enterView(url: string) {
  const launch = new URL(url);
  if (!launch.searchParams.has("ticket")) return { location: launch.pathname, base: `${launch.origin}${launch.pathname}`, cookie: "", id: launch.pathname.split("/")[2]! };
  const response = await fetch(url, { redirect: "manual" });
  const location = response.headers.get("location")!;
  return { location, base: `${launch.origin}${location}`, cookie: response.headers.get("set-cookie")!.split(";", 1)[0]!, id: location.split("/")[2]! };
}

/** A reader view's event socket, as the reader opens it. `next` waits for the next event matching `match`. */
export async function readerSocket(daemon: TetherDaemon, view: { base: string; cookie: string }) {
  const events: any[] = [];
  const waiters: { match: (event: any) => boolean; resolve: (event: any) => void }[] = [];
  const socket = new WebSocket(`${view.base.replace(/^http/, "ws")}api/events`, { headers: { origin: daemon.origin, ...(view.cookie ? { cookie: view.cookie } : {}) } } as never);
  socket.onmessage = message => {
    const event = JSON.parse(String(message.data));
    const waiter = waiters.findIndex(item => item.match(event));
    if (waiter >= 0) waiters.splice(waiter, 1)[0]!.resolve(event); else events.push(event);
  };
  const closed = new Promise<CloseEvent>(resolve => socket.addEventListener("close", resolve));
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The reader socket was refused.")); });
  return {
    events, closed,
    next(match: (event: any) => boolean = () => true, timeoutMs = 5000): Promise<any> {
      const index = events.findIndex(match);
      if (index >= 0) return Promise.resolve(events.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No matching reader event arrived.")), timeoutMs);
        waiters.push({ match, resolve: event => { clearTimeout(timer); resolve(event); } });
      });
    },
    close() { socket.close(); },
  };
}
