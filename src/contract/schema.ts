import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { invalid, type Warning } from "./errors.js";
import { affineOptionColor, defaultOptionColor } from "./colors.js";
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
export function columnFromInput(name: string, spec: any, existing?: Column, warnings: Warning[] = []): Column {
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
    const old = existing ? optionsFor(existing) : [],
      stored = existing ? (plain(existing.data.options) ?? []) : [],
      property = spec.name ?? name;
    data.options = spec.options.map((o: any) => {
      const label = typeof o === "string" ? o : (o.name ?? o.value);
      if (typeof label !== "string" || !label) invalid("An option name is required.");
      if (o.id === "Ungroups") invalid('Option id "Ungroups" is reserved by AFFiNE.');
      const kept = old.find((x) => x.id === o.id) ?? old.find((x) => x.name === label);
      if (o.id && existing && !old.some((x) => x.id === o.id)) invalid(`Unknown option ID "${o.id}".`);
      let color = stored.find((x: any) => x.id === kept?.id)?.color ?? defaultOptionColor;
      if (o.color !== undefined) {
        const mapped = affineOptionColor(o.color);
        color = mapped.color;
        if (mapped.fallback)
          warnings.push({
            code: "color_fallback",
            message: `Option "${label}" of property "${property}" has Notion color ${o.color}, which AFFiNE cannot show. It is stored as ${mapped.fallback}.`,
          });
      }
      return { id: kept?.id ?? o.id ?? randomUUID(), value: label, color };
    });
    if (new Set(data.options.map((o: any) => o.value)).size !== data.options.length) invalid("Duplicate option names.");
    if (new Set(data.options.map((o: any) => o.id)).size !== data.options.length) invalid("Duplicate option IDs.");
  }
  if (codec.acceptsOptions) data.options ??= [];
  const target = spec.relation_target ?? spec.relation?.data_source_id ?? spec.relation?.database_id;
  if (target) data.relationTarget = target;
  const dualName = spec.dual_property_name ?? spec.relation?.dual_property_name ?? spec.relation?.synced_property_name;
  if (typeof dualName === "string" && dualName.trim()) data.dualPropertyName = dualName.trim();
  if (type === "relation" && !data.relationTarget) invalid(`Property "${name}" requires a relation target.`);
  if (!existing && type === "relation") {
    warnings.push({
      code: "relation_not_native",
      message: `Property "${spec.name ?? name}" is stored as ordered page links in a rich-text column because AFFiNE has no native relation column; links do not auto-sync.`,
    });
  }
  return {
    ...existing,
    id: existing?.id ?? randomUUID(),
    name: spec.name ?? name,
    type: existing?.type ?? codec.affineType,
    data,
  };
}
// requireTitle is false only for a database the old tools left without a title column.
export function validateColumns(columns: Column[], requireTitle = true) {
  const titles = columns.filter((c) => columnType(c) === "title").length;
  if (titles > 1 || (requireTitle && titles !== 1)) invalid("A database must have exactly one title property.");
  if (new Set(columns.map((c) => c.name)).size !== columns.length) invalid("Duplicate property names.");
}
