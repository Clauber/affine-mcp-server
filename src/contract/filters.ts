import { invalid } from "./errors.js";
import { propertyCodecs, type ContractPropertyType, columnType, inputValue, type Column } from "./properties.js";
export type Filter = {
  and?: Filter[];
  or?: Filter[];
  property?: string;
  [key: string]: any;
};
const predicates: Record<string, (a: any, b: any) => boolean> = {
  equals: (a, b) => a === b,
  does_not_equal: (a, b) => a !== b,
  contains: (a, b) =>
    Array.isArray(a) ? a.some((x) => (x?.id ?? x?.name ?? x) === b) : String(a ?? "").includes(String(b)),
  does_not_contain: (a, b) => !predicates.contains(a, b),
  starts_with: (a, b) => String(a ?? "").startsWith(b),
  ends_with: (a, b) => String(a ?? "").endsWith(b),
  is_empty: (a) => a == null || a === "" || (Array.isArray(a) && a.length === 0),
  is_not_empty: (a) => !predicates.is_empty(a, null),
  before: (a, b) => a < b,
  after: (a, b) => a > b,
  on_or_before: (a, b) => a <= b,
  on_or_after: (a, b) => a >= b,
  greater_than: (a, b) => a > b,
  less_than: (a, b) => a < b,
  greater_than_or_equal_to: (a, b) => a >= b,
  less_than_or_equal_to: (a, b) => a <= b,
};
export type CompiledFilter = {
  test: (properties: Record<string, any>) => boolean;
  native: () => any;
};
function comparable(value: any, type: string): any {
  return propertyCodecs[type as ContractPropertyType].compare(inputValue(value, type));
}
export function compileFilter(filter: Filter | undefined, columns: Column[], depth = 0): CompiledFilter {
  if (!filter) return { test: () => true, native: () => ({ type: "group", op: "and", conditions: [] }) };
  if (typeof filter !== "object" || Array.isArray(filter)) invalid("Filter must be an object.");
  if (filter.and || filter.or) {
    if (depth >= 2 || (filter.and && filter.or)) invalid("Filter groups support two nesting levels.");
    const parts = filter.and ?? filter.or;
    if (!Array.isArray(parts)) invalid("Filter group requires an array.");
    const compiled = parts.map((part) => compileFilter(part, columns, depth + 1));
    const conjunction = !!filter.and;
    return {
      test: (properties) =>
        conjunction ? compiled.every((part) => part.test(properties)) : compiled.some((part) => part.test(properties)),
      native: () => ({
        type: "group",
        op: conjunction ? "and" : "or",
        conditions: compiled.map((part) => part.native()),
      }),
    };
  }
  const column = columns.find((c) => c.id === filter.property || c.name === filter.property);
  if (!column) invalid(`Unknown filter property "${filter.property}".`);
  const type = columnType(column);
  const condition = filter[type ?? ""];
  if (
    !type ||
    !condition ||
    typeof condition !== "object" ||
    Array.isArray(condition) ||
    Object.keys(condition).length !== 1 ||
    !Object.hasOwn(predicates, Object.keys(condition)[0])
  )
    invalid(`Unsupported filter on "${column.name}".`);
  const [op, want] = Object.entries(condition)[0];
  const codec = propertyCodecs[type];
  const operand = codec.operand(want);
  const native = codec.filter(op, want, column);
  return {
    test: (properties) => predicates[op](comparable(properties[column.name], type), operand),
    native: () => native,
  };
}
type SortableRow = { properties: Record<string, any>; [key: string]: any };
export function compileSorts(sorts: any[] = [], columns: Column[]) {
  const compiled = sorts.map((sort) => {
    if (!["ascending", "descending"].includes(sort.direction))
      invalid("Sort direction must be ascending or descending.");
    const column = columns.find((c) => c.id === sort.property || c.name === sort.property);
    if (!column && !["created_time", "last_edited_time"].includes(sort.timestamp))
      invalid("Unknown sort property or timestamp.");
    return { ...sort, column };
  });
  return {
    compare: (a: SortableRow, b: SortableRow) => {
      for (const sort of compiled) {
        const column: Column | undefined = sort.column;
        const kind = column ? columnType(column) : sort.timestamp;
        const x = column ? comparable(a.properties[column.name], kind) : a[sort.timestamp];
        const y = column ? comparable(b.properties[column.name], kind) : b[sort.timestamp];
        let order = 0;
        if (x == null) order = y == null ? 0 : -1;
        else if (y == null) order = 1;
        else if (typeof x === "number" && typeof y === "number") order = x - y;
        else order = String(x).localeCompare(String(y));
        if (order) return sort.direction === "descending" ? -order : order;
      }
      return 0;
    },
    native: () => ({
      manuallySort: [],
      sortBy: compiled.map((sort) => ({
        ref: { type: "ref", name: sort.column?.id ?? sort.timestamp },
        desc: sort.direction === "descending",
      })),
    }),
  };
}
