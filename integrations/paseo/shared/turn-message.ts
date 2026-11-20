export type TurnMessage = { path: string; documentId?: string; signalId?: string; annotations: string };

/**
 * Only the terminal invitation marker, and the review a Go carries just before it, are
 * presentation; the user wrote the review's comments and sees them in Tether. Preceding feedback
 * remains intact.
 */
export function parseTurnMessage(text: string): TurnMessage | undefined {
  const marker = /(?:^|\n\n)(?:<tether-review>[^]*?<\/tether-review>\n\n)?<tether-turn path="([^"]+)"(?: document-id="([a-zA-Z0-9-]+)")?(?: signal-id="([a-zA-Z0-9-]+)")?(?: agent="[^"]*")? \/>$/.exec(text);
  if (!marker) return;
  const path = marker[1]!.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  return { path, ...(marker[2] ? { documentId: marker[2] } : {}), ...(marker[3] ? { signalId: marker[3] } : {}), annotations: text.slice(0, marker.index) };
}
