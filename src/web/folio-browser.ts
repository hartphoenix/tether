/** Kept in its own boot asset so the native host can check the exact message source. */
export function openFolioBrowser(url: string): boolean {
  console.info("tether:open-browser:" + url);
  return true;
}
