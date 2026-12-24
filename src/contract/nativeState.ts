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
    edgeless: {
      style: { borderRadius: 8, borderSize: 4, borderStyle: "none", shadowType: "--affine-note-shadow-box" },
    },
  },
};
const contractProps: Record<string, Set<string>> = {
  "affine:attachment": new Set(["type", "size", "embed"]),
  "affine:image": new Set(["size"]),
  "affine:note": new Set(["xywh", "index", "background", "displayMode"]),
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
export const tableLayoutField = (p: TableProp) => p.kind === "axis" && ["rowId", "columnId", "order"].includes(p.field);

export function nativeTextState(deltas: { insert?: any; attributes?: Record<string, any> }[]): string[] {
  const state = new Set<string>();
  for (const delta of deltas) {
    if (typeof delta.insert !== "string") state.add("embedded text object");
    for (const [key, value] of Object.entries(delta.attributes ?? {})) {
      if (!inlineMarkdownAttributes.has(key)) state.add("text attribute " + key);
      if (key === "reference" && value && typeof value === "object")
        for (const extra of Object.keys(value))
          if (!["type", "pageId", "contractLabel"].includes(extra)) state.add("reference " + extra);
    }
  }
  return [...state];
}

export function nativeBlockState(block: Y.Map<any>, retainedProps?: ReadonlySet<string>): string[] {
  const flavour = block.get("sys:flavour");
  const state: string[] = [];
  for (const [key, value] of block.entries()) {
    const prop = key.replace(/^prop:/, "");
    if (value === undefined || retainedProps?.has(prop)) continue;
    if (/^(sys:|meta:)/.test(prop) || markdownBookkeepingProps.has(prop)) continue;
    const cell = flavour === "affine:table" ? tableProp(prop) : undefined;
    if ((prop === "text" || (cell?.kind === "cell" && cell.field === "text")) && value instanceof Y.Text) {
      state.push(...nativeTextState(value.toDelta()).map((item) => key + " " + item));
      continue;
    }
    if (Object.hasOwn(markdownProps[flavour] ?? {}, prop) || (cell && tableLayoutField(cell))) continue;
    if (contractProps[flavour]?.has(prop)) continue;
    const fallback = defaults[flavour];
    const plain = value instanceof Y.AbstractType ? value.toJSON() : value;
    if (prop === "comments" && plain && typeof plain === "object" && !Object.keys(plain).length) continue;
    if (fallback && Object.hasOwn(fallback, prop) && same(plain, fallback[prop])) continue;
    state.push("property " + key);
  }
  return state;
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
