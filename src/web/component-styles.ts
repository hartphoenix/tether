import stylesheet from './components.css' with { type: 'text' };

/** Embed the shared sheet in host-owned pages, with one lifetime per document. */
const mounts = new WeakMap<Document, { style: HTMLStyleElement; users: number }>();
export function mountComponentStyles(doc: Document): () => void {
  let mount = mounts.get(doc);
  if (!mount) {
    const style = doc.createElement('style'); style.dataset.tetherComponents = ''; style.textContent = stylesheet;
    doc.head.append(style); mount = { style, users: 0 }; mounts.set(doc, mount);
  }
  mount.users++;
  return () => { if (--mount.users === 0) { mount.style.remove(); mounts.delete(doc); } };
}

/** A host fallback reports errors using Tether's own transient-message skin. */
export function showComponentNotice(doc: Document, message: string): void {
  const release = mountComponentStyles(doc);
  const notice = doc.createElement('div'); notice.className = 'tether-toast tether-notice'; notice.setAttribute('role', 'status'); notice.textContent = message;
  doc.body.append(notice);
  setTimeout(() => { notice.remove(); release(); }, 6000);
}
