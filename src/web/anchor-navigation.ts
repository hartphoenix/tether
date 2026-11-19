import GithubSlugger from 'github-slugger';

/** A fragment names an element by its exact ID, or a heading by its text, which the reader turns into a GitHub slug ID. */
export function scrollToDocumentAnchor(root: HTMLElement, hash: string, smooth = true): boolean {
  if (!hash.startsWith('#') || hash.length < 2) return false;
  let id: string;
  try { id = decodeURIComponent(hash.slice(1)); } catch { return false; }
  const elements = [...root.querySelectorAll<HTMLElement>('[id]')];
  const slug = new GithubSlugger().slug(id);
  const target = elements.find(element => element.id === id) ?? elements.find(element => element.id === slug);
  if (!target) return false;
  target.scrollIntoView({ block: 'start', behavior: smooth && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' });
  return true;
}
