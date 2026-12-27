import * as Y from "yjs";
import { invalid, type Warning } from "./errors.js";
import { notionOptionColor } from "./colors.js";
import { pendingRelationsKey } from "./keys.js";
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
export type RelationSlot =
  | { kind: "resolved"; id: string; source_id?: string; direct_doc_id?: boolean }
  | { kind: "pending"; source_id: string; direct_doc_id?: boolean };
export type EncodedRelation = {
  resolved: Array<{ id: string }>;
  slots: RelationSlot[];
  hasPending: boolean;
};
export type EncodedFileEntry = {
  ref: string;
  key?: string;
  name: string;
  mime?: string;
};
export type CodecContext = {
  title?: string;
  created_time?: string;
  last_edited_time?: string;
  unique_id?: number;
  resolveFile?: (reference: string) => string;
  resolveFileInfo?: (reference: string) => { key: string; name?: string; mime?: string };
  resolveRelationTarget?: (
    input: string | { id?: string; source_id?: string },
  ) =>
    | { kind: "resolved"; id: string; source_id?: string; via_map: boolean }
    | { kind: "pending"; source_id: string; direct_doc_id?: true };
  warnings?: Warning[];
  isMigrationWrite?: boolean;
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
const optionCodec = (multi: boolean, preferId = false): PropertyCodec => ({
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
    const opts = optionsFor(c);
    // `people` filters key by user ID first; `select`/`status`/`multi_select` key by option name first so
    // decoded option names round-trip losslessly even when one option's name collides with another option's ID.
    const findOption = (item: any) =>
      preferId
        ? (opts.find((o) => o.id === item) ?? opts.find((o) => o.name === item))
        : (opts.find((o) => o.name === item) ?? opts.find((o) => o.id === item));
    if (op === "is_empty" || op === "is_not_empty")
      return nativeLeaf(c, op === "is_empty" ? "isEmpty" : "isNotEmpty");
    if (!multi && (op === "is_one_of" || op === "is_not_one_of")) {
      if (!Array.isArray(v)) invalid(`Filter "${op}" on "${c.name}" requires an array.`);
      const ids = v.map((item) => {
        const opt = findOption(item);
        if (!opt) invalid(`Unknown option "${item}" in filter on "${c.name}".`);
        return opt.id;
      });
      return nativeLeaf(c, op === "is_one_of" ? "isOneOf" : "isNotOneOf", [ids]);
    }
    if (
      multi &&
      (op === "contains_one_of" ||
        op === "does_not_contain_one_of" ||
        op === "contains_all" ||
        op === "does_not_contain_all")
    ) {
      if (!Array.isArray(v)) invalid(`Filter "${op}" on "${c.name}" requires an array.`);
      const ids = v.map((item) => {
        const opt = findOption(item);
        if (!opt) invalid(`Unknown option "${item}" in filter on "${c.name}".`);
        return opt.id;
      });
      const nativeFn =
        op === "contains_one_of"
          ? "containsOneOf"
          : op === "does_not_contain_one_of"
            ? "doesNotContainOneOf"
            : op === "contains_all"
              ? "containsAll"
              : "doesNotContainAll";
      return nativeLeaf(c, nativeFn, [ids]);
    }
    const option = findOption(v);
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
    ...optionCodec(true, true),
    contractType: "people",
    decode: (v) => (plain(v) ?? []).map((id: string) => ({ object: "user", id })),
    schema: (c) => ({ options: optionsFor(c) }),
  },
  relation: {
    ...writable(
      "rich-text",
      (v, c, ctx): EncodedRelation => {
        if (!Array.isArray(v)) invalid(`Property "${c.name}" requires an array.`);
        const slots: RelationSlot[] = [];
        let usedSourceMapping = false;
        for (const item of v) {
          const explicitSource =
            typeof item === "object" && item !== null && typeof item.source_id === "string";
          const rawId =
            typeof item === "string"
              ? item
              : explicitSource
                ? item.source_id
                : typeof item?.id === "string"
                  ? item.id
                  : invalid(`Property "${c.name}" requires page IDs.`);
          if (ctx.resolveRelationTarget) {
            const target = ctx.resolveRelationTarget(
              explicitSource ? { source_id: rawId } : typeof item === "string" ? item : { id: rawId },
            );
            if (target.kind === "pending") {
              usedSourceMapping = !target.direct_doc_id;
              slots.push(
                target.direct_doc_id
                  ? { kind: "pending", source_id: target.source_id, direct_doc_id: true }
                  : { kind: "pending", source_id: target.source_id },
              );
              ctx.warnings?.push({
                code: "relation_target_missing",
                message: `Property "${c.name}" references unmigrated target "${target.source_id}". Link is deferred until the target is migrated and repaired.`,
              });
            } else {
              const bySourceId = Boolean(target.via_map || explicitSource);
              if (bySourceId) usedSourceMapping = true;
              slots.push(
                bySourceId && target.source_id
                  ? { kind: "resolved", id: target.id, source_id: target.source_id }
                  : { kind: "resolved", id: target.id, direct_doc_id: true },
              );
            }
          } else {
            slots.push({ kind: "resolved", id: rawId, direct_doc_id: true });
          }
        }
        const resolvedIds = [
          ...new Set(
            slots
              .filter((slot): slot is Extract<RelationSlot, { kind: "resolved" }> => slot.kind === "resolved")
              .map((slot) => slot.id),
          ),
        ];
        const resolved = resolvedIds.map((id) => ({ id }));
        const hasPending = slots.some((slot) => slot.kind === "pending");
        if (
          ctx.warnings &&
          slots.length > 0 &&
          (ctx.isMigrationWrite || usedSourceMapping || Boolean(c.data?.dualPropertyName))
        ) {
          const msg = `Property "${c.name}" is stored as ordered page links in a rich-text column because AFFiNE has no native relation column; links do not auto-sync.`;
          if (!ctx.warnings.some((w) => w.code === "relation_not_native" && w.message === msg)) {
            ctx.warnings.push({ code: "relation_not_native", message: msg });
          }
        }
        return { resolved, slots, hasPending };
      },
      (v) => {
        if (v instanceof Y.Text) {
          const delta = v.toDelta();
          const valid = delta.every(
            (d: any) =>
              d.attributes?.reference?.type === "LinkedPage" ||
              (typeof d.insert === "string" && /^[\s,;]*$/.test(d.insert) && !d.attributes),
          );
          if (valid)
            return delta
              .filter((d: any) => d.attributes?.reference?.type === "LinkedPage")
              .map((d: any) => ({ id: d.attributes.reference.pageId }));
        }
        const value = plain(v);
        if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.resolved)) {
          return value.resolved;
        }
        try {
          const decoded = typeof value === "string" ? JSON.parse(value || "[]") : (value ?? []);
          return Array.isArray(decoded) ? decoded : value;
        } catch {
          return value;
        }
      },
    ),
    contractType: "relation",
    schema: (c) => ({
      relation_target: c.data.relationTarget,
      ...(c.data.dualPropertyName ? { dual_property_name: c.data.dualPropertyName } : {}),
    }),
    store: (v: EncodedRelation | Array<{ id: string }>) => {
      const rawResolved = Array.isArray(v) ? v : (v?.resolved ?? []);
      const resolvedIds = [...new Set(rawResolved.map((x: any) => x?.id).filter((id: any): id is string => typeof id === "string"))];
      const resolved = resolvedIds.map((id) => ({ id }));
      const slots: RelationSlot[] = Array.isArray(v)
        ? resolved.map((x) => ({ kind: "resolved" as const, id: x.id, direct_doc_id: true }))
        : (v?.slots ?? []);
      const text = new Y.Text();
      const deltas: any[] = [];
      resolvedIds.forEach((id: string, idx: number) => {
        if (idx > 0) deltas.push({ insert: ", " });
        deltas.push({ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: id } } });
      });
      if (deltas.length) text.applyDelta(deltas);
      return {
        value: text,
        contractValue: resolved,
        ...(slots.length ? { [pendingRelationsKey]: slots } : {}),
      };
    },
  },
  files: {
    ...writable(
      "attachment",
      (v, c, ctx): EncodedFileEntry[] => {
        if (!Array.isArray(v)) invalid(`Property "${c.name}" requires files.`);
        const inferMime = (name: string) => {
          const ext = name.split(".").pop()?.toLowerCase() ?? "";
          const map: Record<string, string> = {
            png: "image/png",
            jpg: "image/jpeg",
            jpeg: "image/jpeg",
            gif: "image/gif",
            webp: "image/webp",
            svg: "image/svg+xml",
            avif: "image/avif",
            bmp: "image/bmp",
            pdf: "application/pdf",
            txt: "text/plain",
            md: "text/markdown",
            csv: "text/csv",
            json: "application/json",
            mp4: "video/mp4",
            webm: "video/webm",
          };
          return map[ext];
        };
        return v.map((x) => {
          const source =
            typeof x === "string"
              ? x
              : x?.type === "file_upload" && x.file_upload?.id
                ? `file://${x.file_upload.id}`
                : (x?.file?.url ?? x?.external?.url ?? x?.url);
          if (typeof source !== "string" || !/^(file|https?):\/\//.test(source))
            invalid(`Property "${c.name}" requires file references.`);
          const explicitName = typeof x === "object" && x !== null && typeof x.name === "string" ? x.name.trim() : "";
          const explicitMime = typeof x === "object" && x !== null && typeof x.mime === "string" ? x.mime.trim() : "";
          if (source.startsWith("file://")) {
            const info = ctx.resolveFileInfo
              ? ctx.resolveFileInfo(source)
              : { key: ctx.resolveFile?.(source) ?? source.slice(7) };
            const name = explicitName || info.name || info.key;
            const mime = explicitMime || info.mime || inferMime(name);
            return { ref: `file://${info.key}`, key: info.key, name, ...(mime ? { mime } : {}) };
          }
          if (c.type !== "rich-text") {
            ctx.warnings?.push({
              code: "file_external_url_not_stored",
              message: `Property "${c.name}" has external URL "${source}", which AFFiNE's Attachment column cannot store as a workspace blob. Upload the file first to store it natively.`,
            });
          }
          const urlName = explicitName || source.split("/").pop()?.split("?")[0] || "file";
          return { ref: source, name: urlName, ...(explicitMime ? { mime: explicitMime } : {}) };
        });
      },
      (v) => {
        const value = plain(v);
        if (Array.isArray(value)) {
          return value.map((item) => (typeof item === "string" ? item : item?.ref ?? `file://${item?.id}`));
        }
        if (value && typeof value === "object") {
          const entries = Object.values(value).filter(
            (e: any) => e && typeof e === "object" && typeof e.id === "string",
          ) as Array<{ id: string; order?: string }>;
          // Match fractional-indexing 3.2.0 strict ASCII code-point order ('0'<'9'<'A'<'Z'<'a'<'z'), not localeCompare.
          entries.sort((a, b) => {
            const ao = String(a.order ?? "");
            const bo = String(b.order ?? "");
            return ao < bo ? -1 : ao > bo ? 1 : 0;
          });
          return entries.map((e) => `file://${e.id}`);
        }
        if (typeof value !== "string") return value ?? [];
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
    store: (v: EncodedFileEntry[] | string[]) => {
      const entries: EncodedFileEntry[] = (v ?? []).map((item) =>
        typeof item === "string"
          ? item.startsWith("file://")
            ? { ref: item, key: item.slice(7), name: item.slice(7) }
            : { ref: item, name: item }
          : item,
      );
      // Generate valid fractional-indexing 3.2.0 base-62 order keys ("a0", "a1", ..., "az", "b00", ...)
      // with no trailing zeros in the fractional part so AFFiNE 0.27.5 can append attachments natively.
      const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
      const orderKey = (index: number) => {
        let rem = index;
        let width = 1;
        let capacity = 62;
        while (rem >= capacity) {
          rem -= capacity;
          width++;
          capacity *= 62;
        }
        let digits = "";
        for (let i = 0; i < width; i++) {
          digits = BASE62[rem % 62] + digits;
          rem = Math.floor(rem / 62);
        }
        return String.fromCharCode(96 + width) + digits;
      };
      const nativeValue: Record<string, { id: string; name: string; mime?: string; order: string }> = {};
      let orderIndex = 0;
      for (const entry of entries) {
        if (!entry.key) continue;
        nativeValue[entry.key] = {
          id: entry.key,
          name: entry.name || entry.key,
          ...(entry.mime ? { mime: entry.mime } : {}),
          order: orderKey(orderIndex++),
        };
      }
      return {
        value: nativeValue,
        contractValue: entries.map((e) => e.ref),
      };
    },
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
