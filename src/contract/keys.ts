export const parentLinkKey = "contractParentLinkId";
export const parentLinkMarker = "contractParentLink";
export const trashKey = (id: string) => `contract:trash:${id}`;
export const fileKey = (id: string) => `contract:file:${id}`;
export const discussionKey = (id: string) => `contract:discussion:${id}`;
export const sourceIdMapKey = "contract:notionIdMap";
export const sourceIdEntryPrefix = "contract:notionId:";
export const sourceIdEntryKey = (id: string) => `${sourceIdEntryPrefix}${id}`;
export const sourceIdProp = "contractSourceId";
export const pendingRelationsKey = "contractPendingRelations";
// Column layout bookkeeping (see contract/columns.ts): each column note names its group and index, an
// empty paragraph anchors the group in the page text, and a continuation note holds the text after it.
export const columnGroupKey = "contractColumnGroup";
export const columnIndexKey = "contractColumnIndex";
export const columnAnchorKey = "contractColumnAnchor";
export const continuationKey = "contractColumnContinuation";
// A column note the Markdown just created; the layout pass places it and clears the flag.
export const layoutPendingKey = "contractLayoutPending";
/** Marks an attachment the contract created; save fills its type and size from the blob. */
export const pendingFile = "contractFilePending";
// Placeholder for an opaque block while its page is re-parsed; matches only generated tokens.
export const preserveTokenPattern = "contract-preserve-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
export const preserveToken = () => `contract-preserve-${crypto.randomUUID()}`;
