import { isDeepStrictEqual as same } from "node:util";
import * as Y from "yjs";
import { pageIsTrashed } from "../affine/metadata.js";
import type { ContractSession } from "../affine/contractSession.js";
import { children } from "../affine/contractSession.js";
import { sourceIdMapKey, sourceIdEntryPrefix, sourceIdEntryKey, sourceIdProp, pendingRelationsKey, trashKey } from "./keys.js";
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

/** Returns an attached legacy Y.Map if present (creating only when explicitly requested). */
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
  const out: Record<string, string> = {};
  const legacy = session.meta.get(sourceIdMapKey);
  if (legacy instanceof Y.Map) {
    for (const [k, v] of legacy.entries()) out[String(k)] = String(v);
  } else if (legacy && typeof legacy === "object") {
    for (const [k, v] of Object.entries(legacy)) out[String(k)] = String(v);
  }
  for (const [k, v] of session.meta.entries()) {
    if (k.startsWith(sourceIdEntryPrefix) && typeof v === "string") {
      out[k.slice(sourceIdEntryPrefix.length)] = v;
    }
  }
  return out;
}

export function lookupSourceIdOwner(session: ContractSession, normalized: string): string | undefined {
  const direct = session.meta.get(sourceIdEntryKey(normalized));
  if (typeof direct === "string") return direct;
  const raw = session.meta.get(sourceIdMapKey);
  if (!raw) return undefined;
  if (raw instanceof Y.Map) {
    const value = raw.get(normalized);
    return typeof value === "string" ? value : undefined;
  }
  if (typeof raw === "object") {
    const value = (raw as Record<string, unknown>)[normalized];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function deleteLegacySourceIdEntry(session: ContractSession, key: string, expectedDocId?: string) {
  const legacy = session.meta.get(sourceIdMapKey);
  if (legacy instanceof Y.Map) {
    if (expectedDocId === undefined || legacy.get(key) === expectedDocId) legacy.delete(key);
  } else if (legacy && typeof legacy === "object") {
    const obj = legacy as Record<string, unknown>;
    if (Object.hasOwn(obj, key) && (expectedDocId === undefined || obj[key] === expectedDocId)) {
      const next = { ...obj };
      delete next[key];
      session.meta.set(sourceIdMapKey, next);
    }
  }
}

/** Validates that a source_id is not already mapped to a different active page before any mutation occurs. */
export function validateSourceIdAvailable(
  session: ContractSession,
  sourceId: string,
  allowedDocId?: string,
  activePagesCache?: Map<string, Y.Map<any>>,
): string {
  const normalized = normalizeSourceId(sourceId);
  const existingDocId = lookupSourceIdOwner(session, normalized);
  if (existingDocId && existingDocId !== allowedDocId) {
    const activePages = activePagesCache ?? activePageMap(session);
    if (activePages.has(existingDocId)) {
      invalid(`Source ID "${normalized}" is already mapped to active page "${existingDocId}".`);
    }
  }
  return normalized;
}

export function recordSourceId(
  session: ContractSession,
  sourceId: string,
  docId: string,
  pageIndex?: { activePages: Map<string, Y.Map<any>>; byId: Map<string, Y.Map<any>> },
): string {
  const normalized = validateSourceIdAvailable(session, sourceId, docId, pageIndex?.activePages);
  const existingDocId = lookupSourceIdOwner(session, normalized);
  if (existingDocId && existingDocId !== docId) {
    const staleEntry = pageIndex
      ? pageIndex.byId.get(existingDocId)
      : session.pages().find((p) => p.get("id") === existingDocId);
    if (staleEntry && staleEntry.get(sourceIdProp) === normalized) staleEntry.delete(sourceIdProp);
  }
  const entry = pageIndex?.byId.get(docId) ?? session.entry(docId, true);
  const previousSource = entry.get(sourceIdProp);
  if (typeof previousSource === "string" && previousSource !== normalized) {
    if (session.meta.get(sourceIdEntryKey(previousSource)) === docId) {
      session.meta.delete(sourceIdEntryKey(previousSource));
    }
    deleteLegacySourceIdEntry(session, previousSource, docId);
  }
  // Store each mapping as a flat key on the existing root meta Y.Map so concurrent first imports
  // never race on creating a competing nested Y.Map under the same key.
  session.meta.set(sourceIdEntryKey(normalized), docId);
  deleteLegacySourceIdEntry(session, normalized);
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
  if (!explicitSource) {
    // Prefer direct AFFiNE page identity (active or trashed) over source_id map lookups
    // so an explicit { id: pageId } always binds to that AFFiNE page even if a Notion source_id collides.
    let directDocId = raw.trim();
    try {
      const ref = session.ref(directDocId);
      if (ref.kind === "page") directDocId = ref.docId;
    } catch {
      // Not an AFFiNE ref; fall through to source_id map below.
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
  const mappedDocId = map[normalized] ?? map[raw.trim()];
  if (mappedDocId && activePages.has(mappedDocId)) {
    return { kind: "resolved", id: mappedDocId, source_id: normalized, via_map: true };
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

export function warnDualRelationNotSynced(column: Column, warnings: Warning[]) {
  const dualName = column.data?.dualPropertyName;
  if (!dualName) return;
  const target = column.data?.relationTarget ? ` on target database "${column.data.relationTarget}"` : "";
  const message = `Property "${column.name}" pairs with "${dualName}"${target}, which is not automatically updated; edit "${dualName}" separately if needed.`;
  if (!warnings.some((w) => w.code === "dual_relation_not_synced" && w.message === message)) {
    warnings.push({ code: "dual_relation_not_synced", message });
  }
}

function relationSlotIdentityKey(slot: RelationSlot): string {
  if (slot.kind === "resolved") {
    return !slot.direct_doc_id && slot.source_id ? `source:${slot.source_id}` : `direct:${slot.id}`;
  }
  return slot.direct_doc_id ? `direct:${slot.source_id}` : `source:${slot.source_id}`;
}

export function dedupeSlots(slots: RelationSlot[]): RelationSlot[] {
  const seen = new Set<string>();
  const out: RelationSlot[] = [];
  for (const slot of slots) {
    const key = relationSlotIdentityKey(slot);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(slot);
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
) {
  const uniqueSlots = dedupeSlots(slots);
  let row = cells.get(rowId);
  if (!(row instanceof Y.Map)) {
    row = new Y.Map();
    cells.set(rowId, row);
  }
  const resolvedIds = [
    ...new Set(
      uniqueSlots
        .filter((slot): slot is Extract<RelationSlot, { kind: "resolved" }> => slot.kind === "resolved")
        .map((slot) => slot.id),
    ),
  ];
  const resolved = resolvedIds.map((id) => ({ id }));
  const deltas = relationDeltas(resolvedIds);
  const cell = new Y.Map<any>();
  cell.set("columnId", column.id);
  row.set(column.id, cell);
  const text = new Y.Text();
  cell.set("value", text);
  if (deltas.length) text.applyDelta(deltas);
  cell.set("contractValue", resolved);
  cell.set("contractNativeValue", deltas);
  if (uniqueSlots.length) cell.set(pendingRelationsKey, uniqueSlots);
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

export async function repairDatabaseRelations(
  session: ContractSession,
  db: { ref: { docId: string; blockId: string }; loaded: { blocks: Y.Map<any> }; block: Y.Map<any> },
  onlyRowIds?: Set<string>,
) {
  const columns = columnsOf(db.block).filter((c) => columnType(c) === "relation");
  const cells = db.block.get("prop:cells") as Y.Map<any>;
  const { activePages, byId: pagesById } = indexWorkspacePages(session);
  const fullMap = readSourceIdMap(session);
  const warnings: Warning[] = [];
  let docChanged = false;
  let repairedRows = 0;
  let resolvedLinks = 0;
  const remainingMissing: Array<{ row_id: string; property: string; source_id: string }> = [];

  const resolveCache: RelationResolveCache = { activePages, allPageIds: new Set(pagesById.keys()), sourceMap: fullMap };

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
    for (const col of columns) {
      let slots = readPendingSlots(cells, rowId, col.id);
      if (!slots) {
        const live = decodeLiveRelationIds(cells, rowId, col);
        if (!live.ok || !live.ids.length) continue;
        if (live.ids.every((id) => activePages.has(id))) continue;
        slots = live.ids.map((id) => ({ kind: "resolved" as const, id, direct_doc_id: true }));
      } else if (slots.every(slotUpToDate)) {
        continue;
      }
      if (cellHasNativeEdits(cells, rowId, col.id)) {
        warnings.push({
          code: "relation_repair_conflict",
          message: `Skipped relation repair on property "${col.name}" of row "${rowLabel}" because the cell was edited natively in AFFiNE; preserved user edits.`,
        });
        continue;
      }
      let cellChanged = false;
      const mappedSlots: RelationSlot[] = slots.map((slot) => {
        if (slot.kind === "resolved") {
          // Preserve original link identity: source_id links track the current active workspace mapping,
          // while direct AFFiNE links stay bound to their original doc ID.
          if (!slot.direct_doc_id && slot.source_id) {
            const reResolved = resolveRelationTarget(session, { source_id: slot.source_id }, resolveCache);
            if (reResolved.kind === "resolved") {
              if (reResolved.id === slot.id) return slot;
              cellChanged = true;
              resolvedLinks++;
              return { kind: "resolved", id: reResolved.id, source_id: slot.source_id };
            }
            if (activePages.has(slot.id)) return slot;
            cellChanged = true;
            remainingMissing.push({ row_id: rowLabel, property: col.name, source_id: slot.source_id });
            warnings.push({
              code: "relation_target_missing",
              message: `Property "${col.name}" on row "${rowLabel}" previously linked to trashed or missing target "${slot.source_id}"; link was deferred until an active target is available.`,
            });
            return { kind: "pending", source_id: slot.source_id };
          }
          if (activePages.has(slot.id)) return slot;
          cellChanged = true;
          remainingMissing.push({ row_id: rowLabel, property: col.name, source_id: slot.id });
          warnings.push({
            code: "relation_target_missing",
            message: `Property "${col.name}" on row "${rowLabel}" previously linked to trashed or missing target "${slot.id}"; link was deferred until an active target is available.`,
          });
          return { kind: "pending", source_id: slot.id, direct_doc_id: true };
        }
        // Pending slot: only match direct AFFiNE doc IDs when explicitly downgraded from a direct AFFiNE link.
        if (slot.direct_doc_id) {
          if (activePages.has(slot.source_id)) {
            cellChanged = true;
            resolvedLinks++;
            return { kind: "resolved", id: slot.source_id, direct_doc_id: true };
          }
        } else {
          const resolved = resolveRelationTarget(session, { source_id: slot.source_id }, resolveCache);
          if (resolved.kind === "resolved") {
            cellChanged = true;
            resolvedLinks++;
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
      if (cellChanged) {
        writeRelationCell(cells, rowId, col, nextSlots);
        rowChanged = true;
        docChanged = true;
      }
    }
    if (rowChanged) repairedRows++;
  }
  return { repairedRows, resolvedLinks, remainingMissing, docChanged, warnings };
}
