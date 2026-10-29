/** The native Go-docs surface exposes only these Folio operations. */
export const goDocumentActions = ['copy-path', 'reveal', 'default', 'locate', 'archive', 'restore', 'remove-entry'] as const;
export type GoDocumentAction = typeof goDocumentActions[number];
