export const parentLinkKey = "contractParentLinkId";
export const parentLinkMarker = "contractParentLink";
export const trashKey = (id: string) => `contract:trash:${id}`;
export const fileKey = (id: string) => `contract:file:${id}`;
export const discussionKey = (id: string) => `contract:discussion:${id}`;
// Placeholder for an opaque block while its page is re-parsed; matches only generated tokens.
export const preserveTokenPattern = "contract-preserve-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
export const preserveToken = () => `contract-preserve-${crypto.randomUUID()}`;
