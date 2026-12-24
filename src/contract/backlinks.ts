import * as Y from "yjs";
import { loadDoc, type WorkspaceSocket } from "../ws.js";

/** Blocks of a page that other pages link to; incomplete when some page could not be read. */
export type IncomingLinks = { ids: Set<string>; complete: boolean };

/** Adds the block IDs of `docId` that LinkedPage references in these blocks name. */
export function linkedBlockIds(blocks: Y.Map<Y.Map<any>>, docId: string, into = new Set<string>()) {
  for (const block of blocks.values())
    for (const value of block.values())
      if (value instanceof Y.Text)
        for (const { attributes } of value.toDelta() as { attributes?: Record<string, any> }[])
          if (attributes?.reference?.pageId === docId)
            for (const id of attributes.reference.params?.blockIds ?? []) into.add(id);
  return into;
}

/** Thrown before any change when a plan placed blocks by guess, so the write must learn which of them other pages link to. */
export class IncomingLinksNeeded extends Error {
  constructor(readonly guessed: Set<string>) {
    super("The write needs the links other pages hold to this page's blocks.");
  }
}

// Past this many pages one write reads too much, so the uncertain placements fail safe instead.
const maxPages = 1000;

// A page whose stored update never names `mentioned` holds no link to it, since Yjs stores each string whole.
async function readDoc(socket: WorkspaceSocket, workspaceId: string, docId: string, mentioned?: string) {
  const snap = await loadDoc(socket, workspaceId, docId);
  if (!snap.missing) return undefined;
  const update = Buffer.from(snap.missing, "base64");
  if (mentioned && !update.includes(mentioned)) return undefined;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  return doc;
}

/**
 * The blocks of `docId` that LinkedPage references on every other page of the workspace name, or null when
 * a page could not be read. Without `pageIds` the workspace's page list is read; open pages are read as they are now.
 */
export async function readIncomingLinks(
  socket: WorkspaceSocket,
  workspaceId: string,
  docId: string,
  { pageIds, open = new Map() }: { pageIds?: string[]; open?: ReadonlyMap<string, { blocks: Y.Map<any> }> } = {},
): Promise<Set<string> | null> {
  const ids = new Set<string>();
  try {
    if (!pageIds) {
      const workspace = await readDoc(socket, workspaceId, workspaceId);
      if (!workspace) return null;
      const pages = workspace.getMap<any>("meta").get("pages");
      pageIds = (pages instanceof Y.Array ? pages.toArray() : []).flatMap((page) =>
        page instanceof Y.Map && typeof page.get("id") === "string" ? [page.get("id") as string] : [],
      );
      workspace.destroy();
    }
    const others = pageIds.filter((id) => id !== docId);
    if (others.length > maxPages) return null;
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, others.length) }, async () => {
        while (next < others.length) {
          const id = others[next++],
            current = open.get(id);
          if (current) {
            linkedBlockIds(current.blocks, docId, ids);
            continue;
          }
          let doc: Y.Doc | undefined;
          try {
            doc = await readDoc(socket, workspaceId, id, docId);
            if (doc) linkedBlockIds(doc.getMap("blocks"), docId, ids);
          } catch (error) {
            next = others.length; // One unreadable page decides the result, so the other readers stop.
            throw error;
          } finally {
            doc?.destroy();
          }
        }
      }),
    );
  } catch {
    return null;
  }
  return ids;
}

/**
 * Runs a synchronous reconcile write. When its plan placed blocks by guess, it reruns once knowing which blocks
 * other pages link to, read once per session. Unreadable links fail safe: every guessed block counts as linked.
 */
export async function withIncomingLinks<T>(
  session: { linkedFrom?: Map<string, IncomingLinks> },
  docId: string,
  read: () => Promise<Set<string> | null>,
  write: () => T,
): Promise<T> {
  session.linkedFrom ??= new Map();
  try {
    return write();
  } catch (error) {
    if (!(error instanceof IncomingLinksNeeded)) throw error;
    const ids = await read();
    session.linkedFrom.set(docId, ids ? { ids, complete: true } : { ids: error.guessed, complete: false });
    return write();
  }
}
