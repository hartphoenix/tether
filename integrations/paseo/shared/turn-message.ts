/** `requests`: the human's notes on the whole document that the Go carried (the review's `request`), the earliest first. */
export type TurnMessage = { path: string; documentId?: string; signalId?: string; requests?: string[]; annotations: string };

/** The notes a Go's review carries as `request`: one, or a list. */
function reviewRequests(review: string | undefined): string[] | undefined {
  if (review === undefined) return;
  try {
    const request = (JSON.parse(review) as { request?: unknown })?.request;
    const list = typeof request === "string" ? [request] : Array.isArray(request) ? request.filter((item): item is string => typeof item === "string") : [];
    return list.length ? list : undefined;
  } catch { return; }
}

/**
 * Only the terminal invitation marker, and the review a Go carries just before it, are
 * presentation; the user wrote the review's comments and sees them in Tether. Preceding feedback
 * remains intact.
 */
export function parseTurnMessage(text: string): TurnMessage | undefined {
  const marker = /(?:^|\n\n)(?:<tether-review>([^]*?)<\/tether-review>\n\n)?<tether-turn path="([^"]+)"(?: document-id="([a-zA-Z0-9-]+)")?(?: signal-id="([a-zA-Z0-9-]+)")?(?: agent="[^"]*")? \/>$/.exec(text);
  if (!marker) return;
  const requests = reviewRequests(marker[1]);
  const path = marker[2]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return { path, ...(marker[3] ? { documentId: marker[3] } : {}), ...(marker[4] ? { signalId: marker[4] } : {}), ...(requests ? { requests } : {}), annotations: text.slice(0, marker.index) };
}
