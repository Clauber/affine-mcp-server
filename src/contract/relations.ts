import { isDeepStrictEqual as same } from "node:util";
import * as Y from "yjs";
import { pageIsTrashed } from "../affine/metadata.js";
import type { ContractSession } from "../affine/contractSession.js";
import { children } from "../affine/contractSession.js";
import { sourceIdMapKey, sourceIdProp, pendingRelationsKey, dualSyncPendingKey, trashKey } from "./keys.js";
import { columnsOf } from "./schema.js";
import { columnType, decodeProperty, plain, type Column, type RelationSlot } from "./properties.js";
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

function indexWorkspacePages(session: ContractSession) {
  const allPages = session.pages();
  const byId = new Map<string, Y.Map<any>>();
  for (const p of allPages) byId.set(String(p.get("id")), p);
  const dsActiveCache = new Map<string, boolean>();
  const activePages = new Map<string, Y.Map<any>>();
  for (const p of allPages) {
    if (pageIsTrashed(p) || p.get("contractHolding")) continue;
    const parent = p.get("contractParent");
    if (parent?.data_source_id) {
      const dsId = String(parent.data_source_id);
      let dsActive = dsActiveCache.get(dsId);
      if (dsActive === undefined) {
        dsActive = !session.meta.get(trashKey(dsId));
        if (dsActive) {
          try {
            const hostDocId = session.ref(dsId).docId;
            const host = byId.get(hostDocId);
            if (host && pageIsTrashed(host)) dsActive = false;
          } catch {
            // Ignore unparseable parent ref.
          }
        }
        dsActiveCache.set(dsId, dsActive);
      }
      if (!dsActive) continue;
    }
    activePages.set(String(p.get("id")), p);
  }
  return { activePages, byId };
}

function activePageMap(session: ContractSession): Map<string, Y.Map<any>> {
  return indexWorkspacePages(session).activePages;
}

/** Returns an attached Y.Map for the Notion-to-AFFiNE ID map (attaching plain-object fallback only on create). */
export function sourceIdMap(session: ContractSession, create = false): Y.Map<string> | undefined {
  const raw = session.meta.get(sourceIdMapKey);
  if (raw instanceof Y.Map) return raw;
  if (!create) return undefined;
  const map = new Y.Map<string>();
  session.meta.set(sourceIdMapKey, map);
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) map.set(String(k), String(v));
  }
  return map;
}

export function readSourceIdMap(session: ContractSession): Record<string, string> {
  const raw = session.meta.get(sourceIdMapKey);
  if (!raw) return {};
  if (raw instanceof Y.Map) {
    return Object.fromEntries([...raw.entries()].map(([k, v]) => [String(k), String(v)]));
  }
  if (typeof raw === "object") {
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [String(k), String(v)]));
  }
  return {};
}

/** Validates that a source_id is not already mapped to a different active page before any mutation occurs. */
export function validateSourceIdAvailable(session: ContractSession, sourceId: string, allowedDocId?: string): string {
  const normalized = normalizeSourceId(sourceId);
  const existingDocId = readSourceIdMap(session)[normalized];
  if (existingDocId && existingDocId !== allowedDocId) {
    const activePages = activePageMap(session);
    if (activePages.has(existingDocId)) {
      invalid(`Source ID "${normalized}" is already mapped to active page "${existingDocId}".`);
    }
  }
  return normalized;
}

export function recordSourceId(session: ContractSession, sourceId: string, docId: string): string {
  const normalized = validateSourceIdAvailable(session, sourceId, docId);
  const map = sourceIdMap(session, true)!;
  const existingDocId = map.get(normalized);
  if (existingDocId && existingDocId !== docId) {
    const staleEntry = session.pages().find((p) => p.get("id") === existingDocId);
    if (staleEntry && staleEntry.get(sourceIdProp) === normalized) staleEntry.delete(sourceIdProp);
  }
  const entry = session.entry(docId, true);
  const previousSource = entry.get(sourceIdProp);
  if (typeof previousSource === "string" && previousSource !== normalized && map.get(previousSource) === docId) {
    map.delete(previousSource);
  }
  map.set(normalized, docId);
  entry.set(sourceIdProp, normalized);
  return normalized;
}

export type RelationResolveCache = {
  activePages: Map<string, Y.Map<any>>;
  allPageIds: Set<string>;
  sourceMap: Record<string, string>;
};

export function createRelationResolveCache(session: ContractSession): RelationResolveCache {
  const { activePages, byId } = indexWorkspacePages(session);
  return {
    activePages,
    allPageIds: new Set(byId.keys()),
    sourceMap: readSourceIdMap(session),
  };
}

export type ResolvedRelationTarget =
  | { kind: "resolved"; id: string; source_id?: string; via_map: boolean }
  | { kind: "pending"; source_id: string; direct_doc_id?: true };

/** Resolves a relation target ID or source_id against the workspace Notion ID map and active pages. */
export function resolveRelationTarget(
  session: ContractSession,
  input: string | { id?: string; source_id?: string },
  cache?: RelationResolveCache,
): ResolvedRelationTarget {
  const resolvedCache = cache ?? createRelationResolveCache(session);
  const { activePages, allPageIds, sourceMap: map } = resolvedCache;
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
  const mappedDocId = map[normalized] ?? map[raw.trim()];
  if (mappedDocId && activePages.has(mappedDocId)) {
    return { kind: "resolved", id: mappedDocId, source_id: normalized, via_map: true };
  }
  if (!explicitSource) {
    // Check if the input directly names an existing AFFiNE page (accepting URLs or 32-hex).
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
    // Preserve direct AFFiNE target identity when the referenced doc exists but is currently trashed
    // (or sits in a trashed database), so restoring it lets repair_relations resolve without a Notion source_id map.
    if (allPageIds.has(directDocId)) {
      return { kind: "pending", source_id: directDocId, direct_doc_id: true };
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

function getCellObj(cells: Y.Map<any> | undefined, rowId: string, columnId: string) {
  const row = cells?.get(rowId);
  return row instanceof Y.Map ? row.get(columnId) : row?.[columnId];
}

function getCellField(cell: any, key: string) {
  return cell instanceof Y.Map ? cell.get(key) : cell?.[key];
}

/** True when the cell's live native Yjs value diverged from the last contractNativeValue snapshot. */
export function cellHasNativeEdits(cells: Y.Map<any> | undefined, rowId: string, columnId: string): boolean {
  const cell = getCellObj(cells, rowId, columnId);
  if (!cell) return false;
  const snapshot = getCellField(cell, "contractNativeValue");
  if (snapshot === undefined) return false;
  const native = getCellField(cell, "value");
  const current = native instanceof Y.Text ? native.toDelta() : plain(native);
  return !same(plain(snapshot), current);
}

/** Reads live relation target IDs from a cell, honoring native UI edits over stale contract copies. */
export function decodeLiveRelationIds(
  cells: Y.Map<any> | undefined,
  rowId: string,
  column: Column,
): { ok: true; ids: string[] } | { ok: false } {
  const cell = getCellObj(cells, rowId, column.id);
  if (!cell) return { ok: true, ids: [] };
  const native = getCellField(cell, "value");
  const cached = getCellField(cell, "contractValue");
  const snapshot = getCellField(cell, "contractNativeValue");
  let raw: any;
  if (cached !== undefined && snapshot !== undefined) {
    const current = native instanceof Y.Text ? native.toDelta() : plain(native);
    raw = same(plain(snapshot), current) ? plain(cached) : native instanceof Y.Text ? native : (plain(native) ?? null);
  } else {
    raw = native instanceof Y.Text ? native : (plain(native) ?? null);
  }
  const decoded: any = decodeProperty(raw, column);
  if (decoded?.read_only) return { ok: false };
  const list = Array.isArray(decoded?.relation) ? decoded.relation : [];
  return {
    ok: true,
    ids: list.map((x: any) => x?.id).filter((id: any): id is string => typeof id === "string"),
  };
}

/**
 * Returns the union of live cell target IDs, last contract-synchronized target IDs, and
 * any pending slot targets that resolve to a page, so clearing or updating a forward dual
 * relation cleans up backlinks even after native edits or trash/repair/restore cycles.
 */
export function previousRelationIdsForDualSync(
  session: ContractSession,
  cells: Y.Map<any> | undefined,
  rowId: string,
  column: Column,
): string[] {
  const ids = new Set<string>();
  const live = decodeLiveRelationIds(cells, rowId, column);
  if (live.ok) for (const id of live.ids) ids.add(id);
  const cell = getCellObj(cells, rowId, column.id);
  const cached = plain(getCellField(cell, "contractValue"));
  if (Array.isArray(cached)) {
    for (const item of cached) {
      if (typeof item?.id === "string") ids.add(item.id);
    }
  }
  const pending = readPendingSlots(cells, rowId, column.id);
  if (pending) {
    const map = readSourceIdMap(session);
    for (const slot of pending) {
      if (slot.kind === "resolved") {
        ids.add(slot.id);
      } else {
        if (slot.previous_id) ids.add(slot.previous_id);
        if (slot.direct_doc_id) {
          ids.add(slot.source_id);
        } else {
          const mapped = map[slot.source_id];
          if (mapped) ids.add(mapped);
        }
      }
    }
  }
  const pendingDual = readDualSyncPending(cells, rowId, column.id);
  if (pendingDual) {
    for (const id of pendingDual.add_ids) ids.add(id);
    for (const id of pendingDual.remove_ids) ids.add(id);
  }
  return [...ids];
}

export type DualSyncPending = { add_ids: string[]; remove_ids: string[] };

export function readDualSyncPending(
  cells: Y.Map<any> | undefined,
  rowId: string,
  columnId: string,
): DualSyncPending | undefined {
  const cell = getCellObj(cells, rowId, columnId);
  const raw = plain(getCellField(cell, dualSyncPendingKey));
  if (!raw || typeof raw !== "object") return undefined;
  const add_ids = Array.isArray(raw.add_ids) ? raw.add_ids.filter((x: any): x is string => typeof x === "string") : [];
  const remove_ids = Array.isArray(raw.remove_ids)
    ? raw.remove_ids.filter((x: any): x is string => typeof x === "string")
    : [];
  return add_ids.length || remove_ids.length ? { add_ids, remove_ids } : undefined;
}

export function setDualSyncPending(
  cells: Y.Map<any>,
  rowId: string,
  columnId: string,
  pending?: DualSyncPending,
) {
  let row = cells.get(rowId);
  let cell = row instanceof Y.Map ? row.get(columnId) : undefined;
  const hasEntries = Boolean(pending && (pending.add_ids.length || pending.remove_ids.length));
  if (!hasEntries) {
    if (cell instanceof Y.Map) cell.delete(dualSyncPendingKey);
    return;
  }
  if (!(row instanceof Y.Map)) {
    row = new Y.Map();
    cells.set(rowId, row);
  }
  if (!(cell instanceof Y.Map)) {
    cell = new Y.Map();
    cell.set("columnId", columnId);
    row.set(columnId, cell);
  }
  cell.set(dualSyncPendingKey, {
    add_ids: [...new Set(pending!.add_ids)],
    remove_ids: [...new Set(pending!.remove_ids)],
  });
}

export function dedupeSlots(slots: RelationSlot[]): RelationSlot[] {
  const seenResolved = new Set<string>();
  const seenPending = new Set<string>();
  const out: RelationSlot[] = [];
  for (const slot of slots) {
    if (slot.kind === "resolved") {
      if (seenResolved.has(slot.id)) continue;
      seenResolved.add(slot.id);
      if (slot.source_id) seenPending.add(slot.source_id);
      out.push(slot);
    } else {
      if (seenPending.has(slot.source_id)) continue;
      seenPending.add(slot.source_id);
      out.push(slot);
    }
  }
  return out;
}

export function readPendingSlots(cells: Y.Map<any> | undefined, rowId: string, columnId: string): RelationSlot[] | undefined {
  const cell = getCellObj(cells, rowId, columnId);
  const raw = getCellField(cell, pendingRelationsKey);
  const list = plain(raw);
  return Array.isArray(list) ? list : undefined;
}

export function writeRelationCell(
  cells: Y.Map<any>,
  rowId: string,
  column: Column,
  slots: RelationSlot[],
  dualSyncPending?: DualSyncPending,
) {
  const uniqueSlots = dedupeSlots(slots);
  let row = cells.get(rowId);
  if (!(row instanceof Y.Map)) {
    row = new Y.Map();
    cells.set(rowId, row);
  }
  const resolved = uniqueSlots
    .filter((slot): slot is Extract<RelationSlot, { kind: "resolved" }> => slot.kind === "resolved")
    .map((slot) => ({ id: slot.id }));
  const deltas = relationDeltas(resolved.map((x) => x.id));
  const cell = new Y.Map<any>();
  cell.set("columnId", column.id);
  row.set(column.id, cell);
  const text = new Y.Text();
  cell.set("value", text);
  if (deltas.length) text.applyDelta(deltas);
  cell.set("contractValue", resolved);
  cell.set("contractNativeValue", deltas);
  if (uniqueSlots.length) cell.set(pendingRelationsKey, uniqueSlots);
  if (dualSyncPending && (dualSyncPending.add_ids.length || dualSyncPending.remove_ids.length)) {
    cell.set(dualSyncPendingKey, {
      add_ids: [...new Set(dualSyncPending.add_ids)],
      remove_ids: [...new Set(dualSyncPending.remove_ids)],
    });
  }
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
      const diverged = cellHasNativeEdits(cells, rowId, col.id);
      if (slots && !diverged) {
        const missing = slots.filter((s) => s.kind === "pending").map((s) => s.source_id);
        if (missing.length) {
          pending.push({ row_id: typeof docId === "string" ? docId : rowId, property: col.name, missing_source_ids: missing });
        }
        for (const s of slots) {
          if (s.kind === "resolved") {
            const currentSrc = reverse.get(s.id);
            if (currentSrc) mapEntries[currentSrc] = s.id;
          }
        }
      } else {
        const live = decodeLiveRelationIds(cells, rowId, col);
        if (live.ok) {
          for (const targetId of live.ids) {
            if (reverse.has(targetId)) mapEntries[reverse.get(targetId)!] = targetId;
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
 * Synchronizes a dual reverse relation column for both added and removed target rows.
 * Resolves matching pending reverse slots in place (preventing duplicates), removes backlinks
 * from unlinked targets, and preserves any reverse cell edited natively in AFFiNE with a warning.
 */
export async function syncDualRelationTargets(
  session: ContractSession,
  column: Column,
  sourceDocId: string,
  previousTargetDocIds: string[],
  nextTargetDocIds: string[],
  dirtyDocs: Set<string>,
  warnings: Warning[] = [],
  pagesByIdCache?: Map<string, Y.Map<any>>,
  targetDbCache?: Map<string, Awaited<ReturnType<ContractSession["database"]>>>,
): Promise<boolean> {
  const dualName = column.data?.dualPropertyName;
  const targetDbId = column.data?.relationTarget;
  if (!dualName || !targetDbId) return true;
  const nextUnique = [...new Set(nextTargetDocIds)];
  const nextSet = new Set(nextUnique);
  const removedUnique = [...new Set(previousTargetDocIds)].filter((id) => !nextSet.has(id));
  if (!nextUnique.length && !removedUnique.length) return true;

  let targetDb: Awaited<ReturnType<ContractSession["database"]>> | undefined = targetDbCache?.get(targetDbId);
  if (!targetDb) {
    try {
      targetDb = await session.database(targetDbId);
    } catch (err: any) {
      warnings.push({
        code: "relation_sync_failed",
        message: `Dual relation sync on property "${column.name}" for row "${sourceDocId}" could not load target database "${targetDbId}": ${err?.message ?? "unavailable"}. Retry repair_relations to finish backlink sync.`,
      });
      return false;
    }
    // Cache successful lookups only so transient failures never suppress subsequent rows.
    if (targetDb?.block) targetDbCache?.set(targetDbId, targetDb);
  }
  if (!targetDb?.block) {
    warnings.push({
      code: "relation_sync_failed",
      message: `Dual relation sync on property "${column.name}" for row "${sourceDocId}" found no database block for "${targetDbId}". Retry repair_relations when the target database is available.`,
    });
    return false;
  }
  const reverseCol = columnsOf(targetDb.block).find((c) => columnType(c) === "relation" && c.name === dualName);
  if (!reverseCol) return true;
  const targetDbFormattedId = session.format({ kind: "block", docId: targetDb.ref.docId, blockId: targetDb.ref.blockId }).id;
  const cells = targetDb.block.get("prop:cells") as Y.Map<any>;
  const pagesById =
    pagesByIdCache ?? new Map<string, Y.Map<any>>(session.pages().map((p) => [String(p.get("id")), p]));
  const sourceEntry = pagesById.get(sourceDocId);
  const sourceRowSourceId = typeof sourceEntry?.get(sourceIdProp) === "string" ? String(sourceEntry.get(sourceIdProp)) : undefined;

  const rowIdForTarget = (targetDocId: string, includeTrashed = false): string | undefined => {
    const entry = pagesById.get(targetDocId);
    if (!entry) return undefined;
    if (!includeTrashed && pageIsTrashed(entry)) return undefined;
    if (entry.get("contractParent")?.data_source_id === targetDbFormattedId) {
      return entry.get("contractRowId");
    }
    return undefined;
  };

  const slotMatchesSourceDoc = (slot: RelationSlot) => {
    if (slot.kind === "resolved") return slot.id === sourceDocId;
    if (slot.direct_doc_id) return slot.source_id === sourceDocId;
    return Boolean(sourceRowSourceId && slot.source_id === sourceRowSourceId);
  };

  let changed = false;

  // 1. Add or resolve reverse links for all current targets.
  for (const targetDocId of nextUnique) {
    const targetRowId = rowIdForTarget(targetDocId);
    if (!targetRowId) continue;
    const existingSlots = readPendingSlots(cells, targetRowId, reverseCol.id);
    if (cellHasNativeEdits(cells, targetRowId, reverseCol.id)) {
      warnings.push({
        code: "relation_sync_conflict",
        message: `Skipped dual relation sync on property "${reverseCol.name}" of row "${targetDocId}" because the cell was edited natively in AFFiNE; preserved user edits.`,
      });
      continue;
    }
    if (existingSlots) {
      if (existingSlots.some((s) => s.kind === "resolved" && s.id === sourceDocId)) continue;
      let resolvedInPlace = false;
      const updated: RelationSlot[] = existingSlots.map((slot) => {
        if (!resolvedInPlace && slot.kind === "pending" && slotMatchesSourceDoc(slot)) {
          resolvedInPlace = true;
          return slot.direct_doc_id
            ? { kind: "resolved", id: sourceDocId, direct_doc_id: true }
            : { kind: "resolved", id: sourceDocId, source_id: slot.source_id };
        }
        return slot;
      });
      if (!resolvedInPlace) {
        updated.push(
          sourceRowSourceId
            ? { kind: "resolved", id: sourceDocId, source_id: sourceRowSourceId }
            : { kind: "resolved", id: sourceDocId, direct_doc_id: true },
        );
      }
      writeRelationCell(cells, targetRowId, reverseCol, updated, readDualSyncPending(cells, targetRowId, reverseCol.id));
      changed = true;
      continue;
    }
    const live = decodeLiveRelationIds(cells, targetRowId, reverseCol);
    if (!live.ok) {
      warnings.push({
        code: "relation_sync_conflict",
        message: `Skipped dual relation sync on property "${reverseCol.name}" of row "${targetDocId}" because the cell contains non-link native text.`,
      });
      continue;
    }
    if (live.ids.includes(sourceDocId)) continue;
    writeRelationCell(
      cells,
      targetRowId,
      reverseCol,
      [...live.ids, sourceDocId].map((id) => ({ kind: "resolved" as const, id, direct_doc_id: true })),
      readDualSyncPending(cells, targetRowId, reverseCol.id),
    );
    changed = true;
  }

  // 2. Remove stale reverse links for targets removed from the forward relation (including currently trashed targets
  // so restoring them later never resurrects an unlinked backlink).
  for (const removedDocId of removedUnique) {
    const targetRowId = rowIdForTarget(removedDocId, true);
    if (!targetRowId) continue;
    const existingSlots = readPendingSlots(cells, targetRowId, reverseCol.id);
    if (cellHasNativeEdits(cells, targetRowId, reverseCol.id)) {
      warnings.push({
        code: "relation_sync_conflict",
        message: `Skipped dual relation unlink on property "${reverseCol.name}" of row "${removedDocId}" because the cell was edited natively in AFFiNE; preserved user edits.`,
      });
      continue;
    }
    if (existingSlots) {
      const filtered = existingSlots.filter((s) => !slotMatchesSourceDoc(s));
      if (filtered.length !== existingSlots.length) {
        writeRelationCell(cells, targetRowId, reverseCol, filtered, readDualSyncPending(cells, targetRowId, reverseCol.id));
        changed = true;
      }
      continue;
    }
    const live = decodeLiveRelationIds(cells, targetRowId, reverseCol);
    if (!live.ok) {
      warnings.push({
        code: "relation_sync_conflict",
        message: `Skipped dual relation unlink on property "${reverseCol.name}" of row "${removedDocId}" because the cell contains non-link native text.`,
      });
      continue;
    }
    const filtered = live.ids.filter((id) => id !== sourceDocId);
    if (filtered.length !== live.ids.length) {
      writeRelationCell(
        cells,
        targetRowId,
        reverseCol,
        filtered.map((id) => ({ kind: "resolved" as const, id, direct_doc_id: true })),
        readDualSyncPending(cells, targetRowId, reverseCol.id),
      );
      changed = true;
    }
  }

  if (changed) dirtyDocs.add(targetDb.ref.docId);
  return true;
}

async function missingDualBacklinkIds(
  session: ContractSession,
  column: Column,
  sourceDocId: string,
  resolvedTargetIds: string[],
  pagesById: Map<string, Y.Map<any>>,
  targetDbCache: Map<string, Awaited<ReturnType<ContractSession["database"]>>>,
): Promise<string[] | null> {
  const dualName = column.data?.dualPropertyName;
  const targetDbId = column.data?.relationTarget;
  if (!dualName || !targetDbId || !resolvedTargetIds.length) return [];
  let targetDb = targetDbCache.get(targetDbId);
  if (!targetDb) {
    try {
      targetDb = await session.database(targetDbId);
      targetDbCache.set(targetDbId, targetDb);
    } catch {
      return null;
    }
  }
  const reverseCol = columnsOf(targetDb.block).find((c) => c.name === dualName && columnType(c) === "relation");
  if (!reverseCol) return [];
  const targetDbFormattedId = session.format({ kind: "block", docId: targetDb.ref.docId, blockId: targetDb.ref.blockId }).id;
  const targetDbRowIds = new Set(children(targetDb.block));
  const tCells = targetDb.block.get("prop:cells") as Y.Map<any>;
  const missing: string[] = [];
  for (const targetDocId of resolvedTargetIds) {
    const targetEntry = pagesById.get(targetDocId);
    if (!targetEntry || pageIsTrashed(targetEntry)) continue;
    if (targetEntry.get("contractParent")?.data_source_id !== targetDbFormattedId) continue;
    const targetRowId = targetEntry.get("contractRowId");
    if (typeof targetRowId !== "string" || !targetDbRowIds.has(targetRowId)) continue;
    // Never overwrite a target cell that a user edited natively in AFFiNE, and never resurrect
    // a link that the target cell has already queued for removal in contractDualSyncPending.
    if (cellHasNativeEdits(tCells, targetRowId, reverseCol.id)) continue;
    const targetPending = readDualSyncPending(tCells, targetRowId, reverseCol.id);
    if (targetPending?.remove_ids.includes(sourceDocId)) continue;
    const existingSlots = readPendingSlots(tCells, targetRowId, reverseCol.id);
    if (existingSlots) {
      // Only treat the backlink as satisfied when a resolved slot links sourceDocId;
      // a still-pending slot on the reverse side must be resolved in place by syncDualRelationTargets.
      const hasResolvedBacklink = existingSlots.some((s) => s.kind === "resolved" && s.id === sourceDocId);
      if (!hasResolvedBacklink) missing.push(targetDocId);
      continue;
    }
    const live = decodeLiveRelationIds(tCells, targetRowId, reverseCol);
    if (!live.ok) continue;
    if (!live.ids.includes(sourceDocId)) missing.push(targetDocId);
  }
  return missing;
}

export async function repairDatabaseRelations(
  session: ContractSession,
  db: { ref: { docId: string; blockId: string }; loaded: { blocks: Y.Map<any> }; block: Y.Map<any> },
  onlyRowIds?: Set<string>,
) {
  const columns = columnsOf(db.block).filter((c) => columnType(c) === "relation");
  const cells = db.block.get("prop:cells") as Y.Map<any>;
  const { activePages, byId: pagesById } = indexWorkspacePages(session);
  const fullMap = readSourceIdMap(session);
  const resolveCache: RelationResolveCache = { activePages, allPageIds: new Set(pagesById.keys()), sourceMap: fullMap };
  const targetDbCache = new Map<string, Awaited<ReturnType<ContractSession["database"]>>>();
  const warnings: Warning[] = [];
  const dirtyDocs = new Set<string>();
  let repairedRows = 0;
  let resolvedLinks = 0;
  const remainingMissing: Array<{ row_id: string; property: string; source_id: string }> = [];

  const slotUpToDate = (slot: RelationSlot): boolean => {
    if (slot.kind !== "resolved") return false;
    if (!activePages.has(slot.id)) return false;
    if (!slot.direct_doc_id && slot.source_id) {
      const mapped = fullMap[slot.source_id];
      if (mapped && mapped !== slot.id && activePages.has(mapped)) return false;
    }
    return true;
  };

  for (const rowId of children(db.block)) {
    if (onlyRowIds && !onlyRowIds.has(rowId)) continue;
    const rowBlock = db.loaded.blocks.get(rowId);
    const rowDocId = rowBlock?.get("prop:contractDocId");
    const rowLabel = typeof rowDocId === "string" ? rowDocId : rowId;
    let rowChanged = false;
    let forwardDocChanged = false;
    for (const col of columns) {
      const pendingDual = readDualSyncPending(cells, rowId, col.id);
      let slots = readPendingSlots(cells, rowId, col.id);
      let missingBacklinks: string[] = [];
      let checkMissingBacklinksFailed = false;
      if (!slots) {
        const live = decodeLiveRelationIds(cells, rowId, col);
        if (!pendingDual && (!live.ok || !live.ids.length)) continue;
        slots = live.ok ? live.ids.map((id) => ({ kind: "resolved" as const, id, direct_doc_id: true })) : [];
        if (!pendingDual && live.ok && live.ids.every((id) => activePages.has(id))) {
          if (col.data?.dualPropertyName && typeof rowDocId === "string") {
            const found = await missingDualBacklinkIds(session, col, rowDocId, live.ids, pagesById, targetDbCache);
            if (found === null) checkMissingBacklinksFailed = true;
            else missingBacklinks = found;
          }
          if (!checkMissingBacklinksFailed && missingBacklinks.length === 0) continue;
        }
      } else if (!pendingDual && slots.every(slotUpToDate)) {
        if (col.data?.dualPropertyName && typeof rowDocId === "string") {
          const activeTargetIds = slots
            .filter((s): s is Extract<RelationSlot, { kind: "resolved" }> => s.kind === "resolved")
            .map((s) => s.id);
          const found = await missingDualBacklinkIds(session, col, rowDocId, activeTargetIds, pagesById, targetDbCache);
          if (found === null) checkMissingBacklinksFailed = true;
          else missingBacklinks = found;
        }
        if (!checkMissingBacklinksFailed && missingBacklinks.length === 0) continue;
      }
      if (cellHasNativeEdits(cells, rowId, col.id)) {
        warnings.push({
          code: "relation_repair_conflict",
          message: `Skipped relation repair on property "${col.name}" of row "${rowLabel}" because the cell was edited natively in AFFiNE; preserved user edits.`,
        });
        continue;
      }
      let cellChanged = false;
      const newlyResolvedIds: string[] = [];
      const removedResolvedIds: string[] = [];
      const retrySyncIds = pendingDual?.add_ids ?? [];
      const retryUnlinkIds = pendingDual?.remove_ids ?? [];
      const mappedSlots: RelationSlot[] = slots.map((slot) => {
        if (slot.kind === "resolved") {
          // Preserve original link identity: source_id links always track the current active workspace mapping,
          // even if the old target was restored before repair ran.
          if (!slot.direct_doc_id && slot.source_id) {
            const reResolved = resolveRelationTarget(session, { source_id: slot.source_id }, resolveCache);
            if (reResolved.kind === "resolved") {
              if (reResolved.id === slot.id) return slot;
              cellChanged = true;
              resolvedLinks++;
              removedResolvedIds.push(slot.id);
              newlyResolvedIds.push(reResolved.id);
              return { kind: "resolved", id: reResolved.id, source_id: slot.source_id };
            }
            if (activePages.has(slot.id)) return slot;
            cellChanged = true;
            // Temporary deferral while target is trashed: keep previous_id so a later reassignment
            // or explicit clear still unlinks the old target's reverse backlink.
            remainingMissing.push({ row_id: rowLabel, property: col.name, source_id: slot.source_id });
            warnings.push({
              code: "relation_target_missing",
              message: `Property "${col.name}" on row "${rowLabel}" previously linked to trashed or missing target "${slot.source_id}"; link was deferred until an active target is available.`,
            });
            return { kind: "pending", source_id: slot.source_id, previous_id: slot.id };
          }
          if (activePages.has(slot.id)) return slot;
          cellChanged = true;
          // Temporary deferral while target is trashed: keep reverse link intact until explicit unlink or restore.
          remainingMissing.push({ row_id: rowLabel, property: col.name, source_id: slot.id });
          warnings.push({
            code: "relation_target_missing",
            message: `Property "${col.name}" on row "${rowLabel}" previously linked to trashed or missing target "${slot.id}"; link was deferred until an active target is available.`,
          });
          return { kind: "pending", source_id: slot.id, direct_doc_id: true, previous_id: slot.id };
        }
        // Pending slot: only match direct AFFiNE doc IDs when explicitly downgraded from a direct AFFiNE link.
        if (slot.direct_doc_id) {
          if (activePages.has(slot.source_id)) {
            cellChanged = true;
            resolvedLinks++;
            if (slot.previous_id && slot.previous_id !== slot.source_id) removedResolvedIds.push(slot.previous_id);
            newlyResolvedIds.push(slot.source_id);
            return { kind: "resolved", id: slot.source_id, direct_doc_id: true };
          }
        } else {
          const resolved = resolveRelationTarget(session, { source_id: slot.source_id }, resolveCache);
          if (resolved.kind === "resolved") {
            cellChanged = true;
            resolvedLinks++;
            if (slot.previous_id && slot.previous_id !== resolved.id) removedResolvedIds.push(slot.previous_id);
            newlyResolvedIds.push(resolved.id);
            return { kind: "resolved", id: resolved.id, source_id: slot.source_id };
          }
        }
        remainingMissing.push({ row_id: rowLabel, property: col.name, source_id: slot.source_id });
        warnings.push({
          code: "relation_target_missing",
          message: `Property "${col.name}" on row "${rowLabel}" still references unmigrated target "${slot.source_id}".`,
        });
        return slot;
      });
      const nextSlots = dedupeSlots(mappedSlots);
      if (nextSlots.length !== slots.length) cellChanged = true;
      // Never unlink a target that is still referenced by another resolved slot, and never sync adds for dropped slots.
      const retainedResolvedIds = new Set(
        nextSlots
          .filter((s): s is Extract<RelationSlot, { kind: "resolved" }> => s.kind === "resolved")
          .map((s) => s.id),
      );
      if (
        !checkMissingBacklinksFailed &&
        !missingBacklinks.length &&
        col.data?.dualPropertyName &&
        typeof rowDocId === "string" &&
        retainedResolvedIds.size > 0
      ) {
        const alreadyQueued = new Set([...newlyResolvedIds, ...retrySyncIds]);
        const unchecked = [...retainedResolvedIds].filter((id) => !alreadyQueued.has(id));
        if (unchecked.length > 0) {
          const found = await missingDualBacklinkIds(session, col, rowDocId, unchecked, pagesById, targetDbCache);
          if (found === null) checkMissingBacklinksFailed = true;
          else missingBacklinks = found;
        }
      }
      const syncAddIds = [
        ...new Set([
          ...newlyResolvedIds,
          ...retrySyncIds,
          ...missingBacklinks,
          ...(checkMissingBacklinksFailed ? [...retainedResolvedIds] : []),
        ]),
      ].filter((id) => retainedResolvedIds.has(id));
      const effectiveRemovedIds = [...new Set([...removedResolvedIds, ...retryUnlinkIds])].filter(
        (id) => !retainedResolvedIds.has(id),
      );
      const hadRetrySync = Boolean(pendingDual);
      const needsBacklinkRecovery = missingBacklinks.length > 0 || checkMissingBacklinksFailed;
      if (cellChanged || hadRetrySync || needsBacklinkRecovery) {
        let synced = true;
        if (typeof rowDocId === "string" && (syncAddIds.length || effectiveRemovedIds.length)) {
          synced = await syncDualRelationTargets(
            session,
            col,
            rowDocId,
            effectiveRemovedIds,
            syncAddIds,
            dirtyDocs,
            warnings,
            pagesById,
            targetDbCache,
          );
        }
        const nextPendingDual: DualSyncPending | undefined = !synced
          ? { add_ids: syncAddIds, remove_ids: effectiveRemovedIds }
          : undefined;
        if (cellChanged) {
          writeRelationCell(cells, rowId, col, nextSlots, nextPendingDual);
          rowChanged = true;
          forwardDocChanged = true;
        } else if (synced && hadRetrySync) {
          setDualSyncPending(cells, rowId, col.id, undefined);
          rowChanged = true;
          forwardDocChanged = true;
        } else if (synced && missingBacklinks.length > 0) {
          rowChanged = true;
        } else if (!synced) {
          const changedPending = !same(pendingDual, nextPendingDual);
          if (changedPending) {
            setDualSyncPending(cells, rowId, col.id, nextPendingDual);
            forwardDocChanged = true;
          }
        }
      }
    }
    if (rowChanged) repairedRows++;
    if (forwardDocChanged) dirtyDocs.add(db.ref.docId);
  }
  return { repairedRows, resolvedLinks, remainingMissing, dirtyDocs, warnings };
}
