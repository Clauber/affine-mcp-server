import { pageIsTrashed } from "../affine/metadata.js";
import { trashKey } from "./keys.js";
import * as Y from "yjs";
import {
  attach,
  children,
  newBlock,
  ensureNote,
  pageFor,
  textValue,
  copyBlocksInto,
  type ContractSession,
} from "../affine/contractSession.js";
import { columnsOf } from "./schema.js";
import {
  propertyCodecs,
  columnType,
  decodeProperty,
  encodeProperty,
  plain,
  richText,
  type Column,
} from "./properties.js";
import { invalid, type Warning } from "./errors.js";
import { droppedState, nativeSnapshot } from "./nativeState.js";
import { recordSourceId, syncDualRelationTargets, setDualSyncPending } from "./relations.js";
import { isDeepStrictEqual as same } from "node:util";
export function readCell(cells: Y.Map<any>, rowId: string, column: Column) {
  const row = cells?.get(rowId),
    cell = row instanceof Y.Map ? row.get(column.id) : row?.[column.id];
  const get = (key: string) => (cell instanceof Y.Map ? cell.get(key) : cell?.[key]);
  const native = get("value"),
    cached = get("contractValue"),
    type = columnType(column);
  if (cached !== undefined && type) {
    const snapshot = get("contractNativeValue");
    const current = native instanceof Y.Text ? native.toDelta() : plain(native);
    if (snapshot !== undefined && same(plain(snapshot), current)) return plain(cached);
    // Legacy date copies retain the end date only while their native timestamp still matches.
    if (snapshot === undefined && type === "date" && Date.parse(plain(cached)?.start) === native) return plain(cached);
  }
  return native instanceof Y.Text ? native : (plain(native) ?? null);
}
export function setCell(cells: Y.Map<any>, rowId: string, column: Column, value: any) {
  let row = cells.get(rowId);
  if (!(row instanceof Y.Map)) {
    row = new Y.Map();
    cells.set(rowId, row);
  }
  const type = columnType(column);
  if (!type) invalid(`Property "${column.name}" is read-only.`);
  const cell = new Y.Map<any>();
  cell.set("columnId", column.id);
  row.set(column.id, cell);
  if (type === "files" && column.type === "rich-text") {
    const refs = (Array.isArray(value) ? value : []).map((entry: any) =>
      typeof entry === "string" ? entry : String(entry?.ref ?? ""),
    );
    const t = new Y.Text();
    t.insert(0, refs.join("\n"));
    cell.set("value", t);
    cell.set("contractValue", refs);
  } else {
    for (const [key, v] of Object.entries(propertyCodecs[type].store(value))) cell.set(key, v);
  }
  if (cell.has("contractValue")) {
    const native = cell.get("value");
    cell.set("contractNativeValue", native instanceof Y.Text ? native.toDelta() : plain(native));
  }
}
export function rowProperties(session: ContractSession, block: Y.Map<any>, rowId: string, docId?: string) {
  const entry = docId ? session.entry(docId) : null,
    columns = columnsOf(block),
    cells = block.get("prop:cells") as Y.Map<any>;
  const ctx = {
    title: entry?.get("title") ?? block.doc?.getMap<any>("blocks").get(rowId)?.get("prop:text")?.toString() ?? "",
    created_time: new Date(entry?.get("createDate") ?? 0).toISOString(),
    last_edited_time: new Date(entry?.get("updatedDate") ?? entry?.get("createDate") ?? 0).toISOString(),
  };
  return Object.fromEntries(columns.map((c) => [c.name, decodeProperty(readCell(cells, rowId, c), c, ctx)]));
}
export function validateRow(
  properties: Record<string, any>,
  columns: Column[],
  requireTitle = false,
  ctx: import("./properties.js").CodecContext = {},
) {
  const encoded: Record<string, any> = {};
  for (const [name, value] of Object.entries(properties)) {
    const c =
      columns.find((c) => c.name === name || c.id === name) ||
      (name === "title" ? columns.find((c) => columnType(c) === "title") : undefined);
    if (!c) invalid(`Unknown property "${name}".`);
    encoded[c.id] = encodeProperty(value, c, ctx);
  }
  const title = columns.find((c) => columnType(c) === "title");
  if (requireTitle && (!title || !encoded[title.id])) invalid("A non-empty title property is required.");
  return encoded;
}
export async function linkRow(
  session: ContractSession,
  input: string,
  docId: string,
  encoded: Record<string, any>,
  warnings: Warning[] = [],
  sourceId?: string,
) {
  const { ref, loaded, block } = await session.database(input),
    columns = columnsOf(block),
    title = columns.find((c) => columnType(c) === "title")!;
  const row = newBlock("affine:paragraph", { type: "text", text: textValue("") });
  const rowId = attach(loaded.blocks, block, row);
  (row.get("prop:text") as Y.Text).applyDelta([
    { insert: " ", attributes: { reference: { type: "LinkedPage", pageId: docId } } },
  ]);
  row.set("prop:contractDocId", docId);
  const cells = block.get("prop:cells") as Y.Map<any>;
  const uniqueNumber = Number(block.get("prop:contractUniqueCounter") ?? 0) + 1;
  block.set("prop:contractUniqueCounter", uniqueNumber);
  const sameDocDirty = new Set<string>([ref.docId]);
  const crossDocDualOps: Array<{ col: Column; resolvedIds: string[] }> = [];
  for (const c of columns) {
    if (columnType(c) === "unique_id") setCell(cells, rowId, c, uniqueNumber);
    else if (encoded[c.id] !== undefined) {
      setCell(cells, rowId, c, encoded[c.id]);
      if (columnType(c) === "relation" && c.data?.dualPropertyName) {
        const val = encoded[c.id];
        const resolvedIds = (Array.isArray(val) ? val : (val?.resolved ?? []))
          .map((x: any) => x?.id)
          .filter((x: any): x is string => typeof x === "string");
        if (resolvedIds.length) {
          let targetDocId: string | undefined;
          try {
            targetDocId = c.data.relationTarget ? session.ref(c.data.relationTarget).docId : undefined;
          } catch {
            targetDocId = undefined;
          }
          if (targetDocId === ref.docId) {
            const synced = await syncDualRelationTargets(session, c, docId, [], resolvedIds, sameDocDirty, warnings);
            if (!synced) setDualSyncPending(cells, rowId, c.id, { add_ids: resolvedIds, remove_ids: [] });
          } else {
            // Two-phase WAL for cross-doc dual links: persist forward row + pending marker first,
            // then write and save reverse docs, then clear the pending marker.
            setDualSyncPending(cells, rowId, c.id, { add_ids: resolvedIds, remove_ids: [] });
            crossDocDualOps.push({ col: c, resolvedIds });
          }
        }
      }
    }
  }
  // Stage metadata mutations immediately before saving ref.docId so ContractSession.save(ref.docId)
  // only flushes contractParent, contractRowId, and source_id to workspace metadata if the forward
  // database push itself succeeds.
  if (encoded[title.id]) session.entry(docId).set("title", richText(encoded[title.id]));
  const dbId = session.format({ kind: "block", docId: ref.docId, blockId: ref.blockId }).id;
  session.entry(docId).set("contractParent", { data_source_id: dbId });
  session.entry(docId).set("contractRowId", rowId);
  if (sourceId !== undefined) recordSourceId(session, sourceId, docId);
  await session.save(ref.docId);

  if (crossDocDualOps.length) {
    const reverseDirtyDocs = new Set<string>();
    const syncedCols: Column[] = [];
    for (const op of crossDocDualOps) {
      const synced = await syncDualRelationTargets(session, op.col, docId, [], op.resolvedIds, reverseDirtyDocs, warnings);
      if (synced) syncedCols.push(op.col);
    }
    for (const revDocId of reverseDirtyDocs) {
      if (revDocId !== ref.docId) await session.save(revDocId);
    }
    if (syncedCols.length) {
      for (const col of syncedCols) setDualSyncPending(cells, rowId, col.id, undefined);
      await session.save(ref.docId);
    }
  }
}

const visibleText = (text: string) => text.replace(/[\u200b-\u200d\ufeff]/g, "").trim();
const linkedPage = (pageId: string) => [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId } } }];
// After a rich-text column of a database built by the old tools becomes its title, each row becomes a
// contract row: its text is the LinkedPage reference to its doc, and that doc is titled from the old cell.
// Block, column, row and linked doc IDs stay the same; a row with no doc gets a new page.
export async function promoteTitleRows(
  session: ContractSession,
  db: { ref: { docId: string; blockId: string }; loaded: { blocks: Y.Map<any> }; block: Y.Map<any> },
  column: Column,
) {
  const cells = db.block.get("prop:cells") as Y.Map<any>,
    dbId = session.format({ kind: "block", docId: db.ref.docId, blockId: db.ref.blockId }).id,
    warnings: Warning[] = [];
  for (const rowId of children(db.block)) {
    const row = db.loaded.blocks.get(rowId);
    if (!row) continue;
    const cell = readCell(cells, rowId, column),
      text = row.get("prop:text"),
      deltas = text instanceof Y.Text ? text.toDelta() : [],
      typed = visibleText(deltas.filter((d: any) => !d.attributes?.reference).map((d: any) => d.insert).join("")),
      name =
        visibleText(cell instanceof Y.Text ? cell.toString() : richText(Array.isArray(cell) || typeof cell === "string" ? cell : "")) ||
        typed;
    let docId = rowDocId(row),
      title = name;
    const linkedEntry = docId ? session.pages().find((p) => p.get("id") === docId) : undefined;
    // Row pages are saved before the host, so a retry after a failed host save finds the page
    // the earlier run made for this row instead of making a second one.
    const adopted = linkedEntry
      ? undefined
      : session
          .pages()
          .find((p) => p.get("contractRowId") === rowId && p.get("contractParent")?.data_source_id === dbId && !pageIsTrashed(p));
    if (docId && !linkedEntry)
      warnings.push({ code: "row_page_missing", message: `Row ${rowId} linked to missing page ${docId}. It now links to a new page.` });
    if (adopted) docId = adopted.get("id");
    const entry = linkedEntry ?? adopted,
      current = visibleText(String(entry?.get("title") ?? ""));
    if (entry && current) {
      if (name && name !== current)
        warnings.push({
          code: "row_title_kept",
          message: `Row ${rowId} keeps its page ${docId} title "${current}"; its ${column.name} was "${name}".`,
        });
      title = current;
    } else {
      title ||= "Untitled";
      if (!entry) docId = (await session.create(title)).id;
      else {
        entry.set("title", title);
        pageFor((await session.load(docId!, true)).blocks).set("prop:title", textValue(title));
      }
    }
    // An adopted page is the one an interrupted earlier run titled, so a retry warns as that run did.
    if (!name && (adopted || !(entry && current)))
      warnings.push({ code: "row_title_defaulted", message: `Row ${rowId} had an empty ${column.name}; its page ${docId} is titled "${title}".` });
    if (typed && typed !== title)
      warnings.push({ code: "row_text_replaced", message: `Row ${rowId} text "${typed}" was replaced by the link to its page ${docId}.` });
    const linked = deltas.length === 1 && deltas[0].attributes?.reference?.type === "LinkedPage" && deltas[0].attributes.reference.pageId === docId;
    if (!linked) {
      // An existing link to the page keeps all its state, and formatting and comments that cover all of
      // the other text move onto it. The native-state guard reports whatever else the rewrite drops.
      const before = nativeSnapshot(row, { marks: true }),
        own = deltas.find((d: any) => d.attributes?.reference?.type === "LinkedPage" && d.attributes.reference.pageId === docId),
        text = deltas.filter((d: any) => d !== own && !d.attributes?.reference && String(d.insert).trim()),
        shared = Object.entries(text[0]?.attributes ?? {}).filter(([key, value]) =>
          text.every((d: any) => same(d.attributes?.[key], value)),
        );
      const [link] = linkedPage(docId!);
      row.set("prop:text", textValue(""));
      (row.get("prop:text") as Y.Text).applyDelta([
        { ...link, attributes: { ...Object.fromEntries(shared), ...own?.attributes, reference: own?.attributes.reference ?? link.attributes.reference } },
      ]);
      const lost = droppedState(before, nativeSnapshot(row, { marks: true }));
      if (lost.length)
        warnings.push({
          code: "native_state_dropped",
          message: `Row ${rowId} text lost ${lost.map((item) => item.replace(/^prop:text /, "")).join(", ")} when it became the link to its page ${docId}.`,
        });
    }
    if (row.get("prop:contractDocId") !== docId) row.set("prop:contractDocId", docId);
    const page = session.entry(docId!, true);
    page.set("contractParent", { data_source_id: dbId });
    page.set("contractRowId", rowId);
    await session.save(docId!);
  }
  return warnings;
}
export function rowDocId(block: Y.Map<any>): string | undefined {
  const id = block.get("prop:contractDocId");
  if (id) return id;
  const text = block.get("prop:text");
  return text instanceof Y.Text
    ? text.toDelta().find((d: any) => d.attributes?.reference?.type === "LinkedPage")?.attributes?.reference?.pageId
    : undefined;
}

export async function nativeRow(session: ContractSession, input: string) {
  const ref = session.ref(input);
  if (ref.kind !== "block") return null;
  const loaded = await session.load(ref.docId),
    row = loaded.blocks.get(ref.blockId);
  if (!row || row.get("sys:flavour") === "affine:database") return null;
  const database = [...loaded.blocks.values()].find(
    (b) => b.get("sys:flavour") === "affine:database" && children(b).includes(ref.blockId),
  );
  if (!database || rowDocId(row)) return null;
  const databaseId = session.format({ kind: "block", docId: ref.docId, blockId: database.get("sys:id") }).id;
  await session.database(databaseId);
  return { ref, loaded, row, database, databaseId };
}

export async function duplicateInlineRows(
  session: ContractSession,
  sourceDocId: string,
  targetDocId: string,
  copies = new Map<string, string>(),
) {
  copies.set(sourceDocId, targetDocId);
  const target = await session.load(targetDocId);
  for (const [blockId, database] of target.blocks) {
    if (database.get("sys:flavour") !== "affine:database") continue;
    for (const rowId of children(database)) {
      const row = target.blocks.get(rowId),
        originalId = row && rowDocId(row);
      if (!row || !originalId) continue;
      const sourceEntry = session.entry(originalId, true);
      if (pageIsTrashed(sourceEntry)) {
        const array = database.get("sys:children") as Y.Array<string>;
        array.delete(children(database).indexOf(rowId), 1);
        (database.get("prop:cells") as Y.Map<any>).delete(rowId);
        target.blocks.delete(rowId);
        continue;
      }
      let copiedId = copies.get(originalId);
      if (!copiedId) {
        const original = await session.load(originalId),
          entry = session.entry(originalId),
          copy = await session.create(entry.get("title") ?? "Untitled");
        copiedId = copy.id;
        copies.set(originalId, copiedId);
        copyBlocksInto(original.blocks, copy.loaded.blocks);
        for (const key of ["contractIcon", "contractCover", "contractProperties"])
          if (entry.has(key)) session.entry(copy.id).set(key, entry.get(key));
        await duplicateInlineRows(session, originalId, copiedId, copies);
        await session.save(copiedId);
      }
      row.set("prop:contractDocId", copiedId);
      // The copied row keeps its text and state; only its link moves to the copied page.
      const text = row.get("prop:text"),
        deltas = (text instanceof Y.Text ? text.toDelta() : []).map((d: any) =>
          d.attributes?.reference?.pageId === originalId
            ? { ...d, attributes: { ...d.attributes, reference: { ...d.attributes.reference, pageId: copiedId } } }
            : d,
        );
      row.set("prop:text", textValue(""));
      (row.get("prop:text") as Y.Text).applyDelta(
        deltas.some((d: any) => d.attributes?.reference?.pageId === copiedId)
          ? deltas
          : [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: copiedId } } }],
      );
      session
        .entry(copiedId)
        .set("contractParent", { data_source_id: session.format({ kind: "block", docId: targetDocId, blockId }).id });
      session.entry(copiedId).set("contractRowId", rowId);
    }
  }
}
export async function propertiesForPage(session: ContractSession, docId: string) {
  const entry = session.entry(docId),
    parent = entry.get("contractParent");
  if (parent?.data_source_id) {
    const { block } = await session.database(parent.data_source_id);
    return rowProperties(session, block, entry.get("contractRowId"), docId);
  }
  return {
    title: { id: "title", type: "title", title: [{ type: "text", text: { content: entry.get("title") ?? "" } }] },
    ...(entry.get("contractProperties") ?? {}),
  };
}
export async function trashDatabase(session: ContractSession, input: string) {
  const { ref, loaded } = await session.database(input);
  const parent = [...loaded.blocks.values()].find((b) => children(b).includes(ref.blockId));
  if (!parent) invalid("Database parent not found.");
  const index = children(parent).indexOf(ref.blockId),
    holding = await session.create("Trashed database");
  const move = (id: string) => {
    const b = loaded.blocks.get(id);
    holding.loaded.blocks.set(id, b.clone());
    children(b).forEach(move);
    loaded.blocks.delete(id);
  };
  const id = session.format({ kind: "block", docId: ref.docId, blockId: ref.blockId }).id;
  session.meta.set(trashKey(id), { docId: holding.id, parentBlockId: parent.get("sys:id"), index });
  const entry = session.entry(holding.id);
  entry.set("contractHolding", true);
  entry.set("trash", true);
  entry.set("trashDate", Date.now());
  move(ref.blockId);
  (ensureNote(holding.loaded.blocks).get("sys:children") as Y.Array<string>).push([ref.blockId]);
  (parent.get("sys:children") as Y.Array<string>).delete(index, 1);
  return { id, holdingDocId: holding.id };
}
