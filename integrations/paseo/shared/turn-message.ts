/** `request`: the human's note on the whole document for this turn, the review's first field. */
export type TurnMessage = { path: string; documentId?: string; signalId?: string; request?: string; annotations: string };

/** The request a Go's review carries, if any. */
function reviewRequest(review: string | undefined): string | undefined {
  if (review === undefined) return;
  try { const value = JSON.parse(review) as { request?: unknown }; return typeof value?.request === "string" ? value.request : undefined; } catch { return; }
}

/**
 * Only the terminal invitation marker, and the review a Go carries just before it, are
 * presentation; the user wrote the review's comments and sees them in Tether. Preceding feedback
 * remains intact.
 */
export function parseTurnMessage(text: string): TurnMessage | undefined {
  const marker = /(?:^|\n\n)(?:<tether-review>([^]*?)<\/tether-review>\n\n)?<tether-turn path="([^"]+)"(?: document-id="([a-zA-Z0-9-]+)")?(?: signal-id="([a-zA-Z0-9-]+)")?(?: agent="[^"]*")? \/>$/.exec(text);
  if (!marker) return;
  const request = reviewRequest(marker[1]);
  const path = marker[2]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return { path, ...(marker[3] ? { documentId: marker[3] } : {}), ...(marker[4] ? { signalId: marker[4] } : {}), ...(request ? { request } : {}), annotations: text.slice(0, marker.index) };
}
