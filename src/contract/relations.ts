import * as Y from "yjs";
import { pageIsTrashed } from "../affine/metadata.js";
import type { ContractSession } from "../affine/contractSession.js";
import { children } from "../affine/contractSession.js";
import { sourceIdMapKey, sourceIdProp, pendingRelationsKey } from "./keys.js";
import { columnsOf } from "./schema.js";
import { columnType, plain, type Column, type RelationSlot } from "./properties.js";
import { invalid, type Warning } from "./errors.js";

const HEX32 = /^[0-9a-f]{32}$/i;
const DASHED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Normalizes a Notion page ID (32-hex, dashed UUID, or Notion URL) or keeps a trimmed external source ID. */
export function normalizeSourceId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) invalid("source_id cannot be empty.");
  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
      const hexMatch = last.match(/([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
      if (hexMatch) candidate = hexMatch[1];
    } catch {
      // Keep trimmed input if URL parsing fails.
    }
  }
  if (HEX32.test(candidate)) {
    const h = candidate.toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  if (DASHED_UUID.test(candidate)) return candidate.toLowerCase();
  return candidate;
}

export function sourceIdMap(session: ContractSession, create = false): Y.Map<string> | undefined {
  let map = session.meta.get(sourceIdMapKey);
  if (map instanceof Y.Map) return map;
  if (map && typeof map === "object") {
    const converted = new Y.Map<string>(Object.entries(map));
    if (create) session.meta.set(sourceIdMapKey, converted);
    return converted;
  }
  if (!create) return undefined;
  map = new Y.Map<string>();
  session.meta.set(sourceIdMapKey, map);
  return map;
}

export function recordSourceId(session: ContractSession, sourceId: string, docId: string): string {
  const normalized = normalizeSourceId(sourceId);
  const map = sourceIdMap(session, true)!;
  map.set(normalized, docId);
  session.entry(docId, true).set(sourceIdProp, normalized);
  return normalized;
}

export function readSourceIdMap(session: ContractSession): Record<string, string> {
  const map = sourceIdMap(session, false);
  if (!map) return {};
  return Object.fromEntries([...map.entries()].map(([k, v]) => [String(k), String(v)]));
}

export type ResolvedRelationTarget =
  | { kind: "resolved"; id: string; source_id?: string; via_map: boolean }
  | { kind: "pending"; source_id: string };

/** Resolves a relation target ID or source_id against the workspace Notion ID map and active pages. */
export function resolveRelationTarget(
  session: ContractSession,
  input: string | { id?: string; source_id?: string },
): ResolvedRelationTarget {
  const activePages = new Map(
    session
      .pages()
      .filter((p) => !pageIsTrashed(p) && !p.get("contractHolding"))
      .map((p) => [String(p.get("id")), p]),
  );
  const explicitSource = typeof input === "object" && input !== null && typeof input.source_id === "string";
  const raw =
    typeof input === "string"
      ? input
      : explicitSource
        ? input.source_id!
        : typeof input?.id === "string"
          ? input.id
          : invalid("Relation items require an id or source_id.");
  const normalized = normalizeSourceId(raw);
  const map = sourceIdMap(session, false);
  const mappedDocId = map?.get(normalized) ?? map?.get(raw.trim());
  if (mappedDocId && activePages.has(mappedDocId)) {
    return { kind: "resolved", id: mappedDocId, source_id: normalized, via_map: true };
  }
  if (!explicitSource) {
    // Check if the input directly names an existing untrashed AFFiNE page (accepting URLs or 32-hex).
    let directDocId = raw.trim();
    try {
      const ref = session.ref(directDocId);
      if (ref.kind === "page") directDocId = ref.docId;
    } catch {
      // Not an AFFiNE ref; treat as unmigrated source ID below.
    }
    if (activePages.has(directDocId)) {
      const pageSource = activePages.get(directDocId)!.get(sourceIdProp);
      return {
        kind: "resolved",
        id: directDocId,
        ...(typeof pageSource === "string" ? { source_id: pageSource } : {}),
        via_map: false,
      };
    }
  }
  return { kind: "pending", source_id: normalized };
}

export function relationDeltas(ids: string[]) {
  const deltas: any[] = [];
  ids.forEach((pageId, index) => {
    if (index > 0) deltas.push({ insert: ", " });
    deltas.push({ insert: " ", attributes: { reference: { type: "LinkedPage", pageId } } });
  });
  return deltas;
}

export function readPendingSlots(cells: Y.Map<any>, rowId: string, columnId: string): RelationSlot[] | undefined {
  const row = cells?.get(rowId);
  const cell = row instanceof Y.Map ? row.get(columnId) : row?.[columnId];
  const raw = cell instanceof Y.Map ? cell.get(pendingRelationsKey) : cell?.[pendingRelationsKey];
  const list = plain(raw);
  return Array.isArray(list) ? list : undefined;
}

export function writeRelationCell(
  cells: Y.Map<any>,
  rowId: string,
  column: Column,
  slots: RelationSlot[],
) {
  let row = cells.get(rowId);
  if (!(row instanceof Y.Map)) {
    row = new Y.Map();
    cells.set(rowId, row);
  }
  const resolved = slots
    .filter((slot): slot is Extract<RelationSlot, { kind: "resolved" }> => slot.kind === "resolved")
    .map((slot) => ({ id: slot.id }));
  const hasPending = slots.some((slot) => slot.kind === "pending");
  const deltas = relationDeltas(resolved.map((x) => x.id));
  const cell = new Y.Map<any>();
  cell.set("columnId", column.id);
  row.set(column.id, cell);
  const text = new Y.Text();
  cell.set("value", text);
  if (deltas.length) text.applyDelta(deltas);
  cell.set("contractValue", resolved);
  cell.set("contractNativeValue", deltas);
  if (hasPending) cell.set(pendingRelationsKey, slots);
}

export function databaseSourceIdSummary(session: ContractSession, block: Y.Map<any>, loadedBlocks: Y.Map<any>) {
  const fullMap = readSourceIdMap(session);
  const mapEntries: Record<string, string> = {};
  const reverse = new Map<string, string>();
  for (const [src, doc] of Object.entries(fullMap)) reverse.set(doc, src);
  const cells = block.get("prop:cells") as Y.Map<any>;
  const relCols = columnsOf(block).filter((c) => columnType(c) === "relation");
  const pending: Array<{ row_id: string; property: string; missing_source_ids: string[] }> = [];

  for (const rowId of children(block)) {
    const row = loadedBlocks.get(rowId);
    const docId = row?.get("prop:contractDocId");
    if (typeof docId === "string" && reverse.has(docId)) {
      mapEntries[reverse.get(docId)!] = docId;
    }
    for (const col of relCols) {
      const slots = readPendingSlots(cells, rowId, col.id);
      if (slots) {
        const missing = slots.filter((s) => s.kind === "pending").map((s) => s.source_id);
        if (missing.length) {
          pending.push({ row_id: typeof docId === "string" ? docId : rowId, property: col.name, missing_source_ids: missing });
        }
        for (const s of slots) {
          if (s.kind === "resolved" && s.source_id) mapEntries[s.source_id] = s.id;
          else if (s.kind === "resolved" && reverse.has(s.id)) mapEntries[reverse.get(s.id)!] = s.id;
        }
      } else {
        const rowCell = cells?.get(rowId)?.get?.(col.id);
        const val = plain(rowCell?.get?.("contractValue"));
        if (Array.isArray(val)) {
          for (const item of val) {
            if (item?.id && reverse.has(item.id)) mapEntries[reverse.get(item.id)!] = item.id;
          }
        }
      }
    }
  }
  return {
    source_id_map: mapEntries,
    pending_relations: pending,
  };
}

/**
 * Ensures any target row referenced by a dual relation column also links back to sourceDocId
 * without changing existing IDs or removing existing reverse links.
 */
export async function syncDualRelationTargets(
  session: ContractSession,
  column: Column,
  sourceDocId: string,
  resolvedTargetDocIds: string[],
  dirtyDocs: Set<string>,
) {
  const dualName = column.data?.dualPropertyName;
  const targetDbId = column.data?.relationTarget;
  if (!dualName || !targetDbId || !resolvedTargetDocIds.length) return;
  let targetDb: Awaited<ReturnType<ContractSession["database"]>>;
  try {
    targetDb = await session.database(targetDbId);
  } catch {
    return;
  }
  const reverseCol = columnsOf(targetDb.block).find((c) => columnType(c) === "relation" && c.name === dualName);
  if (!reverseCol) return;
  const cells = targetDb.block.get("prop:cells") as Y.Map<any>;
  let changed = false;
  for (const targetDocId of resolvedTargetDocIds) {
    let targetRowId: string | undefined;
    try {
      const entry = session.entry(targetDocId);
      if (entry.get("contractParent")?.data_source_id === session.format({ kind: "block", docId: targetDb.ref.docId, blockId: targetDb.ref.blockId }).id) {
        targetRowId = entry.get("contractRowId");
      }
    } catch {
      continue;
    }
    if (!targetRowId) continue;
    const existingSlots = readPendingSlots(cells, targetRowId, reverseCol.id);
    if (existingSlots) {
      if (existingSlots.some((s) => s.kind === "resolved" && s.id === sourceDocId)) continue;
      writeRelationCell(cells, targetRowId, reverseCol, [...existingSlots, { kind: "resolved", id: sourceDocId }]);
      changed = true;
      continue;
    }
    const existingCell = cells?.get(targetRowId)?.get?.(reverseCol.id);
    const current = plain(existingCell?.get?.("contractValue"));
    const currentIds: string[] = Array.isArray(current)
      ? current.map((x: any) => x?.id).filter((id: any): id is string => typeof id === "string")
      : [];
    if (currentIds.includes(sourceDocId)) continue;
    writeRelationCell(
      cells,
      targetRowId,
      reverseCol,
      [...currentIds, sourceDocId].map((id) => ({ kind: "resolved" as const, id })),
    );
    changed = true;
  }
  if (changed) dirtyDocs.add(targetDb.ref.docId);
}

export async function repairDatabaseRelations(
  session: ContractSession,
  db: { ref: { docId: string; blockId: string }; loaded: { blocks: Y.Map<any> }; block: Y.Map<any> },
  onlyRowIds?: Set<string>,
) {
  const columns = columnsOf(db.block).filter((c) => columnType(c) === "relation");
  const cells = db.block.get("prop:cells") as Y.Map<any>;
  const warnings: Warning[] = [];
  const dirtyDocs = new Set<string>();
  let repairedRows = 0;
  let resolvedLinks = 0;
  const remainingMissing: Array<{ row_id: string; property: string; source_id: string }> = [];

  for (const rowId of children(db.block)) {
    if (onlyRowIds && !onlyRowIds.has(rowId)) continue;
    const rowBlock = db.loaded.blocks.get(rowId);
    const rowDocId = rowBlock?.get("prop:contractDocId");
    let rowChanged = false;
    for (const col of columns) {
      const slots = readPendingSlots(cells, rowId, col.id);
      if (!slots) continue;
      let cellChanged = false;
      const newlyResolvedIds: string[] = [];
      const nextSlots: RelationSlot[] = slots.map((slot) => {
        if (slot.kind !== "pending") return slot;
        const resolved = resolveRelationTarget(session, { source_id: slot.source_id });
        if (resolved.kind === "resolved") {
          cellChanged = true;
          resolvedLinks++;
          newlyResolvedIds.push(resolved.id);
          return { kind: "resolved", id: resolved.id, source_id: slot.source_id };
        }
        remainingMissing.push({
          row_id: typeof rowDocId === "string" ? rowDocId : rowId,
          property: col.name,
          source_id: slot.source_id,
        });
        warnings.push({
          code: "relation_target_missing",
          message: `Property "${col.name}" on row "${typeof rowDocId === "string" ? rowDocId : rowId}" still references unmigrated target "${slot.source_id}".`,
        });
        return slot;
      });
      if (cellChanged) {
        writeRelationCell(cells, rowId, col, nextSlots);
        rowChanged = true;
        if (typeof rowDocId === "string" && newlyResolvedIds.length) {
          await syncDualRelationTargets(session, col, rowDocId, newlyResolvedIds, dirtyDocs);
        }
      }
    }
    if (rowChanged) {
      repairedRows++;
      dirtyDocs.add(db.ref.docId);
    }
  }
  return { repairedRows, resolvedLinks, remainingMissing, dirtyDocs, warnings };
}
