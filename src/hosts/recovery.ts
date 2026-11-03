/** Compatibility inventory bound; panel and requested-ID bounds are separate. */
export const RECOVERY_INVENTORY_LIMIT = 10_000;
/** Session routes contain identifiers, never authority. Recovery reuses cookies. */
export type RecoveryView = { id: string; kind: "document" | "folio"; url: string };
export const RECOVERY_BATCH_SIZE = 100;
export type RecoveryKey = Pick<RecoveryView, "id" | "kind">;
export type RecoveryLookup = (keys: RecoveryKey[]) => Promise<RecoveryView[]>;
export type RecoverySurface = { windowId: string; workspaceId: string; surfaceId: string; url: string };
export type RecoveryResult = { surfaceId: string; viewId?: string; status: "navigated" | "eligible" | "skipped"; reason: string };
export type RecoveryReport = { inspected: number; results: RecoveryResult[] };

export function recoveryRoute(raw: string): { id: string; kind: RecoveryView["kind"] } | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) return null;
    const match = /^\/(s|r)\/([A-Za-z0-9_-]{1,128})\/$/.exec(url.pathname);
    if (!match || [...url.searchParams.keys()].some(key => key !== "instance") ||
        (url.hash && url.hash !== "#tether-chromeless")) return null;
    return { id: match[2]!, kind: match[1] === "s" ? "document" : "folio" };
  } catch { return null; }
}

/** Shells recover themselves. Native navigation failures require host evidence;
 * JavaScript evaluation cannot positively identify a native connection-error page. */
export function recoveryPage(source: string): string {
  if (location.href !== source) return "location_changed";
  if (document.querySelector(".ProseMirror, #editor, .folio-scroll")) return "mounted";
  if (document.readyState !== "complete") return "loading";
  return "unknown_page";
}
export function recoveryScript(source: string, _destination: string, _inspect: boolean): string {
  return `(${recoveryPage.toString()})(${JSON.stringify(source)})`;
}
