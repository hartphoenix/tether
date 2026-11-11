/** Local view roots; IDs are state handles, never filesystem paths. */
export const viewPathPattern = /^\/(s|r)\/([A-Za-z0-9_-]+)\/$/;

export function isViewPath(path: string, kind?: "document" | "recents"): boolean {
  const match = viewPathPattern.exec(path);
  return !!match && (!kind || match[1] === (kind === "document" ? "s" : "r"));
}
