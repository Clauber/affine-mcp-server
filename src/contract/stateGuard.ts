import * as Y from "yjs";
import type { Warning } from "./errors.js";
import type { MarkdownSpan } from "./markdown.js";
import { tableAxes } from "./markdown.js";
import { droppedState, gainedState, nativeBlockState, nativeSnapshot } from "./nativeState.js";
import { shownBackgrounds } from "./columns.js";

// The whole-page native-state invariant. Before a write, each block's state is taken by ID, with the note
// background it shows. The plan reports every state a removed or rewritten block drops and refuses what
// needs permission; after the write, the committed page is compared by ID again.

type Snapshot = ReturnType<typeof nativeSnapshot>;
export type Losses = Map<string, { state: Set<string>; requiresPermission: boolean; ambiguous?: boolean }>;

export function recreationKey(block: Y.Map<any>): string | undefined {
  const flavour = block.get("sys:flavour");
  if (
    !["affine:paragraph", "affine:list", "affine:code", "affine:callout", "affine:table", "affine:latex"].includes(
      flavour,
    )
  ) {
    for (const prop of ["sourceId", "pageId", "url"]) {
      const identity = block.get("prop:" + prop);
      if (identity) return JSON.stringify([prop, identity]);
    }
    return undefined;
  }
  const text = (value: unknown): string =>
    value instanceof Y.Text
      ? value
          .toDelta()
          .map((delta: any) =>
            delta.attributes?.reference?.type === "LinkedPage"
              ? "\uFFFC" + delta.attributes.reference.pageId
              : typeof delta.insert === "string"
                ? delta.insert
                : JSON.stringify(delta.insert),
          )
          .join("")
      : String(value ?? "");
  const content =
    flavour === "affine:table"
      ? tableAxes(block, "rows")
          .flatMap((row) => tableAxes(block, "columns").map((col) => text(block.get(`prop:cells.${row}:${col}.text`))))
          .join(" ")
      : text(block.get("prop:text") ?? block.get("prop:latex"));
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized ? "text:" + normalized : undefined;
}

/**
 * Each removed block's state is dropped. Text that leaves a block, by its removal or a rewrite, can reappear
 * in a created or rewritten block. A removed block whose exact text reappears needs permission to drop its
 * state, and text that reappears in a note with another background drops the background it showed. Copies
 * pair on the same background first, so only text that leaves its background is reported.
 */
export function classifyRemovals(
  blocks: Y.Map<Y.Map<any>>,
  holders: Map<string, Y.Map<any>>,
  removed: Map<string, MarkdownSpan>,
  rewritten: Iterable<string>,
  retainedProps: Map<string, Set<string>>,
  recordLoss: (id: string, state: string[], requiresPermission?: boolean) => void,
  shownBefore: Map<string, string>,
  plannedBackground: (id: string) => string | undefined,
) {
  const recreations = new Map<string, (string | undefined)[]>();
  for (const [id, block] of holders) {
    const key = recreationKey(block);
    if (key !== undefined) recreations.set(key, (recreations.get(key) ?? []).concat(plannedBackground(id)));
  }
  const sources = [...removed.keys(), ...rewritten].map((id) => [id, recreationKey(blocks.get(id)!)] as const);
  const copy = new Map<string, string | undefined>();
  for (const exact of [true, false])
    for (const [id, key] of sources) {
      const copies = key === undefined || copy.has(id) ? [] : (recreations.get(key) ?? []);
      const at = copies.findIndex((shown) => !exact || shown === shownBefore.get(id));
      if (at >= 0) copy.set(id, copies.splice(at, 1)[0]);
    }
  for (const [id] of sources) {
    const node = removed.get(id),
      state = node ? nativeBlockState(blocks.get(id)!, retainedProps.get(id)) : [];
    if (node?.opaque) state.push("native block content");
    const shown = shownBefore.get(id);
    if (copy.has(id) && shown !== undefined && copy.get(id) !== shown) state.push(`note background ${shown}`);
    recordLoss(id, state, copy.has(id));
  }
}

/**
 * The page-wide check on the committed result, by block ID. A kept block shows the background it showed, a
 * rewritten one only loses state, and a created one holds nothing beyond its Markdown except what the plan
 * carried into it from a removed copy. Only rewrites and creations touch a block's own state. The plan
 * reports and refuses these before writing, so anything named here is a state the plan missed.
 */
export function committedStateWarnings(
  blocks: Y.Map<Y.Map<any>>,
  losses: Losses,
  shownBefore: Map<string, string>,
  rewritten: Map<string, Snapshot>,
  createdState: Map<string, Snapshot>,
  carried: Map<string, Set<string>>,
): Warning[] {
  const result: Warning[] = [];
  const reported = (id: string, item: string) =>
    !!losses.get(id)?.state.has(item) || !!losses.get(id)?.state.has(item.replace(/^\S+ /, ""));
  const shownAfter = shownBackgrounds(blocks);
  for (const [id, shown] of shownBefore) {
    const now = shownAfter.get(id);
    if (now !== undefined && now !== shown && !reported(id, `note background ${shown}`))
      result.push({ code: "native_state_dropped", message: `Block "${id}" lost note background ${shown}.` });
  }
  const changes: [string, Snapshot, Set<string>][] = [
    ...[...rewritten].map(([id, before]): [string, Snapshot, Set<string>] => [id, before, new Set()]),
    ...[...createdState].map(([id, before]): [string, Snapshot, Set<string>] => [id, before, carried.get(id) ?? new Set()]),
  ];
  for (const [id, before, allowed] of changes) {
    const block = blocks.get(id);
    if (!block) continue;
    const after = nativeSnapshot(block),
      lost = droppedState(before, after).filter((item) => !reported(id, item)),
      gained = gainedState(before, after).filter((item) => !allowed.has(item.replace(/^property prop:/, "")));
    if (lost.length) result.push({ code: "native_state_dropped", message: `Block "${id}" lost ${lost.join(", ")}.` });
    if (gained.length)
      result.push({ code: "native_state_dropped", message: `Block "${id}" gained ${gained.join(", ")}, which it did not hold.` });
  }
  return result;
}
