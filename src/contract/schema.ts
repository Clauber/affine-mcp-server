import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { invalid } from "./errors.js";
import {
  propertyCodecs,
  columnType,
  optionsFor,
  plain,
  type Column,
  type ContractPropertyType,
  type ContractSchema,
} from "./properties.js";
export const yValue = (value: any): any =>
  Array.isArray(value)
    ? Y.Array.from(value.map(yValue))
    : value !== null && typeof value === "object" && !(value instanceof Y.AbstractType)
      ? new Y.Map(Object.entries(value).map(([k, v]) => [k, yValue(v)]))
      : value;
export const columnsOf = (block: Y.Map<any>): Column[] =>
  (plain(block.get("prop:columns")) ?? []).map((c: any) => ({ ...c, data: c.data ?? {} }));
export function schemaOf(block: Y.Map<any>): ContractSchema {
  return Object.fromEntries(
    columnsOf(block).map((c) => {
      const type = columnType(c);
      return [
        c.name,
        { id: c.id, type: type ?? c.type, ...(type ? propertyCodecs[type].schema(c) : { read_only: true }) },
      ];
    }),
  );
}
export function columnFromInput(name: string, spec: any, existing?: Column): Column {
  const type = (spec.type ?? (existing && columnType(existing))) as ContractPropertyType;
  if (!Object.hasOwn(propertyCodecs, type)) invalid(`Unsupported property type "${type}".`);
  if (type === "formula" || type === "rollup") invalid(`AFFiNE has no ${type} engine.`);
  if (existing && type !== columnType(existing)) invalid(`Property "${name}" cannot change type.`);
  const codec = propertyCodecs[type];
  const data: Record<string, any> = {
    ...(codec.affineType === "number" ? { decimal: 0, format: "number" } : {}),
    ...(existing?.data ?? {}),
    ...(codec.contractType ? { contractType: type } : {}),
  };
  if (spec.options !== undefined) {
    if (!codec.acceptsOptions || !Array.isArray(spec.options))
      invalid(`Property "${name}" does not accept these options.`);
    const old = existing ? optionsFor(existing) : [];
    data.options = spec.options.map((o: any) => {
      const name = typeof o === "string" ? o : (o.name ?? o.value);
      if (typeof name !== "string" || !name) invalid("An option name is required.");
      const kept = old.find((x) => x.id === o.id) ?? old.find((x) => x.name === name);
      if (o.id && existing && !old.some((x) => x.id === o.id)) invalid(`Unknown option ID "${o.id}".`);
      return {
        id: kept?.id ?? o.id ?? randomUUID(),
        value: name,
        color: o.color ?? kept?.color ?? "var(--affine-tag-blue)",
      };
    });
    if (new Set(data.options.map((o: any) => o.value)).size !== data.options.length) invalid("Duplicate option names.");
  }
  if (codec.acceptsOptions) data.options ??= [];
  const target = spec.relation_target ?? spec.relation?.data_source_id ?? spec.relation?.database_id;
  if (target) data.relationTarget = target;
  if (type === "relation" && !data.relationTarget) invalid(`Property "${name}" requires a relation target.`);
  return { ...existing, id: existing?.id ?? randomUUID(), name: spec.name ?? name, type: codec.affineType, data };
}
export function validateColumns(columns: Column[]) {
  if (columns.filter((c) => columnType(c) === "title").length !== 1)
    invalid("A database must have exactly one title property.");
  if (new Set(columns.map((c) => c.name)).size !== columns.length) invalid("Duplicate property names.");
}
