import type { HostTarget } from "../src/hosts/host-adapter";
import type { TetherDaemon } from "../src/server/server";

/**
 * Open a reader view as a host would. On macOS the launch URL is the view itself; without the
 * account check (Linux) it is a ticket whose redirect sets the view's cookie.
 */
export async function openReader(daemon: TetherDaemon, documentId: string, target?: HostTarget) {
  const launch = await daemon.launchView(documentId, target);
  if (!launch.ticket) {
    const location = new URL(launch.url).pathname;
    return { location, base: `${daemon.origin}${location}`, cookie: "", id: location.split("/")[2]! };
  }
  const response = await fetch(launch.url, { redirect: "manual" });
  const location = response.headers.get("location")!;
  return { location, base: `${daemon.origin}${location}`, cookie: response.headers.get("set-cookie")!.split(";", 1)[0]!, id: location.split("/")[2]! };
}
