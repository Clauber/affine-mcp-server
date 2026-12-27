import { isDeepStrictEqual as same } from "node:util";
import * as Y from "yjs";
import { columnsOf, yValue } from "./schema.js";
import { columnType, optionsFor, propertyCodecs, plain, type Column } from "./properties.js";
import {
  asNativeFilterGroup,
  compileFilter,
  compileSorts,
  contractFilterMatchesNative,
  decodeNativeFilter,
  decodeNativeSorts,
} from "./filters.js";
import { invalid, missing, type Warning } from "./errors.js";
import type { ContractSession } from "../affine/contractSession.js";

function effectiveFilter(raw: any, columns?: Column[]) {
  if (!columns) return raw.contractFilter ?? null;
  const storedNative = plain(raw.filter);
  if (contractFilterMatchesNative(raw.contractFilter, storedNative, columns)) {
    return raw.contractFilter;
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

function asArray(value: any): any[] {
  return Array.isArray(value) ? value : [];
}

function dedupeByKey<T extends { key?: any }>(entries: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.key !== "string" || seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

function dedupeStrings(values: any[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Returns AFFiNE 0.27.5's exact default group key order (matching Object.keys(Object.fromEntries(defaultKeys))). */
export function defaultGroupKeys(col?: Column): string[] {
  const type = col ? columnType(col) : undefined;
  if (!col || !type) return [];
  if (type === "checkbox") return ["true", "false"];
  if (!propertyCodecs[type]?.acceptsOptions) return [];
  const raw = ["Ungroups", ...optionsFor(col).map((o) => o.id)];
  return Object.keys(Object.fromEntries(raw.map((k) => [k, true])));
}

export function isDefaultGroupOrder(entries: any[], col?: Column): boolean {
  if (entries.length > 0 && entries.every((entry) => entry?.hide === true)) return true;
  const defaults = defaultGroupKeys(col);
  if (!defaults.length || entries.length !== defaults.length) return false;
  return entries.every((entry, i) => entry?.key === defaults[i]);
}

export function liveOptionGroupEntries(rawEntries: any, col?: Column): any[] {
  const entries = dedupeByKey(asArray(rawEntries));
  const type = col ? columnType(col) : undefined;
  if (!col || !type || !propertyCodecs[type]?.acceptsOptions) return entries;
  const validIds = new Set(optionsFor(col).map((o) => o.id));
  return entries.filter((entry) => entry.key === "Ungroups" || validIds.has(entry.key));
}

export function hasExplicitManualOrder(rawContractOrder: any, liveEntries: any[], col?: Column): boolean {
  if (!Array.isArray(rawContractOrder) || rawContractOrder.length === 0 || liveEntries.length === 0) return false;
  const type = col ? columnType(col) : undefined;
  if (!col || !type || !propertyCodecs[type]?.acceptsOptions) return false;
  const validIds = new Set(optionsFor(col).map((o) => o.id));
  const expectedKeys = dedupeStrings(rawContractOrder).filter((k) => k === "Ungroups" || validIds.has(k));
  if (expectedKeys.length === 0) return false;
  return same(
    liveEntries.map((e: any) => e.key),
    expectedKeys,
  );
}

function decodeGroupBy(raw: any, columns?: Column[]) {
  if (!raw.groupBy) return null;
  const colId = raw.groupBy.columnId;
  const hideEmpty = raw.groupBy.hideEmpty ?? true;
  const desc = raw.groupBy.sort?.desc === true;
  const col = columns?.find((c) => c.id === colId);
  const type = col ? columnType(col) : undefined;
  const isOptionCol = Boolean(type && propertyCodecs[type]?.acceptsOptions);
  const opts = col ? optionsFor(col) : [];
  const liveProps = isOptionCol ? liveOptionGroupEntries(raw.groupProperties, col) : [];
  const explicitManual = isOptionCol && hasExplicitManualOrder(raw.contractGroupOrder, liveProps, col);
  const sort = desc
    ? "descending"
    : isOptionCol && liveProps.length > 0 && (explicitManual || !isDefaultGroupOrder(liveProps, col))
      ? "manual"
      : "ascending";
  const order =
    sort === "manual"
      ? liveProps.map((entry: any) => {
          const key = entry?.key;
          if (key === "Ungroups") return null;
          if (type === "people") return opts.find((o) => o.id === key)!.id;
          return opts.find((o) => o.id === key)!.name;
        })
      : undefined;
  return {
    property: colId,
    hide_empty: hideEmpty,
    sort,
    ...(order ? { order } : {}),
  };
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
    group_by: decodeGroupBy(raw, columns),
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
    filter: asNativeFilterGroup(filter.native()),
    sort: sorts.native(),
    groupBy: group
      ? { type: "groupBy", columnId: group.column.id, name: group.column.type, sort: { desc: group.desc }, hideEmpty: group.hideEmpty }
      : null,
    // AFFiNE KanbanSingleView maps groupProperties with no fallback; a missing list hides the database.
    // Manual group order uses AFFiNE's native groupProperties key sequence.
    groupProperties: group?.groupProperties ?? [],
    contractGroupOrder: group?.contractGroupOrder ?? null,
    header: { titleColumn: columns.find((c) => columnType(c) === "title")?.id ?? null, iconColumn: "type" },
    contractFilter: input.filter ?? null,
    contractSorts: input.sorts ?? [],
  };
  return yValue(raw) as Y.Map<any>;
}

function hasGroupState(entry: any) {
  return entry?.hide === true || (Array.isArray(entry?.manuallyCardSort) && entry.manuallyCardSort.length > 0);
}

/** Merges requested manual groupProperties order with existing entries so hidden groups and manual card sort survive. */
export function mergeGroupProperties(existing: any = [], requested: any = []) {
  const existingList = dedupeByKey(asArray(existing));
  const requestedList = dedupeByKey(asArray(requested));
  const byKey = new Map<string, any>();
  for (const entry of existingList) byKey.set(entry.key, entry);
  const merged: any[] = [];
  const seen = new Set<string>();
  for (const entry of requestedList) {
    const prior = byKey.get(entry.key);
    merged.push(prior ? { ...prior } : entry);
    seen.add(entry.key);
  }
  for (const entry of existingList) {
    if (!seen.has(entry.key) && hasGroupState(entry)) {
      merged.push({ ...entry });
    }
  }
  return merged;
}

/** Resets manual group ordering when switching to ascending/descending sort while preserving hidden groups and card sort in AFFiNE's default order. */
export function resetGroupPropertiesOrder(existing: any = [], columns: Column[] = [], columnId?: string) {
  const col = columns.find((c) => c.id === columnId);
  const defaults = defaultGroupKeys(col);
  const validKeys = defaults.length ? new Set(defaults) : null;
  const retained = dedupeByKey(asArray(existing))
    .filter((entry) => hasGroupState(entry) && (!validKeys || validKeys.has(entry.key)))
    .map((e) => ({ ...e }));
  if (retained.length === 0) return [];
  if (!defaults.length) return retained;
  // When every retained entry is hidden (hide: true), AFFiNE's sortByManually puts only hidden
  // buckets ahead of default keys, so visible buckets stay in exact default order (both ascending
  // and descending) without padding groupProperties (matching native changeGroupHide and W44).
  if (retained.every((entry) => entry.hide === true)) return retained;
  const byKey = new Map(retained.map((entry) => [entry.key, entry]));
  return defaults.map((key) => byKey.get(key) ?? { key, hide: false, manuallyCardSort: [] });
}

// group_by is a property name or ID, or {property, hide_empty?, sort?: "ascending" | "descending" | "manual", order?: Array<string | null>}.
// Empty groups stay hidden unless hide_empty is false, as in AFFiNE when the flag is absent.
function groupByOf(columns: Column[], input: any) {
  if (input == null) return null;
  const spec = typeof input === "string" ? { property: input } : input;
  if (typeof spec !== "object" || Array.isArray(spec))
    invalid("group_by must be a property or {property, hide_empty, sort, order}.");
  const key = spec.property ?? spec.property_id;
  const column = columns.find((c) => c.id === key || c.name === key);
  if (!column) invalid(`Unknown view property "${key}".`);
  if (spec.hide_empty !== undefined && typeof spec.hide_empty !== "boolean") invalid("group_by.hide_empty must be a boolean.");
  if (spec.sort !== undefined && !["ascending", "descending", "manual"].includes(spec.sort))
    invalid("group_by.sort must be ascending, descending, or manual.");
  const type = columnType(column);
  const isOptionCol = Boolean(type && propertyCodecs[type]?.acceptsOptions);
  const opts = optionsFor(column);
  if (!isOptionCol && (spec.sort === "manual" || spec.order !== undefined)) {
    invalid(`Manual group_by ordering is only supported on select, status, multi_select, and people properties (not "${type ?? column.type}").`);
  }
  let groupProperties: Array<{ key: string; hide: boolean; manuallyCardSort: string[] }> = [];
  if (spec.order !== undefined) {
    if (!Array.isArray(spec.order) || spec.order.length === 0) invalid("group_by.order must be a non-empty array.");
    if (spec.sort !== undefined && spec.sort !== "manual")
      invalid('group_by.order requires sort: "manual" (or omit sort).');
    const seen = new Set<string>();
    groupProperties = spec.order.map((item: any) => {
      let groupKey: string;
      if (item === null) {
        groupKey = "Ungroups";
      } else if (typeof item === "string") {
        const match =
          type === "people"
            ? (opts.find((o) => o.id === item) ?? opts.find((o) => o.name === item))
            : (opts.find((o) => o.name === item) ?? opts.find((o) => o.id === item));
        if (!match) invalid(`Unknown option "${item}" in group_by.order on "${column.name}".`);
        groupKey = match.id;
      } else {
        invalid(`group_by.order entries must be strings or null.`);
      }
      if (seen.has(groupKey)) invalid(`Duplicate entry "${String(item)}" in group_by.order.`);
      seen.add(groupKey);
      return { key: groupKey, hide: false, manuallyCardSort: [] };
    });
  } else if (spec.sort === "manual") {
    groupProperties = [
      ...opts.map((o) => ({ key: o.id, hide: false, manuallyCardSort: [] })),
      { key: "Ungroups", hide: false, manuallyCardSort: [] },
    ];
  }
  return {
    column,
    hideEmpty: spec.hide_empty ?? true,
    desc: spec.sort === "descending",
    groupProperties,
    contractGroupOrder: groupProperties.length > 0 ? groupProperties.map((g) => g.key) : null,
  };
}
