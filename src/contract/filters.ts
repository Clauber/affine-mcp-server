import { isDeepStrictEqual as same } from "node:util";
import { invalid } from "./errors.js";
import { propertyCodecs, type ContractPropertyType, columnType, inputValue, optionsFor, plain, type Column } from "./properties.js";
export type Filter = {
  and?: Filter[];
  or?: Filter[];
  property?: string;
  [key: string]: any;
};
const predicates: Record<string, (a: any, b: any) => boolean> = {
  equals: (a, b) => a === b,
  does_not_equal: (a, b) => a !== b,
  // AFFiNE 0.27.5 treats empty operand arrays on *OneOf/*All filters as unrestricted (`!t.length => true`).
  is_one_of: (a, b) => !Array.isArray(b) || b.length === 0 || (a != null && b.includes(a)),
  is_not_one_of: (a, b) => !Array.isArray(b) || b.length === 0 || a == null || !b.includes(a),
  contains: (a, b) =>
    Array.isArray(a) ? a.some((x) => (x?.id ?? x?.name ?? x) === b) : String(a ?? "").includes(String(b)),
  does_not_contain: (a, b) => !predicates.contains(a, b),
  contains_one_of: (a, b) =>
    !Array.isArray(b) ||
    b.length === 0 ||
    (Array.isArray(a) && b.some((want) => a.some((x) => (x?.id ?? x?.name ?? x) === want))),
  does_not_contain_one_of: (a, b) =>
    !Array.isArray(b) ||
    b.length === 0 ||
    !Array.isArray(a) ||
    !b.some((want) => a.some((x) => (x?.id ?? x?.name ?? x) === want)),
  contains_all: (a, b) =>
    !Array.isArray(b) ||
    b.length === 0 ||
    (Array.isArray(a) && b.every((want) => a.some((x) => (x?.id ?? x?.name ?? x) === want))),
  does_not_contain_all: (a, b) =>
    !Array.isArray(b) ||
    b.length === 0 ||
    !Array.isArray(a) ||
    !b.every((want) => a.some((x) => (x?.id ?? x?.name ?? x) === want)),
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
  nonNativeProperties: string[];
};
function comparable(value: any, type: string): any {
  return propertyCodecs[type as ContractPropertyType].compare(inputValue(value, type));
}
function optionOperand(column: Column, want: any, type: ContractPropertyType): any {
  const options = optionsFor(column);
  const resolve = (item: any) => {
    // `people` filters key by user ID first; `select`/`status`/`multi_select` key by option name first
    // so decoded option names round-trip cleanly even if an option's name matches another option's ID.
    const match =
      type === "people"
        ? (options.find((o) => o.id === item) ?? options.find((o) => o.name === item))
        : (options.find((o) => o.name === item) ?? options.find((o) => o.id === item));
    if (!match) return item;
    return type === "people" ? match.id : match.name;
  };
  return Array.isArray(want) ? want.map(resolve) : resolve(want);
}
export function compileFilter(filter: Filter | undefined, columns: Column[], depth = 0): CompiledFilter {
  if (!filter)
    return {
      test: () => true,
      native: () => ({ type: "group", op: "and", conditions: [] }),
      nonNativeProperties: [],
    };
  if (typeof filter !== "object" || Array.isArray(filter)) invalid("Filter must be an object.");
  if (filter.and || filter.or) {
    if (depth >= 2 || (filter.and && filter.or)) invalid("Filter groups support two nesting levels.");
    const parts = filter.and ?? filter.or;
    if (!Array.isArray(parts)) invalid("Filter group requires an array.");
    const compiled = parts.map((part) => compileFilter(part, columns, depth + 1));
    const conjunction = !!filter.and;
    const nonNativeProperties = [...new Set(compiled.flatMap((part) => part.nonNativeProperties))];
    return {
      test: (properties) =>
        conjunction ? compiled.every((part) => part.test(properties)) : compiled.some((part) => part.test(properties)),
      native: () => {
        if (depth === 0 && nonNativeProperties.length > 0) {
          return { type: "group", op: "and", conditions: [] };
        }
        return {
          type: "group",
          op: conjunction ? "and" : "or",
          conditions: compiled.map((part) => part.native()).filter((node) => node !== null),
        };
      },
      nonNativeProperties,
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
  if ((op === "is_one_of" || op === "is_not_one_of") && !["select", "status"].includes(type))
    invalid(`Unsupported filter "${op}" on "${column.name}".`);
  if (
    (op === "contains_one_of" ||
      op === "does_not_contain_one_of" ||
      op === "contains_all" ||
      op === "does_not_contain_all") &&
    !["multi_select", "people"].includes(type)
  )
    invalid(`Unsupported filter "${op}" on "${column.name}".`);
  const codec = propertyCodecs[type];
  const operand = ["select", "status", "multi_select", "people"].includes(type)
    ? optionOperand(column, want, type)
    : codec.operand(want);
  const isNonNativeRelation = type === "relation" && !["is_empty", "is_not_empty"].includes(op);
  const native = isNonNativeRelation ? null : codec.filter(op, want, column);
  return {
    test: (properties) => predicates[op](comparable(properties[column.name], type), operand),
    native: () => (native === null && depth === 0 ? { type: "group", op: "and", conditions: [] } : native),
    nonNativeProperties: isNonNativeRelation ? [column.name] : [],
  };
}

const nativeTextToContract: Record<string, string> = {
  is: "equals",
  isNot: "does_not_equal",
  contains: "contains",
  doesNoContains: "does_not_contain",
  startsWith: "starts_with",
  endsWith: "ends_with",
  isEmpty: "is_empty",
  isNotEmpty: "is_not_empty",
};
const nativeNumberToContract: Record<string, string> = {
  equal: "equals",
  notEqual: "does_not_equal",
  greatThan: "greater_than",
  lessThan: "less_than",
  greatThanOrEqual: "greater_than_or_equal_to",
  lessThanOrEqual: "less_than_or_equal_to",
  isEmpty: "is_empty",
  isNotEmpty: "is_not_empty",
};

const TAUTOLOGY = Symbol("filter_tautology");
const OMIT = Symbol("filter_omit");
type DecodedNode = Filter | typeof TAUTOLOGY | typeof OMIT | null;

/** Wraps a bare native filter predicate in an AFFiNE FilterGroup so view.filter.conditions always exists. */
export function asNativeFilterGroup(node: any) {
  if (!node || typeof node !== "object") return { type: "group", op: "and", conditions: [] };
  if (node.type === "filter") return { type: "group", op: "and", conditions: [node] };
  return node;
}

/**
 * Compiles a contract filter using the base-commit (pre-AEK-416) option lookup order (`id || name` in array order)
 * so views persisted before AEK-416 with an option name matching another option's ID are still recognized as
 * contract-written filters rather than mistaken for UI edits.
 */
function compileLegacyNativeFilter(filter: Filter | undefined, columns: Column[], depth = 0): any {
  if (!filter) return { type: "group", op: "and", conditions: [] };
  if (filter.and || filter.or) {
    const parts = filter.and ?? filter.or ?? [];
    const compiled = parts.map((part) => compileLegacyNativeFilter(part, columns, depth + 1));
    return {
      type: "group",
      op: filter.and ? "and" : "or",
      conditions: compiled.filter((node) => node !== null),
    };
  }
  const column = columns.find((c) => c.id === filter.property || c.name === filter.property);
  if (!column) return null;
  const type = columnType(column);
  const condition = type ? filter[type] : null;
  if (!type || !condition || typeof condition !== "object") return null;
  const [op, want] = Object.entries(condition)[0] ?? [];
  if (["select", "status", "multi_select", "people"].includes(type) && !["is_empty", "is_not_empty"].includes(op)) {
    const opts = optionsFor(column);
    const multi = type === "multi_select" || type === "people";
    const legacyFind = (item: any) => opts.find((o) => o.id === item || o.name === item);
    if (["equals", "does_not_equal", "contains", "does_not_contain"].includes(op)) {
      const option = legacyFind(want);
      const fn = multi
        ? op === "contains" || op === "equals"
          ? "containsOneOf"
          : "doesNotContainOneOf"
        : op === "equals"
          ? "isOneOf"
          : "isNotOneOf";
      return {
        type: "filter",
        left: { type: "ref", name: column.id },
        function: fn,
        args: [{ type: "literal", value: [option?.id ?? want] }],
      };
    }
  }
  return compileFilter(filter, columns, depth).native();
}

/** True when storedNative matches the native filter compiled from contractFilter (current or base-commit encoding). */
export function contractFilterMatchesNative(contractFilter: any, storedNative: any, columns: Column[]): boolean {
  if (contractFilter === undefined || contractFilter === null) return false;
  try {
    const expected = compileFilter(contractFilter, columns).native();
    if (same(storedNative, asNativeFilterGroup(expected)) || same(storedNative, expected)) return true;
    const legacy = compileLegacyNativeFilter(contractFilter, columns);
    return same(storedNative, asNativeFilterGroup(legacy)) || same(storedNative, legacy);
  } catch {
    return false;
  }
}

function decodeNativeFilterInternal(rawNode: any, columns: Column[], depth = 0): DecodedNode {
  const node = plain(rawNode);
  if (!node || typeof node !== "object") return null;
  if (node.type === "group") {
    const groupKey = node.op === "or" ? "or" : "and";
    const rawConditions = Array.isArray(node.conditions) ? node.conditions : [];
    // AFFiNE 0.27.5 isShow() short-circuits an empty root group to true, whereas evalFilter()
    // evaluates nested groups via conditions.every() (and -> true) and conditions.some() (or -> false).
    if (!rawConditions.length) return depth > 0 && groupKey === "or" ? { or: [] } : TAUTOLOGY;
    const conditions: Filter[] = [];
    let sawTautology = false;
    for (const rawChild of rawConditions) {
      const child = decodeNativeFilterInternal(rawChild, columns, depth + 1);
      if (child === TAUTOLOGY) {
        if (groupKey === "or") return TAUTOLOGY;
        sawTautology = true;
        continue;
      }
      if (child === OMIT || child === null) continue;
      if (Array.isArray(child[groupKey]) && child[groupKey]!.length > 0) conditions.push(...child[groupKey]!);
      else conditions.push(child);
    }
    if (!conditions.length) return sawTautology ? TAUTOLOGY : OMIT;
    if (conditions.length === 1) return conditions[0];
    return { [groupKey]: conditions };
  }
  if (node.type !== "filter") return null;
  const column = columns.find((c) => c.id === node.left?.name);
  if (!column) return OMIT;
  const type = columnType(column);
  if (!type) return null;
  const fn = String(node.function ?? "");
  const arg = node.args?.[0]?.value;
  if (fn === "isEmpty") return { property: column.name, [type]: { is_empty: true } };
  if (fn === "isNotEmpty") return { property: column.name, [type]: { is_not_empty: true } };
  if (type === "select" || type === "status") {
    const ids = Array.isArray(arg) ? arg : arg == null ? [] : [arg];
    const opts = optionsFor(column);
    const names = ids
      .map((id) => opts.find((o) => o.id === id)?.name)
      .filter((name): name is string => typeof name === "string");
    if (fn === "isOneOf") {
      if (!ids.length) return TAUTOLOGY;
      if (!names.length) return OMIT;
      return { property: column.name, [type]: names.length === 1 ? { equals: names[0] } : { is_one_of: names } };
    }
    if (fn === "isNotOneOf") {
      if (!names.length) return TAUTOLOGY;
      return {
        property: column.name,
        [type]: names.length === 1 ? { does_not_equal: names[0] } : { is_not_one_of: names },
      };
    }
    return null;
  }
  if (type === "multi_select" || type === "people") {
    const ids = Array.isArray(arg) ? arg : arg == null ? [] : [arg];
    const opts = optionsFor(column);
    const values =
      type === "people"
        ? ids
            .map((id) => (opts.find((o) => o.id === id) ?? opts.find((o) => o.name === id))?.id)
            .filter((v): v is string => typeof v === "string")
        : ids
            .map((id) => opts.find((o) => o.id === id)?.name)
            .filter((v): v is string => typeof v === "string");
    if (fn === "containsOneOf") {
      if (!ids.length) return TAUTOLOGY;
      if (!values.length) return OMIT;
      return {
        property: column.name,
        [type]: values.length === 1 ? { contains: values[0] } : { contains_one_of: values },
      };
    }
    if (fn === "doesNotContainOneOf") {
      if (!values.length) return TAUTOLOGY;
      return {
        property: column.name,
        [type]: values.length === 1 ? { does_not_contain: values[0] } : { does_not_contain_one_of: values },
      };
    }
    if (fn === "containsAll") {
      if (!ids.length) return TAUTOLOGY;
      if (!values.length) return OMIT;
      return {
        property: column.name,
        [type]: values.length === 1 ? { contains: values[0] } : { contains_all: values },
      };
    }
    if (fn === "doesNotContainAll") {
      if (!values.length) return TAUTOLOGY;
      return {
        property: column.name,
        [type]: values.length === 1 ? { does_not_contain: values[0] } : { does_not_contain_all: values },
      };
    }
    return null;
  }
  if (type === "checkbox") {
    if (fn === "isChecked") return { property: column.name, checkbox: { equals: true } };
    if (fn === "isUnchecked") return { property: column.name, checkbox: { equals: false } };
    return null;
  }
  if (type === "number") {
    const op = nativeNumberToContract[fn];
    return op ? { property: column.name, number: { [op]: arg } } : null;
  }
  if (type === "date") {
    if ((fn === "before" || fn === "after") && typeof arg === "number" && Number.isFinite(arg)) {
      return { property: column.name, date: { [fn]: new Date(arg).toISOString() } };
    }
    return null;
  }
  const op = nativeTextToContract[fn];
  return op ? { property: column.name, [type]: { [op]: arg } } : null;
}

/** Decodes AFFiNE's native view filter back to the Notion contract Filter shape. */
export function decodeNativeFilter(rawNode: any, columns: Column[]): Filter | null {
  const decoded = decodeNativeFilterInternal(rawNode, columns);
  return decoded === TAUTOLOGY || decoded === OMIT ? null : decoded;
}

export type FilterReferences = {
  colIds: Set<string>;
  optIdsByCol: Map<string, Set<string>>;
};

/** Collects all column IDs and option IDs referenced by a contract Filter AST. */
export function collectFilterReferences(rawFilter: any, columns: Column[]): FilterReferences {
  const colIds = new Set<string>();
  const optIdsByCol = new Map<string, Set<string>>();
  const addOpt = (colId: string, optId: string) => {
    let set = optIdsByCol.get(colId);
    if (!set) {
      set = new Set<string>();
      optIdsByCol.set(colId, set);
    }
    set.add(optId);
  };
  const visit = (node: any) => {
    const p = plain(node);
    if (!p || typeof p !== "object") return;
    if (Array.isArray(p.and)) {
      for (const child of p.and) visit(child);
      return;
    }
    if (Array.isArray(p.or)) {
      for (const child of p.or) visit(child);
      return;
    }
    const col = columns.find((c) => c.id === p.property || c.name === p.property);
    if (!col) return;
    colIds.add(col.id);
    const type = columnType(col);
    const cond = type ? p[type] : null;
    if (!type || !cond || typeof cond !== "object") return;
    if (["select", "status", "multi_select", "people"].includes(type)) {
      const opts = optionsFor(col);
      const [op, want] = Object.entries(cond)[0] ?? [];
      if (op === "is_empty" || op === "is_not_empty") return;
      const items = Array.isArray(want) ? want : want == null ? [] : [want];
      for (const item of items) {
        // Record every option matching by name OR id so legacy filters with a name/ID collision stay protected.
        for (const opt of opts) {
          if (opt.name === item || opt.id === item) addOpt(col.id, opt.id);
        }
      }
    }
  };
  visit(rawFilter);
  return { colIds, optIdsByCol };
}

/** Collects column IDs, option IDs, and presence of non-empty conditions from AFFiNE's native filter AST. */
export function collectNativeFilterReferences(rawNode: any): FilterReferences & { hasConditions: boolean } {
  const colIds = new Set<string>();
  const optIdsByCol = new Map<string, Set<string>>();
  let hasConditions = false;
  const optionFns = new Set([
    "isOneOf",
    "isNotOneOf",
    "containsOneOf",
    "doesNotContainOneOf",
    "containsAll",
    "doesNotContainAll",
  ]);
  const addOpt = (colId: string, optId: string) => {
    let set = optIdsByCol.get(colId);
    if (!set) {
      set = new Set<string>();
      optIdsByCol.set(colId, set);
    }
    set.add(optId);
  };
  const visit = (node: any) => {
    const p = plain(node);
    if (!p || typeof p !== "object") return;
    if (p.type === "group") {
      const conds = Array.isArray(p.conditions) ? p.conditions : [];
      if (conds.length > 0) hasConditions = true;
      for (const child of conds) visit(child);
      return;
    }
    if (p.type === "filter") {
      hasConditions = true;
      const colId = typeof p.left?.name === "string" ? p.left.name : undefined;
      if (!colId) return;
      colIds.add(colId);
      if (optionFns.has(String(p.function ?? ""))) {
        const arg = p.args?.[0]?.value;
        const ids = Array.isArray(arg) ? arg : arg == null ? [] : [arg];
        for (const id of ids) if (typeof id === "string") addOpt(colId, id);
      }
      return;
    }
    if (Object.keys(p).length > 0) hasConditions = true;
  };
  visit(rawNode);
  return { colIds, optIdsByCol, hasConditions };
}

export function decodeNativeSorts(rawSort: any, columns: Column[]): any[] {
  const sort = plain(rawSort);
  const items = Array.isArray(sort?.sortBy) ? sort.sortBy : [];
  return items
    .map((entry: any) => {
      const refName = entry?.ref?.name;
      if (typeof refName !== "string") return null;
      const direction = entry?.desc ? "descending" : "ascending";
      if (refName === "created_time" || refName === "last_edited_time") return { timestamp: refName, direction };
      const column = columns.find((c) => c.id === refName);
      return column ? { property: column.name, direction } : null;
    })
    .filter(Boolean);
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
