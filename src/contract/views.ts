import * as Y from "yjs";
import { columnsOf, yValue } from "./schema.js";
import { columnType, propertyCodecs, plain } from "./properties.js";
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
  for (const p of input.properties ?? []) property(p.property_id);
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
    columns: columns.map((c) => ({
      id: c.id,
      width: 200,
      hide: input.properties?.find((p: any) => p.property_id === c.id || p.property_id === c.name)?.visible === false,
    })),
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
