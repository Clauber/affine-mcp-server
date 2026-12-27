import * as Y from "yjs";
import { isDeepStrictEqual as same } from "node:util";
import { inlineMarkdownAttributes } from "./markdown.js";
import {
  columnAnchorKey,
  columnGroupKey,
  columnIndexKey,
  continuationKey,
  layoutPendingKey,
  parentLinkMarker,
  pendingFile,
} from "./keys.js";

// Keys drive state classification; values are defaults supplied by the Markdown constructors.
export const markdownProps: Record<string, Record<string, unknown>> = {
  "affine:paragraph": { type: "text" },
  "affine:list": { type: "bulleted", checked: false, collapsed: false, order: null },
  "affine:code": { language: null },
  "affine:callout": { icon: { type: "emoji", unicode: "💡" }, backgroundColorName: "grey" },
  "affine:image": { sourceId: "", caption: "" },
  "affine:attachment": { sourceId: "", name: "file", caption: "" },
  "affine:divider": {},
  "affine:table": {},
  "contract:columns": {},
  "contract:column": {},
};

const markdownBookkeepingProps = new Set([
  "contractPadding",
  columnAnchorKey,
  columnGroupKey,
  columnIndexKey,
  "contractFileReference",
  pendingFile,
  continuationKey,
  layoutPendingKey,
  parentLinkMarker,
]);

// Values supplied by AFFiNE 0.27.4 on first open, or by our block constructors.
const defaults: Record<string, Record<string, unknown>> = {
  "affine:paragraph": { collapsed: false },
  "affine:code": { caption: "", wrap: false },
  "affine:image": { width: 0, height: 0, index: "a0", xywh: "[0,0,0,0]", lockedBySelf: false, rotate: 0, size: -1 },
  "affine:attachment": {
    size: 0,
    type: "application/octet-stream",
    style: "horizontalThin",
    caption: "",
    embed: false,
    index: "a0",
    xywh: "[0,0,0,0]",
    lockedBySelf: false,
    rotate: 0,
    footnoteIdentifier: null,
  },
  "affine:note": {
    hidden: false,
    lockedBySelf: false,
    background: "var(--affine-background-primary-color)",
    edgeless: {
      style: { borderRadius: 8, borderSize: 4, borderStyle: "none", shadowType: "--affine-note-shadow-box" },
    },
  },
};
// AFFiNE 0.27.4 plays an attachment inline when embed is true, its type starts with video/ and its
// size is the real byte count, at most FileSizeLimitService.maxFileSize (2 GiB).
const maxEmbedBytes = 0x80000000;
export const isPlayableVideo = (type: unknown, size: unknown) =>
  typeof type === "string" && type.startsWith("video/") && typeof size === "number" && size > 0 && size <= maxEmbedBytes;
const contractProps: Record<string, Set<string>> = {
  "affine:attachment": new Set(["type", "size"]),
  "affine:image": new Set(["size"]),
  "affine:note": new Set(["xywh", "index", "displayMode"]),
};

export type TableProp =
  | { kind: "cell"; row: string; column: string; field: string }
  | { kind: "axis"; axis: "rows" | "columns"; id: string; field: string };

export const mediaSystemProps: Record<string, string[]> = {
  "affine:image": ["size", "width", "height"],
  "affine:attachment": ["size", "type", "style", "embed"],
};

/** All table state and edit planning use this parser. */
export function tableProp(key: string): TableProp | undefined {
  const prop = key.replace(/^prop:/, "");
  const cell = prop.match(/^cells\.([^:]+):([^.]+)\.(.+)$/);
  if (cell) return { kind: "cell", row: cell[1], column: cell[2], field: cell[3] };
  const axis = prop.match(/^(rows|columns)\.([^.]+)\.(.+)$/);
  if (axis) return { kind: "axis", axis: axis[1] as "rows" | "columns", id: axis[2], field: axis[3] };
  return undefined;
}
const plain = (value: unknown) => (value instanceof Y.AbstractType ? value.toJSON() : value);
export const tableLayoutField = (p: TableProp) => p.kind === "axis" && ["rowId", "columnId", "order"].includes(p.field);

/**
 * Each state item of rich text with each value it holds and how many times; marks adds the attributes
 * Markdown can express. A value counts once per range holding it, and a page reference once per marker
 * character, so removing one of several identical occurrences is a difference.
 */
type Snapshot = Map<string, Map<string, number>>;
function textSnapshot(deltas: { insert?: any; attributes?: Record<string, any> }[], marks = false, prefix = ""): Snapshot {
  const state: Snapshot = new Map();
  const add = (item: string, value: unknown, count = 1) => {
    const values = state.get(prefix + item) ?? new Map<string, number>(),
      json = canonicalJson(value);
    values.set(json, (values.get(json) ?? 0) + count);
    state.set(prefix + item, values);
  };
  let previous: Record<string, any> = {};
  for (const delta of deltas) {
    const attributes = delta.attributes ?? {},
      length = typeof delta.insert === "string" ? delta.insert.length : 1;
    if (typeof delta.insert !== "string") add("embedded text object", delta.insert);
    for (const [key, value] of Object.entries(attributes)) {
      const reference = key === "reference" && value && typeof value === "object";
      if (!reference && same(previous[key], value)) continue;
      if (!inlineMarkdownAttributes.has(key) || marks)
        add("text attribute " + key, reference ? { type: value.type, pageId: value.pageId } : value, reference ? length : 1);
      if (reference)
        for (const [extra, detail] of Object.entries(value))
          if (!["type", "pageId", "contractLabel"].includes(extra)) add("reference " + extra, detail, length);
    }
    previous = attributes;
  }
  return state;
}

export const nativeTextState = (deltas: { insert?: any; attributes?: Record<string, any> }[]): string[] => [
  ...textSnapshot(deltas).keys(),
];

/**
 * The user-authored state of a block, each item with its values as JSON: everything Markdown cannot
 * express, or with marks also the text marks it can. The native-state guard compares two snapshots.
 */
export function nativeSnapshot(
  block: Y.Map<any>,
  options: { retainedProps?: ReadonlySet<string>; marks?: boolean } = {},
): Snapshot {
  const flavour = block.get("sys:flavour");
  const state: Snapshot = new Map();
  for (const [key, value] of block.entries()) {
    const prop = key.replace(/^prop:/, "");
    if (value === undefined || options.retainedProps?.has(prop)) continue;
    if (/^(sys:|meta:)/.test(prop) || markdownBookkeepingProps.has(prop)) continue;
    const cell = flavour === "affine:table" ? tableProp(prop) : undefined;
    if ((prop === "text" || (cell?.kind === "cell" && cell.field === "text")) && value instanceof Y.Text) {
      for (const [item, values] of textSnapshot(value.toDelta(), options.marks, key + " ")) state.set(item, values);
      continue;
    }
    if (Object.hasOwn(markdownProps[flavour] ?? {}, prop) || (cell && tableLayoutField(cell))) continue;
    const fallback = defaults[flavour],
      json = plain(value);
    // The contract plays a stored video inline and shows any other file as a card, so only the other choice is state.
    if (flavour === "affine:attachment" && prop === "embed") {
      if (json !== isPlayableVideo(block.get("prop:type"), block.get("prop:size")))
        state.set("property " + key, new Map([[canonicalJson(json), 1]]));
      continue;
    }
    if (contractProps[flavour]?.has(prop)) continue;
    if (prop === "comments" && json && typeof json === "object" && !Object.keys(json).length) continue;
    if (fallback && Object.hasOwn(fallback, prop) && same(json, fallback[prop])) continue;
    state.set("property " + key, new Map([[canonicalJson(json), 1]]));
  }
  return state;
}

export const nativeBlockState = (block: Y.Map<any>, retainedProps?: ReadonlySet<string>): string[] => [
  ...nativeSnapshot(block, { retainedProps }).keys(),
];

// Layout positions the writers recompute wherever a block lands, so they never tell two copies apart.
const positionalProps = new Set(["order", columnAnchorKey, columnGroupKey, columnIndexKey, continuationKey, layoutPendingKey]);
const sortedKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortedKeys)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
        )
      : value;

/** Canonical JSON with sorted object keys so Yjs/Rust map compaction cannot alter comparisons. */
export const canonicalJson = (value: unknown): string => JSON.stringify(sortedKeys(value));

// Rich text at any depth keeps its formatted ranges, which toJSON flattens to a plain string.
const exactValue = (value: unknown): unknown =>
  value instanceof Y.Text
    ? value.toDelta()
    : value instanceof Y.Map
      ? Object.fromEntries([...value.entries()].map(([key, item]) => [key, exactValue(item)]))
      : value instanceof Y.Array
        ? value.toArray().map(exactValue)
        : plain(value);

/**
 * Everything a block stores except its identity, timestamps and layout position, with exact inline deltas,
 * as JSON with sorted keys: two blocks with equal results cannot be told apart. A value equal to the default
 * AFFiNE or the Markdown constructors supply counts as unset.
 */
export function exactState(block: Y.Map<any>): string {
  const flavour = block.get("sys:flavour"),
    fallback: Record<string, unknown> = { ...markdownProps[flavour], ...defaults[flavour] };
  const state: [string, unknown][] = [];
  for (const [key, value] of block.entries()) {
    const prop = key.replace(/^prop:/, "");
    if (value === undefined || /^(sys:|meta:)/.test(prop) || positionalProps.has(prop)) continue;
    const json = exactValue(value);
    if (Object.hasOwn(fallback, prop) && same(json, fallback[prop])) continue;
    if (prop === "comments" && json && typeof json === "object" && !Object.keys(json).length) continue;
    state.push([key, json]);
  }
  return JSON.stringify(sortedKeys(state.sort(([a], [b]) => (a < b ? -1 : 1))));
}

/** Items of a snapshot that the block now holding its content no longer holds with every value, as often. */
export const droppedState = (before: Snapshot, after?: Snapshot): string[] =>
  [...before]
    .filter(([item, values]) => [...values].some(([value, count]) => (after?.get(item)?.get(value) ?? 0) < count))
    .map(([item]) => item);

/** Items of the later snapshot holding a value the earlier one never held: state that arrived from elsewhere. */
export const gainedState = (before: Snapshot, after: Snapshot): string[] =>
  [...after].filter(([item, values]) => [...values.keys()].some((value) => !before.get(item)?.has(value))).map(([item]) => item);

// Compare content across Markdown block kinds, including paragraph-to-list conversions.
export const markdownBlockMarker = /^\s*(?:#{1,6}\s+|>\s*|(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?)/m;

export const markdownContent = (markdown: string) =>
  markdown
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(new RegExp(markdownBlockMarker.source, "gm"), "")
    .replace(/<\/?(?:columns|column|details|summary|callout)\b[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
