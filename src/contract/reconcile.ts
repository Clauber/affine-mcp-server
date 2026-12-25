import * as Y from "yjs";
import { isDeepStrictEqual } from "node:util";
import {
  attach,
  children,
  ensureNote,
  findNote,
  newBlock,
  pageFor,
  pageNote,
  type MarkdownSession,
} from "../affine/contractSession.js";
import { invalid, type Warning } from "./errors.js";
import { parentLinkMarker, preserveToken, preserveTokenPattern } from "./keys.js";
import { pageIsTrashed } from "../affine/metadata.js";
import { plain } from "./properties.js";
import {
  insertContractBlocks,
  markdownOf,
  parseContractMarkdown,
  codeRanges,
  blockTagAt,
  unsupportedPlaceholder,
  unsupportedMarkdownWarnings,
  tableAxes,
  inlineMarkdownAttributes,
  type ContentUpdate,
  type MarkdownSpan,
  type RenderedMarkdown,
} from "./markdown.js";

import { normalized, siblingMatches, textOperations, type Operation } from "./textDiff.js";

import {
  exactState,
  markdownProps,
  nativeBlockState,
  nativeSnapshot,
  nativeTextState,
  mediaSystemProps,
  tableProp,
  tableLayoutField,
  type TableProp,
} from "./nativeState.js";
import { columnAnchorKey, columnGroupKey, columnIndexKey, pendingFile } from "./keys.js";
import { layoutColumns, noteBackground, shownBackgrounds } from "./columns.js";
import { classifyRemovals, committedStateWarnings } from "./stateGuard.js";
import { IncomingLinksNeeded, linkedBlockIds } from "./backlinks.js";
import { legacyConstructs } from "./legacyConstructs.js";

const tablePropKept = (p: TableProp, rows: string[], columns: string[]) =>
  p.kind === "cell"
    ? rows.includes(p.row) && columns.includes(p.column)
    : (p.axis === "rows" ? rows : columns).includes(p.id);

function parsedDocument(session: MarkdownSession, markdown: string, preservedTokens?: ReadonlySet<string>) {
  const doc = new Y.Doc({ guid: crypto.randomUUID() }),
    blocks = doc.getMap<Y.Map<any>>("blocks");
  try {
    const operations = parseContractMarkdown(markdown, session, preservedTokens);
    doc.transact(() => {
      const rootId = crypto.randomUUID();
      blocks.set(rootId, newBlock("affine:page", {}, rootId));
      const note = newBlock("affine:note");
      attach(blocks, blocks.get(rootId)!, note);
      insertContractBlocks(session, blocks, note, operations);
    });
    return doc;
  } catch (error) {
    doc.destroy();
    throw error;
  }
}

function textShape(text: any) {
  if (!(text instanceof Y.Text)) return [];
  const deltas: any[] = [];
  const add = (insert: any, attributes: any = {}) => {
    if (insert === "") return;
    const previous = deltas.at(-1);
    if (
      typeof insert === "string" &&
      previous &&
      typeof previous.insert === "string" &&
      same(previous.attributes ?? {}, attributes)
    )
      previous.insert += insert;
    else deltas.push({ insert, ...(Object.keys(attributes).length ? { attributes } : {}) });
  };
  for (const delta of text.toDelta()) {
    const attributes = { ...delta.attributes };
    if (attributes.reference?.type === "LinkedPage") {
      const { contractLabel, ...reference } = attributes.reference;
      attributes.reference = {
        ...reference,
        ...(contractLabel !== undefined ? { contractLabel } : {}),
      };
      add(" ", attributes);
    } else if (
      typeof delta.insert === "string" &&
      Object.keys(attributes).length &&
      Object.keys(attributes).every((key) => inlineMarkdownAttributes.has(key)) &&
      !attributes.code
    ) {
      const leading = delta.insert.match(/^\s+/)?.[0] ?? "";
      const trailing = delta.insert.slice(leading.length).match(/\s+$/)?.[0] ?? "";
      add(leading);
      add(delta.insert.slice(leading.length, delta.insert.length - trailing.length), attributes);
      add(trailing);
    } else add(delta.insert, attributes);
  }
  return deltas;
}

function ownShape(block: Y.Map<any>, flavour: string) {
  const props = Object.fromEntries(
    Object.entries(markdownProps[flavour] ?? {}).map(([key, fallback]) => [
      key,
      plain(block.get("prop:" + key)) ?? fallback,
    ]),
  );
  if (flavour === "affine:list") {
    if (props.type !== "todo") delete props.checked;
    if (!props.collapsed || props.type !== "bulleted") delete props.collapsed;
  }
  if (flavour === "affine:table") {
    return tableAxes(block, "rows").map((row) =>
      tableAxes(block, "columns").map((col) => textShape(block.get(`prop:cells.${row}:${col}.text`))),
    );
  }
  return {
    props,
    text: textShape(block.get("prop:text")),
  };
}

const same = isDeepStrictEqual;

export type ProtectedSpan = { node: MarkdownSpan; start: number; end: number; token: string; listChild: boolean };

// Phase 1. The renderer supplies both the fetched string and exact native block spans.
function protectedSpans(rendered: RenderedMarkdown): ProtectedSpan[] {
  const result: ProtectedSpan[] = [];
  const visit = (nodes: MarkdownSpan[]) => {
    for (const node of nodes) {
      if (node.opaque)
        result.push({
          node,
          start: node.start,
          end: node.end,
          token: preserveToken(),
          listChild:
            rendered.spans.get(node.parentId)?.flavour === "affine:list" &&
            !rendered.spans.get(node.parentId)!.ownMarkdown.startsWith("<details>"),
        });
      else visit(node.children);
    }
  };
  visit(rendered.roots);
  return result;
}

// Phase 2. Validate all string edits before building any native operation.
function spliceString(
  markdown: string,
  protectedNodes: ProtectedSpan[],
  edits: { start: number; end: number; value: string }[],
) {
  const pieces: string[] = [];
  const kept: ProtectedSpan[] = [];
  let cursor = 0,
    shift = 0;
  for (const edit of edits) {
    const claimed = new Set<number>();
    for (const p of protectedNodes) {
      const overlaps = edit.start < p.end && edit.end > p.start;
      if (!overlaps) continue;
      if (markdown.slice(edit.start, edit.end) === edit.value) continue;
      if (edit.start > p.start || edit.end < p.end) {
        if (unsupportedPlaceholder.test(p.node.markdown) || /<database\b/i.test(p.node.markdown))
          invalid(`Edit partially overlaps protected block "${p.node.id}".`);
        continue;
      }
      const token = markdown.slice(p.start, p.end);
      if (!token) continue;
      let at = edit.value.indexOf(token);
      while (claimed.has(at)) at = edit.value.indexOf(token, at + token.length);
      if (at >= 0) {
        claimed.add(at);
        const start = edit.start + shift + at;
        kept.push({ ...p, start, end: start + token.length });
      }
    }
    pieces.push(markdown.slice(cursor, edit.start), edit.value);
    cursor = edit.end;
    shift += edit.value.length - (edit.end - edit.start);
  }
  for (const p of protectedNodes) {
    if (
      edits.some(
        (edit) => markdown.slice(edit.start, edit.end) !== edit.value && edit.start < p.end && edit.end > p.start,
      )
    )
      continue;
    const offset = edits
      .filter((edit) => edit.end <= p.start)
      .reduce((total, edit) => total + edit.value.length - (edit.end - edit.start), 0);
    kept.push({ ...p, start: p.start + offset, end: p.end + offset });
  }
  protectedNodes.splice(0, protectedNodes.length, ...kept.sort((a, b) => a.start - b.start));
  pieces.push(markdown.slice(cursor));
  return pieces.join("");
}

function applyStringEdits(initial: string, protectedNodes: ProtectedSpan[], updates: ContentUpdate[]) {
  let markdown = initial;
  const warnings: Warning[] = [];
  for (const update of updates) {
    if (!update.old_str) invalid("old_str must not be empty.");
    const matches: number[] = [];
    for (
      let i = markdown.indexOf(update.old_str);
      i >= 0;
      i = markdown.indexOf(update.old_str, i + update.old_str.length)
    )
      matches.push(i);
    if (!matches.length) {
      warnings.push({ code: "no_match", message: `No match for "${update.old_str}".` });
      continue;
    }
    if (matches.length > 1 && !update.replace_all_matches)
      invalid(`old_str matched ${matches.length} times. Set replace_all_matches to true.`);
    markdown = spliceString(
      markdown,
      protectedNodes,
      matches.map((start) => ({ start, end: start + update.old_str.length, value: update.new_str })),
    );
  }
  return { markdown, warnings };
}

function maskProtected(markdown: string, protectedNodes: ProtectedSpan[]) {
  const pieces: string[] = [];
  let cursor = 0;
  for (const p of protectedNodes) {
    pieces.push(
      markdown.slice(cursor, p.start),
      (p.node.markdown.match(/^[ \t]*/)?.[0] ?? "") + (p.listChild ? "- " : "") + p.token,
    );
    cursor = p.end;
  }
  pieces.push(markdown.slice(cursor));
  return pieces.join("");
}

function ownDocument(session: MarkdownSession, node: MarkdownSpan) {
  const indent = node.ownMarkdown.match(/^ */)?.[0].length ?? 0;
  let own = node.ownMarkdown
    .split("\n")
    .map((line) => line.slice(indent))
    .join("\n");
  if (node.flavour === "affine:callout") own += "</callout>";
  if (node.ownMarkdown.startsWith("<details>")) own += "</details>";
  return parsedDocument(session, own);
}

function pageReferences(block: Y.Map<any>) {
  const references = new Set<string>();
  if (
    ["affine:embed-linked-doc", "affine:embed-synced-doc"].includes(block.get("sys:flavour")) &&
    block.get("prop:pageId")
  )
    references.add(block.get("prop:pageId"));
  for (const value of block.values()) {
    if (!(value instanceof Y.Text)) continue;
    for (const delta of value.toDelta()) {
      const reference = delta.attributes?.reference;
      if (reference?.type === "LinkedPage") references.add(reference.pageId);
    }
  }
  return references;
}

function operationPlan(
  session: MarkdownSession,
  docId: string,
  doc: Y.Doc,
  rendered: RenderedMarkdown,
  markdown: string,
  protectedNodes: ProtectedSpan[],
  replacing: boolean,
  built?: Y.Doc,
) {
  const blocks = doc.getMap<Y.Map<any>>("blocks");
  const parsed =
    built ?? parsedDocument(session, maskProtected(markdown, protectedNodes), new Set(protectedNodes.map((p) => p.token)));
  try {
    const source = parsed.getMap<Y.Map<any>>("blocks"),
      next = markdownOf(session, parsed, docId);
    const preserved = new Map(protectedNodes.map((p) => [p.token, p.node]));
    const restore = (nodes: MarkdownSpan[]) =>
      nodes.map((node) => {
        const old = preserved.get(source.get(node.id)?.get("prop:text")?.toString());
        if (old) return old;
        for (const match of node.ownMarkdown.matchAll(new RegExp(preserveTokenPattern, "g")))
          if (preserved.has(match[0])) invalid("Unsupported native tokens must remain intact in their original block.");
        node.children = restore(node.children);
        return node;
      });
    // Each mask token survives parsing as the block text, so it restores exactly one native block.
    const nextRoots = restore(next.roots);
    // Blocks another writer built carry no protected tokens, so an opaque block matches one with the same Markdown.
    const keyOpaque = (nodes: MarkdownSpan[]): void =>
      nodes.forEach((node) => {
        if (node.opaque) node.key = node.markdown;
        keyOpaque(node.children);
      });
    if (built) [rendered.roots, nextRoots].forEach(keyOpaque);
    const operations: Operation[] = [];
    const existingNote = findNote(blocks),
      rootNoteId = existingNote?.get("sys:id") ?? crypto.randomUUID();
    const rootNote = existingNote ?? pageNote(rootNoteId);
    if (!existingNote)
      operations.push(() => {
        ensureNote(blocks, rootNote);
      });
    const losses = new Map<string, { state: Set<string>; requiresPermission: boolean; ambiguous?: boolean }>();
    // Blocks with state that the matcher left no certain place, with their subtrees. Their state needs permission to drop.
    const ambiguousIds = new Set<string>();
    // A block another block links to is state too: its identity is what the link shows. A link to this page
    // renders as a mention of its URL, so a page whose Markdown never names it has no such link to scan for.
    // Links from other pages come from the session, read only once a plan placed a block by guess.
    const incoming = session.linkedFrom?.get(docId);
    const guesses = session.linkedFrom && !incoming ? new Set<string>() : undefined;
    let linked: Set<string> | undefined;
    const linkTargets = () =>
      (linked ??= new Set([
        ...(rendered.markdown.includes(docId) ? linkedBlockIds(blocks, docId) : []),
        ...(incoming?.ids ?? []),
      ]));
    const carriesState = (id: string): boolean => {
      const block = blocks.get(id);
      return !!block && (linkTargets().has(id) || nativeBlockState(block).length > 0 || children(block).some(carriesState));
    };
    // Copies are interchangeable only when nothing but their IDs tells them apart: every stored property and
    // exact inline delta, the background they show, and their subtrees, hidden children included. An opaque
    // block or a link target adds its own ID, so it never is.
    const stateSignature = (node: MarkdownSpan): string => {
      const block = blocks.get(node.id),
        shown = new Set(node.children.map((child) => child.id));
      const hidden = (id: string): unknown => {
        const child = blocks.get(id);
        return child ? [linkTargets().has(id) ? id : "", exactState(child), children(child).map(hidden)] : id;
      };
      return JSON.stringify([
        node.opaque || linkTargets().has(node.id) ? node.id : "",
        block ? exactState(block) : "",
        shownBefore.get(node.id) ?? "",
        node.children.map(stateSignature),
        block ? children(block).filter((id) => !shown.has(id)).map(hidden) : [],
      ]);
    };
    const markAmbiguous = (id: string) => {
      ambiguousIds.add(id);
      const block = blocks.get(id);
      if (block) children(block).forEach(markAmbiguous);
    };
    const created = new Map<string, Y.Map<any>>();
    // Each created block's state as the Markdown built it, and its parent in the planned page.
    const createdState = new Map<string, ReturnType<typeof nativeSnapshot>>();
    const plannedParent = new Map<string, string>();
    const shownBefore = shownBackgrounds(blocks);
    const removed = new Map<string, MarkdownSpan>();
    // Blocks rewritten in place, with their native state before the rewrite, for the native-state guard.
    const rewritten = new Map<string, ReturnType<typeof nativeSnapshot>>();
    // The new content each rewritten block takes, which can be text a removed block held.
    const rewrittenFrom = new Map<string, Y.Map<any>>();
    const recordLoss = (id: string, state: string[], requiresPermission = false) => {
      if (!state.length) return;
      const lost = losses.get(id) ?? { state: new Set<string>(), requiresPermission: false };
      for (const item of state) lost.state.add(item);
      lost.requiresPermission ||= requiresPermission;
      losses.set(id, lost);
    };
    const removalState = (node: MarkdownSpan) => {
      if (removed.has(node.id)) return;
      const block = blocks.get(node.id)!;
      removed.set(node.id, node);
      const visible = new Set(node.children.map((child) => child.id));
      node.children.forEach(removalState);
      for (const id of children(block)) {
        if (visible.has(id)) continue;
        const child = blocks.get(id);
        if (child) removalState({ ...node, id, flavour: child.get("sys:flavour"), children: [], opaque: true });
      }
    };
    const removeTree = (node: MarkdownSpan) => {
      for (const child of node.children) removeTree(child);
      blocks.delete(node.id);
      if (node.flavour === "contract:column") {
        const array = pageFor(blocks).get("sys:children") as Y.Array<string>;
        const i = array.toArray().indexOf(node.id);
        if (i >= 0) array.delete(i, 1);
      }
    };
    const validateCopy = (node: MarkdownSpan) => {
      if (node.opaque && blocks.has(node.id)) invalid("A native block must remain under its current parent.");
      created.set(node.id, source.get(node.id)!);
      createdState.set(node.id, nativeSnapshot(source.get(node.id)!));
      for (const child of node.children) plannedParent.set(child.id, node.id);
      node.children.forEach(validateCopy);
    };
    const copyTree = (node: MarkdownSpan) => {
      if (blocks.has(node.id)) return;
      blocks.set(node.id, source.get(node.id)!.clone());
      for (const child of node.children) copyTree(child);
      if (node.flavour === "contract:column") (pageFor(blocks).get("sys:children") as Y.Array<string>).push([node.id]);
    };
    const patch = (old: MarkdownSpan, node: MarkdownSpan) => {
      if (old.id === node.id) return;
      if (normalized(old) === normalized(node)) {
        if (old.children.length) reconcile(old.children, node.children, old.id);
        return;
      }
      if (old.opaque || node.opaque) invalid("The selected blocks cannot be rebuilt losslessly.");
      const target = blocks.get(old.id)!,
        from = source.get(node.id)!;
      rewritten.set(old.id, nativeSnapshot(target));
      rewrittenFrom.set(old.id, from);
      if (target.has("prop:" + parentLinkMarker)) operations.push(() => target.delete("prop:" + parentLinkMarker));
      if (!same(ownShape(target, old.flavour), ownShape(from, node.flavour))) {
        const textEdits: Operation[] = [];
        const planText = (current: Y.Text, value: Y.Text, options: { baseline?: Y.Text; trim?: boolean }) => {
          const edit = textOperations(current, value, options);
          recordLoss(old.id, edit.lostState);
          textEdits.push(...edit.operations);
        };
        const table =
          node.flavour === "affine:table"
            ? {
                rows: tableAxes(target, "rows"),
                columns: tableAxes(target, "columns"),
                sourceRows: tableAxes(from, "rows"),
                sourceColumns: tableAxes(from, "columns"),
              }
            : undefined;
        if (table) {
          const axes = (block: Y.Map<any>, axis: "rows" | "columns"): MarkdownSpan[] => {
            const opposite = tableAxes(block, axis === "rows" ? "columns" : "rows");
            return tableAxes(block, axis).map((id) => {
              const content = JSON.stringify(
                opposite.map(
                  (other) =>
                    block.get(`prop:cells.${axis === "rows" ? id + ":" + other : other + ":" + id}.text`)?.toString() ??
                    "",
                ),
              );
              return {
                id,
                parentId: old.id,
                flavour: "table:" + axis,
                ownMarkdown: content,
                markdown: content,
                start: 0,
                end: 0,
                opaque: false,
                children: [],
              };
            });
          };
          // A row or column with state keeps a partner only where its place is certain, as a block does.
          const items = [...nativeSnapshot(target)].map(([item, values]) => [item, [...values]] as const);
          for (const axis of ["rows", "columns"] as const) {
            const nodes = axes(from, axis);
            const of = (id: string) =>
              items.filter(([item]) => item.includes(axis === "rows" ? `rows.${id}.` : `columns.${id}.`) || item.includes(axis === "rows" ? `cells.${id}:` : `:${id}.`));
            const { matches: matched, ambiguous } = siblingMatches(axes(target, axis), nodes, {
              stateful: (node) => of(node.id).length > 0,
              signature: (node) => JSON.stringify(of(node.id)),
            });
            if (ambiguous.length) ambiguousIds.add(old.id);
            table[axis] = nodes.map((node, i) => matched.get(i)?.id ?? node.id);
          }
        }
        if (table) {
          for (const [key, value] of target.entries()) {
            const parsed = tableProp(key);
            if (!parsed || tablePropKept(parsed, table.rows, table.columns)) continue;
            if (value instanceof Y.Text)
              recordLoss(
                old.id,
                nativeTextState(value.toDelta()).map((item) => key + " " + item),
              );
            else if (!tableLayoutField(parsed)) recordLoss(old.id, ["property " + key]);
          }
        }
        const mediaChanged =
          mediaSystemProps[node.flavour] && target.get("prop:sourceId") !== from.get("prop:sourceId");
        if (mediaChanged) {
          const state = nativeBlockState(target).filter((item) =>
            mediaSystemProps[node.flavour].some((prop) => item === "property prop:" + prop),
          );
          recordLoss(old.id, state);
        }
        operations.push(() => {
          if (mediaChanged) {
            for (const prop of mediaSystemProps[node.flavour]) {
              if (from.has("prop:" + prop)) target.set("prop:" + prop, from.get("prop:" + prop));
              else target.delete("prop:" + prop);
            }
            target.delete("prop:contractFileReference");
            if (from.get("prop:" + pendingFile)) target.set("prop:" + pendingFile, true);
          }
          for (const [key, fallback] of Object.entries(markdownProps[node.flavour] ?? {})) {
            if (key === "order") continue;
            if (key === "checked" && from.get("prop:type") !== "todo") continue;
            if (
              key === "collapsed" &&
              !old.ownMarkdown.startsWith("<details>") &&
              !node.ownMarkdown.startsWith("<details>")
            )
              continue;
            const prop = "prop:" + key,
              value = from.get(prop) ?? fallback;
            if (!same(plain(target.get(prop)) ?? fallback, plain(value)))
              target.set(prop, value instanceof Y.AbstractType ? value.clone() : value);
          }
          if (table) {
            const { rows, columns, sourceRows, sourceColumns } = table;
            for (const key of [...target.keys()]) {
              const parsed = tableProp(key);
              if (parsed && !tablePropKept(parsed, rows, columns)) target.delete(key);
            }
            for (const [axis, ids, sourceIds, suffix] of [
              ["rows", rows, sourceRows, "rowId"],
              ["columns", columns, sourceColumns, "columnId"],
            ] as const)
              ids.forEach((id, i) => {
                target.set(`prop:${axis}.${id}.${suffix}`, id);
                target.set(`prop:${axis}.${id}.order`, from.get(`prop:${axis}.${sourceIds[i]}.order`));
              });
          }
        });
        const baselineDoc = ownDocument(session, old);
        try {
          const baselineBlocks = baselineDoc.getMap<Y.Map<any>>("blocks");
          const baseline = baselineBlocks.get(children(ensureNote(baselineBlocks))[0]);
          if (table) {
            const { rows, columns, sourceRows, sourceColumns } = table;
            const baselineRows = baseline ? tableAxes(baseline, "rows") : [],
              baselineCols = baseline ? tableAxes(baseline, "columns") : [];
            const oldRows = tableAxes(target, "rows"),
              oldColumns = tableAxes(target, "columns");
            sourceRows.forEach((row, i) =>
              sourceColumns.forEach((col, j) => {
                const value = from.get(`prop:cells.${row}:${col}.text`);
                const key = `prop:cells.${rows[i]}:${columns[j]}.text`;
                const current = target.get(key);
                if (current instanceof Y.Text) {
                  const baselineRow = baselineRows[oldRows.indexOf(rows[i])],
                    baselineCol = baselineCols[oldColumns.indexOf(columns[j])];
                  planText(current, value, {
                    baseline: baseline?.get(`prop:cells.${baselineRow}:${baselineCol}.text`) ?? current,
                  });
                } else textEdits.push(() => target.set(key, value.clone()));
              }),
            );
          } else {
            const current = target.get("prop:text"),
              value = from.get("prop:text");
            if (current instanceof Y.Text && value instanceof Y.Text)
              planText(current, value, {
                trim: ["affine:paragraph", "affine:list"].includes(node.flavour),
                baseline: baseline?.get("prop:text") ?? current,
              });
            else if (value instanceof Y.Text) textEdits.push(() => target.set("prop:text", value.clone()));
          }
        } finally {
          baselineDoc.destroy();
        }
        for (const edit of textEdits) operations.push(edit);
      }
      reconcile(old.children, node.children, old.id);
    };
    const reconcile = (old: MarkdownSpan[], nodes: MarkdownSpan[], parentId: string) => {
      const { matches: matched, ambiguous } = siblingMatches(old, nodes, {
        stateful: (node) => node.opaque || carriesState(node.id),
        signature: stateSignature,
        guessed: guesses && ((node) => guesses.add(node.id)),
      });
      for (const node of ambiguous) markAmbiguous(node.id);
      const used = new Set([...matched.values()].map((node) => node.id));
      const invisible = new Set(
        old
          .filter((node) => !replacing && !node.markdown && !node.children.length && !node.opaque)
          .map((node) => node.id),
      );
      for (const id of invisible) used.add(id);

      let desired = nodes.map((node, i) => {
        const existing = matched.get(i);
        if (existing) {
          patch(existing, node);
          return existing.id;
        }
        validateCopy(node);
        operations.push(() => copyTree(node));
        return node.id;
      });
      nodes.forEach((node, i) => {
        const from = source.get(node.id);
        if (from?.get("prop:type") !== "numbered" || from.get("sys:flavour") !== "affine:list") return;
        const previous = source.get(nodes[i - 1]?.id);
        const continues = previous?.get("sys:flavour") === "affine:list" && previous.get("prop:type") === "numbered";
        // The UI shows a stored order as-is and numbers a null one from its predecessor, so only a run's first item keeps one.
        const order = continues ? null : (from.get("prop:order") ?? null),
          targetId = desired[i];
        if ((blocks.get(targetId)?.get("prop:order") ?? null) !== order)
          operations.push(() => blocks.get(targetId)!.set("prop:order", order));
      });
      for (const removed of old) {
        if (used.has(removed.id)) continue;
        removalState(removed);
        operations.push(() => removeTree(removed));
      }
      // A block Markdown cannot show keeps its place, so with state it needs both its neighbours kept and adjacent.
      const at = new Map(desired.map((id, i) => [id, i]));
      old.forEach((node, i) => {
        if (!invisible.has(node.id) || !carriesState(node.id)) return;
        let before = i - 1,
          after = i + 1;
        while (before >= 0 && invisible.has(old[before].id)) before--;
        while (after < old.length && invisible.has(old[after].id)) after++;
        const from = before < 0 ? -1 : (at.get(old[before].id) ?? NaN),
          to = after < old.length ? (at.get(old[after].id) ?? NaN) : desired.length;
        if (to === from + 1) return;
        markAmbiguous(node.id);
        recordLoss(node.id, nativeBlockState(blocks.get(node.id)!), true);
      });
      const desiredIds = new Set(desired),
        blanks = new Map<string | undefined, string[]>();
      let anchor: string | undefined;
      for (let i = old.length - 1; i >= 0; i--) {
        if (desiredIds.has(old[i].id)) anchor = old[i].id;
        else if (invisible.has(old[i].id)) {
          const ids = blanks.get(anchor) ?? [];
          ids.push(old[i].id);
          blanks.set(anchor, ids);
        }
      }
      desired = desired.flatMap((id) => [...(blanks.get(id) ?? []).reverse(), id]);
      desired.push(...(blanks.get(undefined) ?? []).reverse());
      const parent = blocks.get(parentId);
      if (parent?.get("prop:" + columnAnchorKey)) {
        operations.push(() =>
          desired.forEach((id, i) => {
            blocks.get(id)!.set("prop:" + columnGroupKey, parent.get("prop:" + columnAnchorKey));
            blocks.get(id)!.set("prop:" + columnIndexKey, i);
          }),
        );
        return;
      }
      const owners = new Map(old.map((node) => [node.id, node.parentId]));
      const following: string[] = [];
      let owner = parentId;
      for (let i = desired.length - 1; i >= 0; i--) {
        owner = owners.get(desired[i]) ?? owner;
        following[i] = owner;
      }
      const perParent = new Map<string, string[]>();
      owner = "";
      desired.forEach((id, i) => {
        owner = owners.get(id) ?? (owner || following[i]);
        const ids = perParent.get(owner) ?? [];
        ids.push(id);
        perParent.set(owner, ids);
      });
      const previousByParent = new Map<string, string[]>();
      for (const node of old) {
        const ids = previousByParent.get(node.parentId) ?? [];
        ids.push(node.id);
        previousByParent.set(node.parentId, ids);
      }
      const parentOrder = [...previousByParent.keys()],
        parentSet = new Set(parentOrder);
      const keptOrder = parentOrder.filter((id) => perParent.has(id));
      const requestedOrder = [...perParent.keys()].filter((id) => parentSet.has(id));
      if (!same(keptOrder, requestedOrder)) invalid("An edit cannot reorder native note containers.");
      for (const [ownerId, ids] of perParent) for (const id of ids) plannedParent.set(id, ownerId);
      for (const ownerId of new Set([...parentOrder, ...perParent.keys()])) {
        const desiredChildren = perParent.get(ownerId) ?? [];
        if (same(previousByParent.get(ownerId) ?? [], desiredChildren)) continue;
        operations.push(() => {
          const array = blocks.get(ownerId)!.get("sys:children") as Y.Array<string>;
          const previous = array.toArray();
          let start = 0,
            end = previous.length,
            nextEnd = desiredChildren.length;
          while (start < end && start < nextEnd && previous[start] === desiredChildren[start]) start++;
          while (end > start && nextEnd > start && previous[end - 1] === desiredChildren[nextEnd - 1]) {
            end--;
            nextEnd--;
          }
          array.delete(start, end - start);
          array.insert(start, desiredChildren.slice(start, nextEnd));
        });
      }
    };
    reconcile(rendered.roots, nextRoots, rootNoteId);
    // Nothing has changed yet, so the caller can read which guessed blocks other pages link to and plan again.
    if (guesses?.size) throw new IncomingLinksNeeded(guesses);
    const media = new Map<string, Y.Map<any>[]>();
    const mediaKey = (block: Y.Map<any>) =>
      mediaSystemProps[block.get("sys:flavour")] && block.get("prop:sourceId")
        ? JSON.stringify([block.get("sys:flavour"), block.get("prop:sourceId")])
        : undefined;
    for (const block of created.values()) {
      const key = mediaKey(block);
      if (key) {
        const matches = media.get(key) ?? [];
        matches.push(block);
        media.set(key, matches);
      }
    }
    // Carry-over mutates parsed blocks before the queued copyTree operations clone them.
    const retainedProps = new Map<string, Set<string>>(),
      carried = new Map<string, Set<string>>();
    for (const id of removed.keys()) {
      const block = blocks.get(id)!;
      const key = mediaKey(block);
      // A block with no certain place hands its media state to no copy; the guard reports it instead.
      const from = key && !ambiguousIds.has(id) ? media.get(key)?.shift() : undefined;
      if (!from) continue;
      const props = new Set<string>();
      for (const prop of [...mediaSystemProps[block.get("sys:flavour")], "caption"]) {
        if (prop === "caption" && from.has("prop:caption")) continue;
        if (!block.has("prop:" + prop)) continue;
        const value = block.get("prop:" + prop);
        from.set("prop:" + prop, value instanceof Y.AbstractType ? value.clone() : value);
        props.add(prop);
      }
      retainedProps.set(id, props);
      carried.set(from.get("sys:id"), props);
    }
    // The background a created block will show: its planned note's, or the one its kept ancestor shows.
    const plannedBackground = (id: string): string | undefined => {
      for (let at: string | undefined = id; at; at = plannedParent.get(at)) {
        const block = blocks.get(at) ?? source.get(at);
        if (block?.get("sys:flavour") === "affine:note") return JSON.stringify(noteBackground(block));
        if (!created.has(at) && shownBefore.has(at)) return shownBefore.get(at);
      }
    };
    // Text can reappear in a created block or in a kept block rewritten to hold it.
    const holders = new Map([...created, ...rewrittenFrom]);
    classifyRemovals(blocks, holders, removed, rewrittenFrom.keys(), retainedProps, recordLoss, shownBefore, plannedBackground);
    for (const id of ambiguousIds) {
      if (linkTargets().has(id) && removed.has(id))
        recordLoss(id, [
          incoming?.complete === false && incoming.ids.has(id)
            ? "block links other pages may hold to it, which could not be read"
            : "block links that point to it",
        ]);
      const loss = losses.get(id);
      if (loss) loss.requiresPermission = loss.ambiguous = true;
    }
    const referencedPages = new Set<string>();
    const references = (nodes: MarkdownSpan[]) => {
      for (const node of nodes) {
        const block = blocks.get(node.id) ?? source.get(node.id);
        if (block) for (const id of pageReferences(block)) referencedPages.add(id);
        references(node.children);
      }
    };
    references(nextRoots);
    return { operations, losses, removed, referencedPages, rewritten, createdState, carried, shownBefore };
  } finally {
    if (!built) parsed.destroy();
  }
}

function guardChildContent(
  session: MarkdownSession,
  docId: string,
  doc: Y.Doc,
  rendered: RenderedMarkdown,
  removed: Map<string, MarkdownSpan>,
  referencedPages: Set<string>,
  allowDeleting: boolean,
  replacing: boolean,
) {
  if (allowDeleting) return;
  const childPages = new Set(
    (session.pages?.() ?? [])
      .filter((page) => !pageIsTrashed(page) && page.get("contractParent")?.page_id === docId)
      .map((page) => page.get("id")),
  );
  const refuse = (kind: string) =>
    invalid(
      `Replacement would delete ${kind}.` +
        (replacing
          ? " Set allow_deleting_content and user_confirmed."
          : " Remove it with replace_content and allow_deleting_content plus user_confirmed."),
    );
  for (const [id, block] of doc.getMap<Y.Map<any>>("blocks")) {
    if (!rendered.spans.has(id)) continue;
    const flavour = block.get("sys:flavour");
    if (removed.has(id)) {
      if (flavour === "affine:database") refuse("an inline database");
      const generatedChild = block.get("prop:" + parentLinkMarker);
      if (
        (childPages.has(generatedChild) && pageReferences(block).has(generatedChild)) ||
        (["affine:embed-linked-doc", "affine:embed-synced-doc"].includes(flavour) &&
          childPages.has(block.get("prop:pageId")))
      )
        refuse("a child page");
    }
    for (const pageId of pageReferences(block))
      if (childPages.has(pageId) && !referencedPages.has(pageId)) refuse("a child page");
  }
}

function reconcileMarkdown(
  session: MarkdownSession,
  docId: string,
  doc: Y.Doc,
  transform: (
    rendered: RenderedMarkdown,
    protectedNodes: ProtectedSpan[],
  ) => {
    markdown: string;
    warnings: Warning[];
    protectedNodes?: ProtectedSpan[];
    replacing?: boolean;
    /** The new blocks, already built by another writer; markdown is then their rendering. */
    built?: Y.Doc;
  },
  allowDeleting = false,
) {
  const rendered = markdownOf(session, doc, docId),
    protectedNodes = protectedSpans(rendered);
  const transformed = transform(rendered, protectedNodes);
  const { markdown, warnings } = transformed;
  // An empty replacement still clears a body of empty paragraphs, which render as nothing.
  if (markdown === rendered.markdown && (markdown || !transformed.replacing || !rendered.roots.length)) return warnings;
  // Rendered Markdown escapes raw HTML, so an HTML block in the new Markdown came from this edit.
  if (!transformed.built) warnings.push(...unsupportedMarkdownWarnings(markdown));
  const { operations, losses, removed, referencedPages, rewritten, createdState, carried, shownBefore } = operationPlan(
    session,
    docId,
    doc,
    rendered,
    markdown,
    transformed.protectedNodes ?? protectedNodes,
    transformed.replacing ?? false,
    transformed.built,
  );
  guardChildContent(
    session,
    docId,
    doc,
    rendered,
    removed,
    referencedPages,
    allowDeleting,
    transformed.replacing ?? false,
  );
  // The planned state-loss guard runs after matching and text planning, before any native mutation.
  const describe = ([id, loss]: [string, { state: Set<string>; ambiguous?: boolean }]) =>
    `Block "${id}" would lose ${[...loss.state].join(", ")}.` +
    (loss.ambiguous ? " Its text, or the text around it up to the nearest unique block, repeats or changed, so its place in the new Markdown is ambiguous." : "");
  const blocked = [...losses].filter(([, loss]) => loss.requiresPermission).map(describe);
  if (blocked.length && !allowDeleting)
    invalid(
      "Native state cannot round-trip through Markdown. " +
        blocked.join(" ") +
        (transformed.replacing
          ? " Set allow_deleting_content and user_confirmed to drop native state."
          : " Edit around the annotated text or use replace_content with allow_deleting_content and user_confirmed."),
    );
  warnings.push(...[...losses].map(describe).map((message) => ({ code: "native_state_dropped", message })));
  const blocks = doc.getMap<Y.Map<any>>("blocks"),
    existed = new Set(blocks.keys());
  doc.transact(() => {
    for (const operation of operations) operation();
    warnings.push(...layoutColumns(blocks));
  });
  // A link to a block of this page that the edit removed no longer reaches its target.
  const broken = new Set<string>();
  for (const [id, block] of blocks)
    for (const value of block.values())
      if (value instanceof Y.Text)
        for (const { attributes } of value.toDelta() as { attributes?: Record<string, any> }[])
          for (const target of attributes?.reference?.pageId === docId ? (attributes.reference.params?.blockIds ?? []) : [])
            if (existed.has(target) && !blocks.has(target))
              broken.add(`Block "${id}" links to block "${target}", which this edit removed.`);
  for (const message of broken) warnings.push({ code: "native_state_dropped", message });
  warnings.push(...committedStateWarnings(blocks, losses, shownBefore, rewritten, createdState, carried));
  return warnings;
}

export function editContent(session: MarkdownSession, docId: string, doc: Y.Doc, updates: ContentUpdate[]) {
  return reconcileMarkdown(session, docId, doc, (rendered, protectedNodes) =>
    applyStringEdits(rendered.markdown, protectedNodes, updates),
  );
}

export function insertAfterSelection(
  session: MarkdownSession,
  docId: string,
  doc: Y.Doc,
  selection: string,
  markdown: string,
) {
  return reconcileMarkdown(session, docId, doc, (rendered, protectedNodes) => {
    const start = rendered.markdown.indexOf(selection);
    if (start < 0)
      return { markdown: rendered.markdown, warnings: [{ code: "no_match", message: "Selection was not found." }] };
    if (rendered.markdown.indexOf(selection, start + selection.length) >= 0) invalid("Selection is ambiguous.");
    const end = start + selection.length;
    return {
      markdown: spliceString(rendered.markdown, protectedNodes, [{ start: end, end, value: markdown }]),
      warnings: [],
    };
  });
}

export function replaceMarkdown(
  session: MarkdownSession,
  docId: string,
  doc: Y.Doc,
  markdown: string,
  allowDeleting = false,
) {
  return reconcileMarkdown(
    session,
    docId,
    doc,
    (rendered, protectedNodes) => {
      const fences = codeRanges(markdown);
      markdown = markdown.replace(
        /<database\b[^>]*url="([^"]+)"[^>]*>([\s\S]*?)<\/database>/g,
        (token, url, title, offset) => {
          if (!blockTagAt(markdown, offset, fences)) return token;
          const ref = session.ref(url);
          if (ref.kind === "page" || ref.docId !== docId)
            invalid("Markdown can only retain an existing inline database.");
          const span = rendered.spans.get(ref.blockId);
          if (!span || span.flavour !== "affine:database")
            invalid("Markdown can only retain an existing inline database.");
          const nativeTitle = doc.getMap<Y.Map<any>>("blocks").get(ref.blockId)!.get("prop:title")?.toString() ?? "";
          if (title !== nativeTitle) invalid("An inline database cannot be changed through Markdown.");
          return span.markdown;
        },
      );
      const kept: ProtectedSpan[] = [];
      const cursors = new Map<string, number>();
      for (const p of protectedNodes) {
        const start = markdown.indexOf(p.node.markdown, cursors.get(p.node.markdown) ?? 0);
        if (start >= 0) {
          kept.push({ ...p, start, end: start + p.node.markdown.length });
          cursors.set(p.node.markdown, start + p.node.markdown.length);
        }
      }
      kept.sort((a, b) => a.start - b.start);
      return { markdown, warnings: [], protectedNodes: kept, replacing: true };
    },
    allowDeleting,
  );
}

/**
 * The page body becomes the blocks another writer, the legacy Markdown importer, built in `built`. Unchanged
 * blocks keep their IDs and native state. The legacy tool is destructive, so every loss is a warning.
 */
export function replaceWithBlocks(
  session: MarkdownSession,
  docId: string,
  doc: Y.Doc,
  built: Y.Doc,
  /** The Markdown each built block came from, by block ID. */
  sources = new Map<string, string>(),
) {
  return reconcileMarkdown(
    session,
    docId,
    doc,
    (rendered) => {
      const { warnings, retained } = legacyConstructs(session, doc, rendered, built, sources);
      // A retained block shows as its token in the built page, and as itself in the Markdown.
      const markdown = retained.reduce((md, p) => md.replace(p.token, () => p.node.markdown), markdownOf(session, built, docId).markdown);
      return { markdown, warnings, protectedNodes: retained, replacing: true, built };
    },
    true,
  );
}
