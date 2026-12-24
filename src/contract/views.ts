import * as Y from "yjs";
import { columnsOf, yValue } from "./schema.js";
import { columnType, propertyCodecs, plain, type Column } from "./properties.js";
import { compileFilter, compileSorts } from "./filters.js";
import { invalid, missing } from "./errors.js";
import type { ContractSession } from "../affine/contractSession.js";
export function viewResult(s: ContractSession, docId: string, blockId: string, v: any) {
  const raw = plain(v),
    ref = s.format({ kind: "view", docId, blockId, viewId: raw.id });
  return {
    ...ref,
    view_id: ref.id,
    name: raw.name,
    type: raw.mode === "kanban" ? "board" : raw.mode,
    filter: raw.contractFilter ?? null,
    sorts: raw.contractSorts ?? [],
    group_by: raw.contractGroupBy ?? raw.groupBy?.columnId ?? null,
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
  return order.map((c) => {
    const prior = current.find((x) => x?.id === c.id);
    return { ...(prior ?? { id: c.id, width: 200 }), hide: listed.find((l) => l.column === c)?.hide ?? prior?.hide ?? false };
  });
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
export function buildView(block: Y.Map<any>, input: any, id: string = crypto.randomUUID()) {
  if (!["table", "board"].includes(input.type)) invalid("AFFiNE 0.27.4 supports table and board views only.");
  const columns = columnsOf(block);
  const filter = compileFilter(input.filter, columns);
  const sorts = compileSorts(input.sorts, columns);
  const property = (key: string) => {
    const c = columns.find((c) => c.id === key || c.name === key);
    if (!c) invalid(`Unknown view property "${key}".`);
    return c;
  };
  const viewColumns = orderViewColumns(columns, input.properties);
  const group = input.group_by
    ? typeof input.group_by === "string"
      ? property(input.group_by)
      : property(input.group_by.property ?? input.group_by.property_id)
    : null;
  if (input.type === "board" && (!group || !propertyCodecs[columnType(group)!]?.acceptsOptions))
    invalid("Board views require a select or multi_select group_by.");
  const raw = {
    id,
    name: input.name,
    mode: input.type === "board" ? "kanban" : "table",
    columns: viewColumns,
    filter: filter.native(),
    sort: sorts.native(),
    groupBy: group ? { columnId: group.id, name: group.type, type: "groupBy" } : null,
    header: { titleColumn: columns.find((c) => columnType(c) === "title")?.id ?? null, iconColumn: "type" },
    contractFilter: input.filter ?? null,
    contractSorts: input.sorts ?? [],
    contractGroupBy: input.group_by ?? null,
  };
  return yValue(raw) as Y.Map<any>;
}
