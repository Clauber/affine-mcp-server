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
        // AFFiNE 0.27.5 isShow() skips evalFilter when top-level filter.conditions.length === 0,
        // so encode top-level { or: [] } as a nested empty OR inside AND so AFFiNE UI also matches 0 rows.
        if (depth === 0 && !conjunction && compiled.length === 0) {
          return { type: "group", op: "and", conditions: [{ type: "group", op: "or", conditions: [] }] };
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

/** Prunes removed columns and deleted option IDs from AFFiNE's native filter AST while preserving 0.27.5 semantics. */
export function pruneNativeFilter(rawNode: any, columns: Column[]): any {
  const pruneNode = (node: any): any | typeof TAUTOLOGY | typeof OMIT => {
    const p = plain(node);
    if (!p || typeof p !== "object") return p;
    if (p.type === "group") {
      const op = p.op === "or" ? "or" : "and";
      const rawConds = Array.isArray(p.conditions) ? p.conditions : [];
      if (!rawConds.length) return { type: "group", op, conditions: [] };
      const kept: any[] = [];
      let sawTautology = false;
      for (const child of rawConds) {
        const next = pruneNode(child);
        if (next === TAUTOLOGY) {
          if (op === "or") return TAUTOLOGY;
          sawTautology = true;
          continue;
        }
        if (next === OMIT) continue;
        kept.push(next);
      }
      if (!kept.length) return sawTautology ? TAUTOLOGY : OMIT;
      return { type: "group", op, conditions: kept };
    }
    if (p.type !== "filter") return p;
    const col = columns.find((c) => c.id === p.left?.name);
    if (!col) return OMIT;
    const type = columnType(col);
    const fn = String(p.function ?? "");
    const positiveOptionFns = new Set(["isOneOf", "containsOneOf", "containsAll"]);
    const negativeOptionFns = new Set(["isNotOneOf", "doesNotContainOneOf", "doesNotContainAll"]);
    if (type && ["select", "status", "multi_select", "people"].includes(type) && (positiveOptionFns.has(fn) || negativeOptionFns.has(fn))) {
      const validIds = new Set(optionsFor(col).map((o) => o.id));
      const arg = p.args?.[0]?.value;
      const ids = Array.isArray(arg) ? arg : arg == null ? [] : [arg];
      if (!ids.length) return TAUTOLOGY;
      const liveIds = ids.filter((id) => validIds.has(id));
      if (!liveIds.length) return negativeOptionFns.has(fn) ? TAUTOLOGY : OMIT;
      if (liveIds.length === ids.length) return p;
      return {
        ...p,
        args: [{ ...(p.args?.[0] ?? { type: "literal" }), value: liveIds }, ...(p.args?.slice(1) ?? [])],
      };
    }
    return p;
  };
  const result = pruneNode(rawNode);
  return result === TAUTOLOGY || result === OMIT
    ? { type: "group", op: "and", conditions: [] }
    : asNativeFilterGroup(result);
}

/** Migrates a stored contractFilter across schema edits (option renames/deletions and column renames/removals) losslessly. */
export function migrateContractFilter(rawFilter: any, prevColumns: Column[], nextColumns: Column[]): Filter | null {
  const migrate = (node: any): Filter | typeof TAUTOLOGY | typeof OMIT | null => {
    const p = plain(node);
    if (!p || typeof p !== "object") return null;
    if (Array.isArray(p.and) || Array.isArray(p.or)) {
      const groupKey = Array.isArray(p.and) ? "and" : "or";
      const parts = (p[groupKey] as any[]) ?? [];
      if (!parts.length) return groupKey === "or" ? { or: [] } : TAUTOLOGY;
      const kept: Filter[] = [];
      let sawTautology = false;
      for (const child of parts) {
        const next = migrate(child);
        if (next === TAUTOLOGY) {
          if (groupKey === "or") return TAUTOLOGY;
          sawTautology = true;
          continue;
        }
        if (next === OMIT || !next) continue;
        kept.push(next);
      }
      if (!kept.length) return sawTautology ? TAUTOLOGY : OMIT;
      return kept.length === 1 ? kept[0] : { [groupKey]: kept };
    }
    const prevCol = prevColumns.find((c) => c.id === p.property || c.name === p.property);
    const nextCol = prevCol
      ? nextColumns.find((c) => c.id === prevCol.id)
      : nextColumns.find((c) => c.id === p.property || c.name === p.property);
    if (!nextCol) return OMIT;
    const type = columnType(nextCol);
    const prevType = prevCol ? columnType(prevCol) : type;
    const cond = (prevType ? p[prevType] : null) ?? (type ? p[type] : null);
    if (!type || !cond || typeof cond !== "object") return OMIT;
    if (["select", "status", "multi_select", "people"].includes(type)) {
      const prevOpts = prevCol ? optionsFor(prevCol) : [];
      const nextOpts = optionsFor(nextCol);
      const mapItem = (item: any): string | undefined => {
        const prevOpt =
          type === "people"
            ? (prevOpts.find((o) => o.id === item) ?? prevOpts.find((o) => o.name === item))
            : (prevOpts.find((o) => o.name === item) ?? prevOpts.find((o) => o.id === item));
        const nextOpt = prevOpt
          ? nextOpts.find((o) => o.id === prevOpt.id)
          : type === "people"
            ? (nextOpts.find((o) => o.id === item) ?? nextOpts.find((o) => o.name === item))
            : (nextOpts.find((o) => o.name === item) ?? nextOpts.find((o) => o.id === item));
        if (!nextOpt) return undefined;
        return type === "people" ? nextOpt.id : nextOpt.name;
      };
      const [op, want] = Object.entries(cond)[0] ?? [];
      const positiveListOps = new Set(["is_one_of", "contains_one_of", "contains_all"]);
      const negativeListOps = new Set(["is_not_one_of", "does_not_contain_one_of", "does_not_contain_all"]);
      if (positiveListOps.has(op) || negativeListOps.has(op)) {
        const list = Array.isArray(want) ? want : [];
        if (!list.length) return TAUTOLOGY;
        const live = list.map(mapItem).filter((v): v is string => typeof v === "string");
        if (!live.length) return negativeListOps.has(op) ? TAUTOLOGY : OMIT;
        return { property: nextCol.name, [type]: { [op]: live } };
      }
      if (op === "equals" || op === "contains") {
        const mapped = mapItem(want);
        if (mapped === undefined) return OMIT;
        return { property: nextCol.name, [type]: { [op]: mapped } };
      }
      if (op === "does_not_equal" || op === "does_not_contain") {
        const mapped = mapItem(want);
        if (mapped === undefined) return TAUTOLOGY;
        return { property: nextCol.name, [type]: { [op]: mapped } };
      }
    }
    return { property: nextCol.name, [type]: cond };
  };
  const res = migrate(rawFilter);
  return res === TAUTOLOGY || res === OMIT ? null : res;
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
