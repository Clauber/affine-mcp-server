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
const contractProps: Record<string, Set<string>> = {
  "affine:attachment": new Set(["type", "size", "embed"]),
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
      json = JSON.stringify(value);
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
    if (contractProps[flavour]?.has(prop)) continue;
    const fallback = defaults[flavour],
      json = plain(value);
    if (prop === "comments" && json && typeof json === "object" && !Object.keys(json).length) continue;
    if (fallback && Object.hasOwn(fallback, prop) && same(json, fallback[prop])) continue;
    state.set("property " + key, new Map([[JSON.stringify(json), 1]]));
  }
  return state;
}

export const nativeBlockState = (block: Y.Map<any>, retainedProps?: ReadonlySet<string>): string[] => [
  ...nativeSnapshot(block, { retainedProps }).keys(),
];

/** Items of a snapshot that the block now holding its content no longer holds with every value, as often. */
export const droppedState = (before: Snapshot, after?: Snapshot): string[] =>
  [...before]
    .filter(([item, values]) => [...values].some(([value, count]) => (after?.get(item)?.get(value) ?? 0) < count))
    .map(([item]) => item);

/** What Markdown can express of a block: its flavour, Markdown properties, marked text and target. */
function markdownShape(block: Y.Map<any>): string | undefined {
  const flavour = block.get("sys:flavour");
  // Table and database state is keyed by row and column IDs that a rebuild does not keep.
  if (["affine:table", "affine:database", "affine:note"].includes(flavour)) return undefined;
  const text = block.get("prop:text"),
    runs: [unknown, [string, unknown][]][] = [];
  for (const { insert, attributes = {} } of text instanceof Y.Text ? text.toDelta() : []) {
    const marks = Object.entries(attributes as Record<string, any>)
      .filter(([key]) => inlineMarkdownAttributes.has(key))
      .map(([key, value]): [string, unknown] => [key, key === "reference" ? { type: value.type, pageId: value.pageId } : value])
      .sort(([a], [b]) => a.localeCompare(b));
    const last = runs.at(-1);
    if (last && typeof last[0] === "string" && typeof insert === "string" && same(last[1], marks)) last[0] += insert;
    else runs.push([insert, marks]);
  }
  const props = Object.entries(markdownProps[flavour] ?? {}).map(([key, value]) => plain(block.get("prop:" + key)) ?? value);
  return JSON.stringify([flavour, props, ["sourceId", "pageId", "url"].map((key) => block.get("prop:" + key)), runs]);
}

/**
 * Captures the state that blocks about to be removed hold beyond Markdown. The returned restore gives it
 * to the first unused created block of the same Markdown shape, so an identical rebuild keeps it, and
 * names each removed block whose state no created block holds.
 */
export function captureRemovedState(blocks: Y.Map<any>, ids: string[]): (created: string[]) => string[] {
  const removed = ids.flatMap((id) => {
    const block = blocks.get(id);
    const before = block instanceof Y.Map ? nativeSnapshot(block) : undefined;
    if (!before?.size) return [];
    const text = block.get("prop:text");
    return [
      {
        id,
        before,
        shape: markdownShape(block),
        props: [...block.entries()]
          .filter(([key]) => before.has("property " + key))
          .map(([key, value]): [string, unknown] => [key, value instanceof Y.AbstractType ? value.clone() : value]),
        delta: text instanceof Y.Text && [...before.keys()].some((item) => item.startsWith("prop:text ")) ? text.toDelta() : undefined,
      },
    ];
  });
  return (created) => {
    const pool = new Map<string, Y.Map<any>[]>();
    for (const block of created.map((id) => blocks.get(id))) {
      const shape = block instanceof Y.Map ? markdownShape(block) : undefined;
      if (shape !== undefined) pool.set(shape, [...(pool.get(shape) ?? []), block]);
    }
    return removed.flatMap(({ id, before, shape, props, delta }) => {
      const target = shape === undefined ? undefined : pool.get(shape)?.shift();
      if (target) {
        for (const [key, value] of props) target.set(key, value);
        const text = target.get("prop:text");
        if (delta && text instanceof Y.Text) {
          text.delete(0, text.length);
          text.applyDelta(delta);
        }
      }
      const lost = droppedState(before, target && nativeSnapshot(target));
      return lost.length ? [`Block "${id}" lost ${lost.join(", ")}.`] : [];
    });
  };
}

// Compare content across Markdown block kinds, including paragraph-to-list conversions.
export const markdownBlockMarker = /^\s*(?:#{1,6}\s+|>\s*|(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?)/m;

export const markdownContent = (markdown: string) =>
  markdown
    .replace(/^\s*(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(new RegExp(markdownBlockMarker.source, "gm"), "")
    .replace(/<\/?(?:columns|column|details|summary|callout)\b[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
