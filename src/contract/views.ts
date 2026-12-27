import { isDeepStrictEqual as same } from "node:util";
import * as Y from "yjs";
import { columnsOf, yValue } from "./schema.js";
import { columnType, propertyCodecs, plain, type Column } from "./properties.js";
import { compileFilter, compileSorts, decodeNativeFilter, decodeNativeSorts } from "./filters.js";
import { invalid, missing, type Warning } from "./errors.js";
import type { ContractSession } from "../affine/contractSession.js";

function effectiveFilter(raw: any, columns?: Column[]) {
  if (!columns) return raw.contractFilter ?? null;
  const storedNative = plain(raw.filter);
  if (raw.contractFilter !== undefined && raw.contractFilter !== null) {
    try {
      const compiled = compileFilter(raw.contractFilter, columns);
      if (same(storedNative, compiled.native())) return raw.contractFilter;
    } catch {
      // Schema changed or contractFilter is stale; decode the live native filter instead.
    }
  }
  return decodeNativeFilter(storedNative, columns);
}

function effectiveSorts(raw: any, columns?: Column[]) {
  if (!columns) return raw.contractSorts ?? [];
  const storedNative = plain(raw.sort);
  if (Array.isArray(raw.contractSorts)) {
    try {
      if (same(storedNative, compileSorts(raw.contractSorts, columns).native())) return raw.contractSorts;
    } catch {
      // Fall through to native sort decoding.
    }
  }
  return decodeNativeSorts(storedNative, columns);
}

export function viewResult(s: ContractSession, docId: string, blockId: string, v: any, block?: Y.Map<any>) {
  const raw = plain(v),
    ref = s.format({ kind: "view", docId, blockId, viewId: raw.id }),
    columns = block ? columnsOf(block) : undefined;
  return {
    ...ref,
    view_id: ref.id,
    name: raw.name,
    type: raw.mode === "kanban" ? "board" : raw.mode,
    filter: effectiveFilter(raw, columns),
    sorts: effectiveSorts(raw, columns),
    group_by: raw.groupBy
      ? { property: raw.groupBy.columnId, hide_empty: raw.groupBy.hideEmpty ?? true, sort: raw.groupBy.sort?.desc ? "descending" : "ascending" }
      : null,
    properties: (raw.columns ?? []).map((c: any) => ({ property_id: c.id, visible: !(c.hide ?? false) })),
  };
}
export async function findView(s: ContractSession, input: string) {
  const ref = s.ref(input);
  if (ref.kind !== "view") invalid("Expected docId:blockId:viewId.");
  const db = await s.database(input),
    views = db.block.get("prop:views") as Y.Array<any>;
  const view = views?.toArray().find((v) => (v instanceof Y.Map ? v.get("id") : v.id) === ref.viewId);
  if (!view) missing("View not found.");
  return { ...db, ref, views, view };
}
// A view's column entries: listed properties first in list order, the rest in schema order.
// Entries keep their current fields; an unlisted column keeps its current visibility.
export function orderViewColumns(columns: Column[], requested?: any[], current: any[] = []) {
  if (requested !== undefined && !Array.isArray(requested)) invalid("properties must be a list.");
  const listed = (requested ?? []).map((p: any) => {
    const column = columns.find((c) => c.id === p?.property_id || c.name === p?.property_id);
    if (!column) invalid(`Unknown view property "${p?.property_id}".`);
    if (p.visible === false && columnType(column) === "title")
      invalid(`The title property "${column.name}" cannot be hidden.`);
    return { column, hide: p.visible === false };
  });
  if (new Set(listed.map((l) => l.column.id)).size !== listed.length) invalid("A view property is listed twice.");
  const order = [...listed.map((l) => l.column), ...columns.filter((c) => !listed.some((l) => l.column === c))];
  const entries = order.map((c) => {
    const prior = current.find((x) => x?.id === c.id);
    return { ...(prior ?? { id: c.id, width: 200 }), hide: listed.find((l) => l.column === c)?.hide ?? prior?.hide ?? false };
  });
  // AFFiNE keeps a {id: "title"} stand-in entry while no column is the title; only promotion removes it.
  current.forEach((entry, at) => {
    if (entry?.id === "title" && !columns.some((c) => c.id === "title")) entries.splice(at, 0, entry);
  });
  return entries;
}
export function setTitleColumn(views: Y.Array<any> | undefined, titleColumnId: string) {
  for (const view of views?.toArray() ?? []) {
    if (!(view instanceof Y.Map)) continue;
    const header = view.get("header");
    if (header instanceof Y.Map) {
      if (header.get("titleColumn") !== titleColumnId) header.set("titleColumn", titleColumnId);
    } else if (plain(header)?.titleColumn !== titleColumnId)
      view.set("header", { iconColumn: "type", ...(plain(header) ?? {}), titleColumn: titleColumnId });
  }
}
export function buildView(block: Y.Map<any>, input: any, id: string = crypto.randomUUID(), warnings: Warning[] = []) {
  if (!["table", "board"].includes(input.type)) invalid("AFFiNE supports table and board views only.");
  const columns = columnsOf(block);
  const filter = compileFilter(input.filter, columns);
  for (const property of filter.nonNativeProperties) {
    warnings.push({
      code: "view_filter_not_native",
      message: `View filter on relation property "${property}" applies in affine_query_data_source, but AFFiNE cannot evaluate relation filters natively in the UI.`,
    });
  }
  const sorts = compileSorts(input.sorts, columns);
  const viewColumns = orderViewColumns(columns, input.properties);
  const group = groupByOf(columns, input.group_by);
  if (input.type === "board" && (!group || !propertyCodecs[columnType(group.column)!]?.acceptsOptions))
    invalid("Board views require a select or multi_select group_by.");
  const raw = {
    id,
    name: input.name,
    mode: input.type === "board" ? "kanban" : "table",
    columns: viewColumns,
    filter: filter.native(),
    sort: sorts.native(),
    groupBy: group
      ? { type: "groupBy", columnId: group.column.id, name: group.column.type, sort: { desc: group.desc }, hideEmpty: group.hideEmpty }
      : null,
    // AFFiNE KanbanSingleView maps groupProperties with no fallback; a missing list hides the database.
    groupProperties: [],
    header: { titleColumn: columns.find((c) => columnType(c) === "title")?.id ?? null, iconColumn: "type" },
    contractFilter: input.filter ?? null,
    contractSorts: input.sorts ?? [],
  };
  return yValue(raw) as Y.Map<any>;
}
// group_by is a property name or ID, or {property, hide_empty?, sort?: "ascending" | "descending"}.
// Empty groups stay hidden unless hide_empty is false, as in AFFiNE when the flag is absent.
function groupByOf(columns: Column[], input: any) {
  if (input == null) return null;
  const spec = typeof input === "string" ? { property: input } : input;
  if (typeof spec !== "object" || Array.isArray(spec)) invalid("group_by must be a property or {property, hide_empty, sort}.");
  const key = spec.property ?? spec.property_id;
  const column = columns.find((c) => c.id === key || c.name === key);
  if (!column) invalid(`Unknown view property "${key}".`);
  if (spec.hide_empty !== undefined && typeof spec.hide_empty !== "boolean") invalid("group_by.hide_empty must be a boolean.");
  if (spec.sort !== undefined && !["ascending", "descending"].includes(spec.sort))
    invalid("group_by.sort must be ascending or descending.");
  return { column, hideEmpty: spec.hide_empty ?? true, desc: spec.sort === "descending" };
}
