import { columnGroupKey, continuationKey, trashKey, parentLinkMarker } from "../contract/keys.js";
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import type { GraphQLClient } from "../graphqlClient.js";
import {
  connectWorkspaceSocket,
  joinWorkspace,
  loadDoc,
  pushDocUpdate,
  pushPageDocUpdate,
  type WorkspaceSocket,
} from "../ws.js";
import { wsUrlFromGraphQLEndpoint } from "../ws.js";
import { captureDocUpdate } from "../util/docUpdate.js";
import { ensureDocumentCreator, fetchCurrentUserId } from "../util/docCreator.js";
import { makeWorkspacePageEntry, pageIsTrashed } from "./metadata.js";
import { invalid, missing, type Warning } from "../contract/errors.js";
import { parseContractRef, formatContractRef, type ContractRef } from "../contract/ids.js";
import { yValue } from "../contract/schema.js";
import { blobLookup, completePendingFiles, type BlobLookup } from "../contract/attachments.js";
import type { IncomingLinks } from "../contract/backlinks.js";
export type LoadedDoc = {
  doc: Y.Doc;
  blocks: Y.Map<any>;
  capture: ReturnType<typeof captureDocUpdate>;
  fresh: boolean;
};
export function textValue(value: string) {
  const t = new Y.Text();
  t.insert(0, value);
  return t;
}
// Detached Y.Maps cannot read sys:id until attach integrates them into the document.
const blockIds = new WeakMap<Y.Map<any>, string>();
export function newBlock(flavour: string, props: Record<string, any> = {}, id: string = randomUUID()): Y.Map<any> {
  const b = new Y.Map<any>();
  blockIds.set(b, id);
  b.set("sys:id", id);
  b.set("sys:flavour", flavour);
  b.set(
    "sys:version",
    flavour === "affine:page" ? 2 : flavour === "affine:surface" ? 5 : flavour === "affine:database" ? 3 : 1,
  );
  b.set("sys:children", new Y.Array<string>());
  b.set("sys:parent", null);
  for (const [k, v] of Object.entries(props))
    if (v !== undefined) b.set(`prop:${k}`, v instanceof Y.AbstractType ? v : yValue(v));
  return b;
}
export function children(block: Y.Map<any>): string[] {
  const a = block.get("sys:children");
  return a instanceof Y.Array ? a.toArray() : Array.isArray(a) ? a : [];
}

export function parentChain(session: ContractSession, docId: string): Y.Map<any>[] {
  const pages = new Map(session.pages().map((page) => [page.get("id"), page]));
  const chain: Y.Map<any>[] = [];
  const seen = new Set<string>();
  let current = pages.get(docId);
  while (current && !seen.has(current.get("id"))) {
    seen.add(current.get("id"));
    chain.push(current);
    const parent = current.get("contractParent");
    const parentId = parent?.page_id ?? (parent?.data_source_id ? session.ref(parent.data_source_id).docId : undefined);
    current = pages.get(parentId);
  }
  return chain;
}
/** A note that holds page text: shown in page mode and not one of the column layout's column notes. */
export function isTextNote(block: Y.Map<any> | null | undefined): block is Y.Map<any> {
  return (
    block?.get("sys:flavour") === "affine:note" &&
    !block.get("prop:" + columnGroupKey) &&
    block.get("prop:displayMode") !== "edgeless"
  );
}

/** A column or continuation note the contract's column layout made (see contract/columns.ts). */
export function isLayoutNote(block: Y.Map<any> | null | undefined): block is Y.Map<any> {
  return (
    block?.get("sys:flavour") === "affine:note" &&
    Boolean(block.get("prop:" + columnGroupKey) || block.get("prop:" + continuationKey))
  );
}

/** The page's text notes in page child order, never Y.Map iteration order. */
export function textNotes(blocks: Y.Map<any>): Y.Map<any>[] {
  return children(pageFor(blocks))
    .map((id) => blocks.get(id))
    .filter(isTextNote);
}

export function findNote(blocks: Y.Map<any>): Y.Map<any> | undefined {
  return textNotes(blocks)[0];
}

export function pageNote(id?: ReturnType<typeof randomUUID>) {
  return newBlock(
    "affine:note",
    {
      displayMode: "doc",
      xywh: "[0,0,800,600]",
      index: "a0",
      hidden: false,
      background: "var(--affine-background-primary-color)",
    },
    id,
  );
}

export function ensureNote(blocks: Y.Map<any>, prepared?: Y.Map<any>) {
  const existing = findNote(blocks);
  if (existing) return existing;
  const note = prepared ?? pageNote();
  attach(blocks, pageFor(blocks), note);
  return note;
}

/** The note that ends the page text: column layout splits the page into several text notes. */
export function pageEndNote(blocks: Y.Map<any>) {
  const first = ensureNote(blocks);
  return textNotes(blocks).at(-1) ?? first;
}

export function pageFor(blocks: Y.Map<any>) {
  for (const b of blocks.values()) if (b.get("sys:flavour") === "affine:page") return b as Y.Map<any>;
  return missing("Page root not found.");
}
export function attach(blocks: Y.Map<any>, parent: Y.Map<any>, block: Y.Map<any>, index?: number) {
  const id = blockIds.get(block) ?? block.get("sys:id");
  blocks.set(id, block);
  const a = parent.get("sys:children") as Y.Array<string>;
  a.insert(index ?? a.length, [id]);
  return id as string;
}

export function copyBlocksInto(source: Y.Map<Y.Map<any>>, target: Y.Map<Y.Map<any>>) {
  target.clear();
  for (const [id, block] of source) {
    const copy = block.clone();
    target.set(id, copy);
    copy.delete("prop:" + parentLinkMarker);
  }
}
export class ContractSession {
  writeAttempts = 0;
  readonly loaded = new Map<string, LoadedDoc>();
  resolveFile: (reference: string) => string = (reference) => reference.replace(/^file:\/\//, "");
  resolveFileInfo?: (reference: string) => { key: string; name?: string; mime?: string };
  blobs?: BlobLookup;
  /** Per page, the blocks other pages link to, read once per call when a write needs them. */
  linkedFrom?: Map<string, IncomingLinks>;
  /** Warnings from saves, such as a file whose blob could not be read; ContractTools adds them to the result. */
  readonly warnings: Warning[] = [];
  private constructor(
    readonly gql: GraphQLClient,
    readonly workspaceId: string,
    readonly socket: WorkspaceSocket,
    readonly metadata: LoadedDoc,
  ) {}
  static async open(gql: GraphQLClient, workspaceId: string) {
    const { endpoint, cookie, bearer } = await gql.getConnectionAuth();
    const socket = await connectWorkspaceSocket(wsUrlFromGraphQLEndpoint(endpoint), cookie, bearer);
    try {
      await joinWorkspace(socket, workspaceId);
      const snap = await loadDoc(socket, workspaceId, workspaceId);
      if (!snap.missing) missing("Workspace not found.");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Buffer.from(snap.missing, "base64"));
      return new ContractSession(gql, workspaceId, socket, {
        doc,
        blocks: doc.getMap("blocks"),
        capture: captureDocUpdate(doc),
        fresh: false,
      });
    } catch (error) {
      socket.disconnect();
      throw error;
    }
  }
  get meta() {
    return this.metadata.doc.getMap<any>("meta");
  }
  pages(): Y.Map<any>[] {
    const a = this.meta.get("pages");
    return a instanceof Y.Array ? a.toArray().filter((x) => x instanceof Y.Map) : [];
  }
  entry(docId: string, includeTrash = false) {
    const p = this.pages().find((p) => p.get("id") === docId);
    if (!p) missing(`Page "${docId}" not found.`);
    const databaseId = p.get("contractParent")?.data_source_id;
    if (!includeTrash && (pageIsTrashed(p) || (databaseId && this.meta.has(trashKey(databaseId)))))
      missing(`Page "${docId}" is in trash.`);
    return p;
  }
  ref(input: string) {
    return parseContractRef(input, this.workspaceId);
  }
  format(ref: ContractRef) {
    return formatContractRef(ref, this.workspaceId, this.gql.baseUrl);
  }
  pageRef(input: string) {
    const r = this.ref(input);
    if (r.kind !== "page") invalid("Expected a page ID.");
    return r;
  }
  async load(docId: string, includeTrash = false): Promise<LoadedDoc> {
    this.entry(docId, includeTrash);
    const prior = this.loaded.get(docId);
    if (prior) return prior;
    const snap = await loadDoc(this.socket, this.workspaceId, docId);
    if (!snap.missing) missing(`Page "${docId}" not found.`);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(snap.missing, "base64"));
    const loaded = { doc, blocks: doc.getMap<any>("blocks"), capture: captureDocUpdate(doc), fresh: false };
    this.loaded.set(docId, loaded);
    return loaded;
  }
  async database(input: string, includeTrash = false) {
    const ref = this.ref(input);
    if (ref.kind === "page") invalid("A database ID must be docId:blockId.");
    const holding = this.meta.get(trashKey(this.format({ ...ref, kind: "block" }).id));
    if (holding && !includeTrash) missing("Database is in trash.");
    const loaded = await this.load(holding?.docId ?? ref.docId, includeTrash);
    const block = loaded.blocks.get(ref.blockId);
    if (!block || block.get("sys:flavour") !== "affine:database") missing("Database not found.");
    return { ref, loaded, block };
  }
  async create(title: string) {
    const id = randomUUID(),
      doc = new Y.Doc(),
      blocks = doc.getMap<any>("blocks");
    const page = newBlock("affine:page", { title: textValue(title) });
    blocks.set(blockIds.get(page)!, page);
    attach(blocks, page, newBlock("affine:surface", { elements: { type: "$blocksuite:internal:native$", value: {} } }));
    attach(
      blocks,
      page,
      newBlock("affine:note", {
        displayMode: "both",
        xywh: "[0,0,800,600]",
        index: "a0",
        hidden: false,
        background: "var(--affine-background-primary-color)",
      }),
    );
    const loaded = { doc, blocks, capture: captureDocUpdate(doc), fresh: true };
    this.loaded.set(id, loaded);
    let pages = this.meta.get("pages");
    if (!(pages instanceof Y.Array)) {
      pages = new Y.Array();
      this.meta.set("pages", pages);
    }
    pages.push([makeWorkspacePageEntry(id, title)]);
    return { id, loaded };
  }
  async save(docId: string) {
    const loaded = this.loaded.get(docId);
    if (!loaded) return;
    this.warnings.push(...(await completePendingFiles(loaded.blocks, (this.blobs ??= blobLookup(this.gql, this.workspaceId)))));
    const update = loaded.fresh ? Y.encodeStateAsUpdate(loaded.doc) : loaded.capture.finish();
    this.writeAttempts++;
    await (loaded.fresh ? pushDocUpdate : pushPageDocUpdate)(
      this.socket,
      this.workspaceId,
      docId,
      Buffer.from(update).toString("base64"),
    );
    loaded.capture.dispose();
    loaded.capture = captureDocUpdate(loaded.doc);
    if (loaded.fresh) {
      await ensureDocumentCreator(this.socket, this.workspaceId, docId, await fetchCurrentUserId(this.gql));
      loaded.fresh = false;
    }
    this.entry(docId, true).set("updatedDate", Date.now());
    await this.saveMeta();
  }
  async saveMeta() {
    this.writeAttempts++;
    const delta = this.metadata.capture.finish();
    await pushDocUpdate(this.socket, this.workspaceId, this.workspaceId, Buffer.from(delta).toString("base64"));
    this.metadata.capture = captureDocUpdate(this.metadata.doc);
  }
  close() {
    for (const loaded of this.loaded.values()) loaded.doc.destroy();
    this.metadata.doc.destroy();
    this.socket.disconnect();
  }
}

/** What page Markdown rendering and reconciliation use from a session; page titles and incoming links are optional. */
export type MarkdownSession = Pick<ContractSession, "ref" | "format" | "resolveFile"> &
  Partial<Pick<ContractSession, "pages" | "linkedFrom">>;
