import * as Y from "yjs";
import { invalid } from "./errors.js";
import { notionOptionColor } from "./colors.js";
export type ContractPropertyType =
  | "title"
  | "rich_text"
  | "number"
  | "select"
  | "multi_select"
  | "status"
  | "date"
  | "checkbox"
  | "url"
  | "email"
  | "phone"
  | "people"
  | "relation"
  | "files"
  | "created_time"
  | "last_edited_time"
  | "formula"
  | "rollup"
  | "unique_id";
export type Option = {
  id: string;
  name: string;
  color: string;
};
export type Column = {
  id: string;
  name: string;
  type: string;
  data: Record<string, any>;
};
export type CodecContext = {
  title?: string;
  created_time?: string;
  last_edited_time?: string;
  unique_id?: number;
  resolveFile?: (reference: string) => string;
};
export type PropertyCodec = {
  affineType: string;
  contractType?: string;
  readOnly: boolean;
  acceptsOptions?: boolean;
  decode: (cell: any, column: Column, ctx: CodecContext) => any;
  encode: (value: any, column: Column, ctx: CodecContext) => any;
  schema: (column: Column) => Record<string, any>;
  store: (value: any) => Record<string, any>;
  compare: (value: any) => any;
  operand: (value: any) => any;
  filter: (op: string, value: any, column: Column) => any;
};
export type ContractSchema = Record<
  string,
  {
    id: string;
    type: string;
    options?: Option[];
    relation_target?: string;
    formula?: unknown;
  }
>;
export const plain = (v: any): any => (v instanceof Y.AbstractType ? v.toJSON() : v);
export const richText = (v: any): string => {
  v = plain(v);
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v))
    return v.map((x) => (typeof x === "string" ? x : (x.plain_text ?? x.text?.content ?? x.insert ?? ""))).join("");
  if (typeof v === "object" && v.content !== undefined) return String(v.content);
  return invalid("Expected text or a rich_text array.");
};
const textArray = (v: any) =>
  v == null || v === "" ? [] : [{ type: "text", text: { content: richText(v) }, plain_text: richText(v) }];
export const optionsFor = (c: Column): Option[] =>
  (plain(c.data.options) ?? []).map((o: any) => ({ id: o.id, name: o.value ?? o.name, color: notionOptionColor(o.color) }));
const noSchema = () => ({});
const nativeLeaf = (c: Column, fn: string, args: any[] = []) => ({
  type: "filter",
  left: { type: "ref", name: c.id },
  function: fn,
  args: args.map((value) => ({ type: "literal", value })),
});
const textFilters: Record<string, string> = {
  equals: "is",
  does_not_equal: "isNot",
  contains: "contains",
  does_not_contain: "doesNoContains",
  starts_with: "startsWith",
  ends_with: "endsWith",
  is_empty: "isEmpty",
  is_not_empty: "isNotEmpty",
};
const textFilter: PropertyCodec["filter"] = (op, v, c) =>
  nativeLeaf(c, textFilters[op], op.startsWith("is_") ? [] : [v]);
const nativeText = (value: any) => {
  const t = new Y.Text();
  t.insert(0, richText(value));
  return t;
};
const textStore = (value: any) => ({ value: nativeText(value) });
const richStore = (value: any) => ({ value: nativeText(value), contractValue: value });
const writable = (
  affineType: string,
  encode: PropertyCodec["encode"],
  decode: PropertyCodec["decode"] = (v) => plain(v),
): PropertyCodec => ({
  affineType,
  readOnly: false,
  encode,
  decode,
  schema: noSchema,
  store: (value) => ({ value: Array.isArray(value) ? Y.Array.from(value) : value }),
  compare: plain,
  operand: plain,
  filter: textFilter,
});
const stringCodec = (affineType: string, validate?: (s: string) => boolean): PropertyCodec => ({
  ...writable(
    affineType,
    (v, c) => {
      if (v === null) return null;
      const s = richText(v);
      if (validate && !validate(s)) invalid(`Property "${c.name}" has an invalid value.`);
      return s;
    },
    (v) => (v == null ? null : richText(v)),
  ),
  ...(affineType === "rich-text" ? { store: textStore } : {}),
});
const optionId = (v: any, c: Column): string | null => {
  if (v === null || v === "") return null;
  const options = optionsFor(c),
    match = options.find((o) => o.id === (v?.id ?? v)) ?? options.find((o) => o.name === (v?.name ?? v));
  if (!match)
    invalid(
      `Property "${c.name}" accepts only these options: ${options.map((o) => `${o.name} (${o.id})`).join(", ")}.`,
    );
  return match.id;
};
const optionCodec = (multi: boolean): PropertyCodec => ({
  ...writable(
    multi ? "multi-select" : "select",
    (v, c) =>
      multi
        ? (Array.isArray(v) ? v : invalid(`Property "${c.name}" requires an array.`)).map((x) => optionId(x, c))
        : optionId(v, c),
    (v, c) =>
      multi
        ? (plain(v) ?? []).map(
            (id: string) => optionsFor(c).find((o) => o.id === id) ?? { id, name: id, color: "default" },
          )
        : (optionsFor(c).find((o) => o.id === v) ?? null),
  ),
  acceptsOptions: true,
  schema: (c) => ({ options: optionsFor(c) }),
  compare: (v) => (multi ? (v ?? []).map((o: any) => o.name ?? o) : (v?.name ?? v)),
  filter: (op, v, c) => {
    if (op.startsWith("is_")) return nativeLeaf(c, op === "is_empty" ? "isEmpty" : "isNotEmpty");
    const option = optionsFor(c).find((o) => o.id === v || o.name === v);
    return nativeLeaf(
      c,
      multi
        ? op === "contains" || op === "equals"
          ? "containsOneOf"
          : "doesNotContainOneOf"
        : op === "equals"
          ? "isOneOf"
          : "isNotOneOf",
      [[option?.id ?? v]],
    );
  },
});
const readonly = (type: string, decode: PropertyCodec["decode"]): PropertyCodec => ({
  ...writable(type, (_v, c) => invalid(`Property "${c.name}" is read-only.`), decode),
  readOnly: true,
});
export const propertyCodecs: Record<ContractPropertyType, PropertyCodec> = {
  title: {
    ...writable(
      "title",
      (v) => richText(v),
      (v, _c, ctx) => textArray(ctx.title ?? v),
    ),
    store: textStore,
    compare: richText,
  },
  rich_text: {
    ...writable(
      "rich-text",
      (v) => (Array.isArray(v) ? v : textArray(v)),
      (v) => (Array.isArray(v) ? v : textArray(v)),
    ),
    store: richStore,
    compare: richText,
  },
  number: {
    ...writable("number", (v, c) =>
      v === null
        ? null
        : typeof v === "number" && Number.isFinite(v)
          ? v
          : invalid(`Property "${c.name}" requires a finite number.`),
    ),
    filter: (op, v, c) =>
      nativeLeaf(
        c,
        (
          {
            equals: "equal",
            does_not_equal: "notEqual",
            greater_than: "greatThan",
            less_than: "lessThan",
            greater_than_or_equal_to: "greatThanOrEqual",
            less_than_or_equal_to: "lessThanOrEqual",
            is_empty: "isEmpty",
            is_not_empty: "isNotEmpty",
          } as Record<string, string>
        )[op],
        op.startsWith("is_") ? [] : [v],
      ),
  },
  select: optionCodec(false),
  multi_select: optionCodec(true),
  status: { ...optionCodec(false), contractType: "status" },
  date: {
    ...writable(
      "date",
      (v, c) => {
        if (v === null) return null;
        const d = typeof v === "string" ? { start: v } : v;
        if (
          !d ||
          typeof d.start !== "string" ||
          !Number.isFinite(Date.parse(d.start)) ||
          (d.end != null && !Number.isFinite(Date.parse(d.end)))
        )
          invalid(`Property "${c.name}" requires valid start/end dates.`);
        if (d.end && Date.parse(d.end) < Date.parse(d.start)) invalid(`Property "${c.name}" end precedes start.`);
        return { start: d.start, end: d.end ?? null };
      },
      (v) => (v == null ? null : typeof v === "number" ? { start: new Date(v).toISOString(), end: null } : plain(v)),
    ),
    store: (v) => ({ value: v ? Date.parse(v.start) : null, contractValue: v }),
    compare: (v) => (v == null ? null : Date.parse(v.start ?? v)),
    operand: (v) => Date.parse(v),
    filter: (op, v, c) => {
      if (op.startsWith("is_")) return nativeLeaf(c, op === "is_empty" ? "isEmpty" : "isNotEmpty");
      const time = Date.parse(v);
      const span = /^\d{4}-\d{2}-\d{2}$/.test(v) ? 86400000 : 1;
      switch (op) {
        case "equals":
          return {
            type: "group",
            op: "and",
            conditions: [nativeLeaf(c, "after", [time - 1]), nativeLeaf(c, "before", [time + span])],
          };
        case "does_not_equal":
          return {
            type: "group",
            op: "or",
            conditions: [nativeLeaf(c, "before", [time]), nativeLeaf(c, "after", [time + span - 1])],
          };
        case "on_or_before":
          return nativeLeaf(c, "before", [time + 1]);
        case "on_or_after":
          return nativeLeaf(c, "after", [time - 1]);
        case "before":
          return nativeLeaf(c, "before", [time]);
        default:
          return nativeLeaf(c, "after", [time]);
      }
    },
  },
  checkbox: {
    ...writable(
      "checkbox",
      (v, c) => (typeof v === "boolean" ? v : invalid(`Property "${c.name}" requires a boolean.`)),
      (v) => v ?? false,
    ),
    filter: (op, v, c) => nativeLeaf(c, (op === "equals" ? v : !v) ? "isChecked" : "isUnchecked"),
  },
  url: stringCodec("link", (s) => {
    try {
      return ["http:", "https:", "mailto:"].includes(new URL(s).protocol);
    } catch {
      return s === "";
    }
  }),
  email: {
    ...stringCodec("rich-text", (s) => s === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)),
    contractType: "email",
  },
  phone: { ...stringCodec("rich-text", (s) => s === "" || /^\+?[0-9 ()#.-]{3,}$/.test(s)), contractType: "phone" },
  people: {
    ...optionCodec(true),
    contractType: "people",
    decode: (v) => (plain(v) ?? []).map((id: string) => ({ object: "user", id })),
    schema: (c) => ({ options: optionsFor(c) }),
  },
  relation: {
    ...writable(
      "rich-text",
      (v, c) =>
        Array.isArray(v)
          ? v.map((x) =>
              typeof x === "string"
                ? { id: x }
                : typeof x?.id === "string"
                  ? { id: x.id }
                  : invalid(`Property "${c.name}" requires page IDs.`),
            )
          : invalid(`Property "${c.name}" requires an array.`),
      (v) => {
        if (v instanceof Y.Text) {
          const delta = v.toDelta();
          if (delta.every((d: any) => d.attributes?.reference?.type === "LinkedPage"))
            return delta.map((d: any) => ({ id: d.attributes.reference.pageId }));
        }
        const value = plain(v);
        try {
          const decoded = typeof value === "string" ? JSON.parse(value || "[]") : (value ?? []);
          return Array.isArray(decoded) ? decoded : value;
        } catch {
          return value;
        }
      },
    ),
    contractType: "relation",
    schema: (c) => ({ relation_target: c.data.relationTarget }),
    store: (v) => {
      const text = new Y.Text();
      text.applyDelta(
        (v ?? []).map((x: any) => ({ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: x.id } } })),
      );
      return { value: text, contractValue: v };
    },
  },
  files: {
    ...writable(
      "rich-text",
      (v, c, ctx) =>
        Array.isArray(v)
          ? v.map((x) => {
              const source =
                typeof x === "string"
                  ? x
                  : x.type === "file_upload" && x.file_upload?.id
                    ? `file://${x.file_upload.id}`
                    : (x.file?.url ?? x.external?.url ?? x.url);
              if (typeof source !== "string" || !/^(file|https?):\/\//.test(source))
                invalid(`Property "${c.name}" requires file references.`);
              return source.startsWith("file://") ? `file://${ctx.resolveFile?.(source) ?? source.slice(7)}` : source;
            })
          : invalid(`Property "${c.name}" requires files.`),
      (v) => {
        const value = plain(v);
        if (typeof value !== "string") {
          return value ?? [];
        }
        if (!value) return [];
        const files = value.split("\n");
        if (files.every((file) => /^(file|https?):\/\//.test(file))) return files;
        try {
          const decoded = JSON.parse(value);
          return Array.isArray(decoded) ? decoded : value;
        } catch {
          return value;
        }
      },
    ),
    contractType: "files",
    store: (v) => ({ value: nativeText((v ?? []).join("\n")), contractValue: v }),
  },
  created_time: { ...readonly("rich-text", (_v, _c, ctx) => ctx.created_time ?? null), contractType: "created_time" },
  last_edited_time: {
    ...readonly("rich-text", (_v, _c, ctx) => ctx.last_edited_time ?? null),
    contractType: "last_edited_time",
  },
  unique_id: {
    ...readonly("number", (v, _c, ctx) => ({ number: ctx.unique_id ?? v ?? 0, prefix: null })),
    contractType: "unique_id",
  },
  formula: {
    ...readonly("rich-text", (v) => plain(v)),
    contractType: "formula",
    schema: (c) => ({ formula: c.data.formula }),
  },
  rollup: { ...readonly("rich-text", (v) => plain(v)), contractType: "rollup" },
};
export function columnType(c: Column): ContractPropertyType | undefined {
  const override = c.data.contractType;
  if (override && Object.hasOwn(propertyCodecs, override)) return override;
  return Object.entries(propertyCodecs).find(([, codec]) => !codec.contractType && codec.affineType === c.type)?.[0] as
    ContractPropertyType | undefined;
}
export function inputValue(v: any, type: string): any {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  if (Object.hasOwn(v, type)) return v[type];
  if (type === "phone" && Object.hasOwn(v, "phone_number")) return v.phone_number;
  if (Object.hasOwn(v, "value")) return v.value;
  return v;
}
export function decodeProperty(v: any, c: Column, ctx: CodecContext = {}) {
  const type = columnType(c);
  const raw = () => ({
    id: c.id,
    type: type ?? c.type,
    value: plain(v),
    raw_text: v?.toString?.() ?? String(v ?? ""),
    read_only: true,
  });
  if (!type) return { id: c.id, type: c.type, value: plain(v), read_only: true };
  try {
    const value = propertyCodecs[type].decode(v, c, ctx);
    if (["relation", "files"].includes(type) && !Array.isArray(value)) return raw();
    return { id: c.id, type, [type]: value };
  } catch {
    return raw();
  }
}
export function encodeProperty(v: any, c: Column, ctx: CodecContext = {}) {
  const type = columnType(c);
  if (!type) invalid(`Property "${c.name}" is an unsupported read-only type.`);
  return propertyCodecs[type].encode(inputValue(v, type), c, ctx);
}
