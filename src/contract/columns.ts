import * as Y from "yjs";
import { isDeepStrictEqual as same } from "node:util";
import { generateNKeysBetween } from "fractional-indexing";
import { children, isTextNote, newBlock, pageFor } from "../affine/contractSession.js";
import type { Warning } from "./errors.js";
import { columnAnchorKey, columnGroupKey, columnIndexKey, continuationKey, layoutPendingKey } from "./keys.js";
import { droppedState, nativeSnapshot } from "./nativeState.js";

// AFFiNE 0.27.4 has no column block, so a Notion column group is one note per column. Page mode shows
// notes one after another in page order, so the text note is split at each group: the text before a
// group ends with the group's anchor paragraph, the group's column notes follow, and the text after it
// lives in a continuation note. Edgeless shows the same notes stacked, each group side by side.

const textWidth = 800,
  columnGap = 20,
  rowGap = 40,
  notePadding = 48,
  titleHeight = 96;
const columnWidth = (count: number) => (count <= 3 ? 400 : count === 4 ? 300 : 200);
const prop = (block: Y.Map<any> | undefined, key: string) => block?.get("prop:" + key);
const isNote = (block: unknown): block is Y.Map<any> => block instanceof Y.Map && block.get("sys:flavour") === "affine:note";
const textOf = (block: Y.Map<any> | undefined) => {
  const text = prop(block, "text");
  return text instanceof Y.Text ? text.toString() : "";
};
const defaultBackground = "var(--affine-background-primary-color)";
/** The background a note shows, which every block in it inherits. */
export const noteBackground = (note: Y.Map<any>) => {
  const value = prop(note, "background") ?? defaultBackground;
  return value instanceof Y.AbstractType ? value.toJSON() : value;
};
export type TextCopy = { id: string; background: unknown };

/**
 * Pairs text that left blocks, grouped by content key, with text that landed in notes, one to one and on the
 * same background first. Returns each left copy whose text landed on another background.
 */
export function backgroundMoves(left: Map<string, TextCopy[]>, landed: { key: string; background: unknown }[]) {
  const moved: TextCopy[] = [];
  for (const exact of [true, false])
    for (const { key, background } of landed.splice(0)) {
      const copies = left.get(key) ?? [],
        at = copies.findIndex((copy) => !exact || same(copy.background, background));
      if (at < 0) landed.push({ key, background });
      else if (exact) copies.splice(at, 1);
      else moved.push(...copies.splice(at, 1));
    }
  return moved;
}

const setProp = (block: Y.Map<any>, key: string, value: unknown) => {
  if (block.get("prop:" + key) !== value) block.set("prop:" + key, value);
};

/** Rough rendered height of a block at a content width, kept on the high side so notes do not overlap. */
function blockHeight(blocks: Y.Map<any>, id: string, width: number): number {
  const block = blocks.get(id);
  if (!block) return 0;
  const flavour = String(block.get("sys:flavour") ?? ""),
    lines =(lineHeight: number) =>
      Math.max(1, ...textOf(block).split("\n").map((line) => Math.ceil((line.length * 8) / width))) * lineHeight;
  let own = 40;
  if (flavour === "affine:paragraph") own = lines(/^h[1-3]$/.test(prop(block, "type")) ? 40 : 26) + 8;
  else if (flavour === "affine:list") own = lines(26) + 6;
  else if (flavour === "affine:code") own = textOf(block).split("\n").length * 22 + 48;
  else if (flavour === "affine:image") {
    const w = prop(block, "width"),
      h = prop(block, "height");
    own = (w > 0 && h > 0 ? (Math.min(width, w) * h) / w : width * 0.75) + 40;
  } else if (flavour === "affine:attachment") own = prop(block, "embed") ? width * 0.75 + 56 : 76;
  else if (flavour === "affine:table") own = 40 * [...block.keys()].filter((k) => k.endsWith(".rowId")).length + 24;
  else if (flavour === "affine:database") own = 320;
  else if (flavour === "affine:bookmark" || flavour.startsWith("affine:embed-")) own = 130;
  return own + children(block).reduce((sum, child) => sum + blockHeight(blocks, child, width - 24), 0);
}
const noteHeight = (blocks: Y.Map<any>, note: Y.Map<any>, width: number) =>
  Math.ceil(1.15 * children(note).reduce((sum, id) => sum + blockHeight(blocks, id, width - notePadding), notePadding));

function firstText(blocks: Y.Map<any>, block: Y.Map<any> | undefined): string {
  const own = textOf(block).trim() || String(prop(block, "caption") || prop(block, "name") || "").trim();
  return own || children(block ?? new Y.Map()).map((id) => firstText(blocks, blocks.get(id))).find(Boolean) || "";
}

/**
 * Splits text notes at column anchors, orders page notes as text, columns, text, and stacks their
 * bounds. Idempotent. Returns one warning for each column group whose layout this call changed.
 */
export function layoutColumns(blocks: Y.Map<any>): Warning[] {
  const columns = new Map<string, Y.Map<any>[]>();
  let continued = false;
  for (const block of blocks.values()) {
    if (!isNote(block)) continue;
    const group = prop(block, columnGroupKey);
    if (group) columns.set(group, [...(columns.get(group) ?? []), block]);
    continued ||= Boolean(prop(block, continuationKey));
  }
  // A page without column layout is left as it is, so the legacy tools can call this on any doc.
  if (!columns.size && !continued) return [];
  for (const notes of columns.values()) notes.sort((a, b) => prop(a, columnIndexKey) - prop(b, columnIndexKey));
  const page = pageFor(blocks),
    pageChildren = page.get("sys:children") as Y.Array<string>;
  const notesOnPage = () => children(page).map((id) => blocks.get(id)!);
  const continuation = (group: string) => notesOnPage().find((b) => isNote(b) && prop(b, continuationKey) === group);
  // Only an anchor directly in a text note can split it; a group nested in a callout or toggle keeps its place.
  const anchors = () => {
    const found = new Map<string, Y.Map<any>>();
    for (const note of notesOnPage().filter(isTextNote))
      for (const id of children(note)) {
        const group = prop(blocks.get(id), columnAnchorKey);
        if (group && columns.has(group)) found.set(group, note);
      }
    return found;
  };
  // Where a group sits, not its exact bounds, so text edits that only change heights do not warn.
  // A group the Markdown just created is still marked pending until this pass places it.
  const signature = (group: string, owner?: Y.Map<any>) =>
    JSON.stringify([
      owner && children(page).indexOf(owner.get("sys:id")),
      columns.get(group)!.map((note) => children(page).indexOf(note.get("sys:id"))),
      continuation(group)?.get("sys:id"),
      columns.get(group)!.some((note) => prop(note, layoutPendingKey)),
    ]);
  const before = new Map([...anchors()].map(([group, owner]) => [group, signature(group, owner)]));
  const warnings: Warning[] = [];

  // 1. Each anchor ends its text note; what follows it moves to the start of the group's continuation note.
  for (let split = true; split; ) {
    split = false;
    for (const note of notesOnPage().filter(isTextNote)) {
      const ids = children(note),
        at = ids.findIndex((id) => columns.has(prop(blocks.get(id), columnAnchorKey)));
      if (at < 0 || at === ids.length - 1) continue;
      const group = prop(blocks.get(ids[at]), columnAnchorKey),
        moved = ids.slice(at + 1);
      let next = continuation(group);
      // Moved text keeps the background it shows, so a continuation with another one becomes an ordinary text note.
      if (next && !same(noteBackground(next), noteBackground(note))) {
        next.delete("prop:" + continuationKey);
        warnings.push({
          code: "native_state_preserved",
          message: `Note "${next.get("sys:id")}" stays a separate text note, because the text moving after its column group has another background.`,
        });
        next = undefined;
      }
      if (!next) {
        const id = crypto.randomUUID();
        next = newBlock(
          "affine:note",
          {
            displayMode: "both",
            xywh: "[0,0,800,100]",
            index: "a0",
            hidden: false,
            background: prop(note, "background") ?? defaultBackground,
            [continuationKey]: group,
          },
          id,
        );
        blocks.set(id, next);
        pageChildren.insert(children(page).indexOf(note.get("sys:id")) + 1, [id]);
      }
      (note.get("sys:children") as Y.Array<string>).delete(at + 1, moved.length);
      (next.get("sys:children") as Y.Array<string>).insert(0, moved);
      split = true;
      break;
    }
  }
  // 2. A continuation whose group is gone merges into the text note before it; an empty one is removed.
  // One whose native state, such as comments or its own background, the merge would drop stays as an
  // ordinary text note instead.
  const owners = anchors();
  for (const note of notesOnPage()) {
    const group = prop(note, continuationKey);
    if (!group || (owners.has(group) && children(note).length)) continue;
    const previous = notesOnPage().slice(0, children(page).indexOf(note.get("sys:id"))).filter(isTextNote).at(-1);
    const state = droppedState(nativeSnapshot(note), previous && nativeSnapshot(previous));
    // Merged content takes the previous note's background, so a difference either way is state, defaults included.
    if (previous && children(note).length && !same(noteBackground(note), noteBackground(previous)) && !state.includes("property prop:background"))
      state.push("property prop:background");
    if (state.length) {
      if (owners.has(group)) continue;
      note.delete("prop:" + continuationKey);
      warnings.push({
        code: "native_state_preserved",
        message: `Note "${note.get("sys:id")}" stays a separate text note after its column group was removed, because it carries ${state.join(", ")}.`,
      });
      continue;
    }
    if (children(note).length && !previous) {
      note.delete("prop:" + continuationKey);
      continue;
    }
    if (previous) (previous.get("sys:children") as Y.Array<string>).push(children(note));
    pageChildren.delete(children(page).indexOf(note.get("sys:id")), 1);
    blocks.delete(note.get("sys:id"));
  }

  // 3. Page order: each text note, then the group its anchor ends, then that group's continuation.
  const order: string[] = [],
    chained = new Set(
      [...owners.keys()].flatMap((group) => [
        ...columns.get(group)!.map((note) => note.get("sys:id")),
        continuation(group)?.get("sys:id"),
      ]),
    );
  const emit = (id: string) => {
    if (order.includes(id)) return;
    order.push(id);
    const block = blocks.get(id),
      group = block && prop(blocks.get(children(block).at(-1) ?? ""), columnAnchorKey);
    if (!block || owners.get(group) !== block) return;
    order.push(...columns.get(group)!.map((note) => note.get("sys:id")));
    const next = continuation(group);
    if (next) emit(next.get("sys:id"));
  };
  for (const id of children(page)) if (!chained.has(id)) emit(id);
  for (const id of children(page)) if (!order.includes(id)) order.push(id);
  if (order.join() !== children(page).join()) {
    pageChildren.delete(0, pageChildren.length);
    pageChildren.insert(0, order);
  }

  // 4. Bounds and z-order: text notes full width, each group's columns side by side, stacked downward.
  const notes = order.map((id) => blocks.get(id)!).filter(isNote),
    keys = generateNKeysBetween(null, null, notes.length),
    groupOf = (note: Y.Map<any>) => (owners.has(prop(note, columnGroupKey)) ? columns.get(prop(note, columnGroupKey))! : null);
  let y = titleHeight;
  notes.forEach((note, i) => {
    // An edgeless-only note is not part of the page layout, so it keeps its own z-order.
    if (prop(note, "displayMode") === "edgeless") return;
    setProp(note, "index", keys[i]);
    const group = groupOf(note);
    if (!group) {
      // The page title renders inside the first note in edgeless, so that note starts at the top.
      const h = noteHeight(blocks, note, textWidth) + (i === 0 ? titleHeight : 0);
      setProp(note, "xywh", JSON.stringify([0, i === 0 ? 0 : y, textWidth, h]));
      y = (i === 0 ? 0 : y) + h + rowGap;
      return;
    }
    const at = group.indexOf(note),
      width = columnWidth(group.length);
    if (prop(note, layoutPendingKey)) note.delete("prop:" + layoutPendingKey);
    setProp(note, "xywh", JSON.stringify([at * (width + columnGap), y, width, noteHeight(blocks, note, width)]));
    if (at === group.length - 1) y += Math.max(...group.map((column) => noteHeight(blocks, column, width))) + rowGap;
  });

  // 5. One warning per group this call laid out, naming it by position, size and each column's first text.
  const groups = [...owners.keys()].sort(
    (a, b) => order.indexOf(columns.get(a)![0].get("sys:id")) - order.indexOf(columns.get(b)![0].get("sys:id")),
  );
  return warnings.concat(groups.flatMap((group, i) =>
    before.get(group) === signature(group, owners.get(group))
      ? []
      : [
          {
            code: "columns_stacked_in_page_mode",
            message: `Column group ${i + 1} has ${columns.get(group)!.length} columns (${columns
              .get(group)!
              .map((note) => JSON.stringify(firstText(blocks, note).slice(0, 40)))
              .join(", ")}). AFFiNE has no column block, so each column is its own note: edgeless shows them side by side, and page mode shows them stacked, one after another.`,
          },
        ],
  ));
}
