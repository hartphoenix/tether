import type { Node } from '@milkdown/kit/prose/model';

// Documents are immutable: a revision belongs to the loaded or successfully
// saved snapshot, never to a newer edit that happens to be in the same reader.
const revisions = new WeakMap<Node, string>();

export function registerDocumentRevision(doc: Node, revision: string): void {
  revisions.set(doc, revision);
}

export function documentRevision(doc: Node): string | undefined {
  return revisions.get(doc);
}
