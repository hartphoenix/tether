import { viewIsVisible } from "./view-activity";

export type ReaderSeenMarker = { bodyRevision: string; threadSequence: number };

/** Reports displayed state only. Failed reports retry; hidden or unfocused reads never advance attention. */
export function createSeenReporter(read: () => ReaderSeenMarker | null, send: (marker: ReaderSeenMarker & { focused: true; visible: true }) => Promise<unknown>) {
  let last = "", sending = false;
  return async () => {
    if (sending || !document.hasFocus() || !viewIsVisible()) return;
    const marker = read();
    if (!marker) return;
    const key = JSON.stringify(marker);
    if (key === last) return;
    sending = true;
    try { await send({ ...marker, focused: true, visible: true }); last = key; }
    catch { /* The next visible reader heartbeat retries. */ }
    finally { sending = false; }
  };
}
