import * as Y from "yjs";
import { attach, children, newBlock, pageFor, type MarkdownSession } from "../affine/contractSession.js";
import { parseMarkdownToOperations } from "../markdown/parse.js";
import type { MarkdownOperation } from "../markdown/types.js";
import type { Warning } from "./errors.js";
import { preserveToken } from "./keys.js";
import {
  htmlBlocksAsCode,
  insertContractBlocks,
  parseContractMarkdown,
  type ContractBlock,
  type MarkdownSpan,
  type RenderedMarkdown,
} from "./markdown.js";
import { plain } from "./properties.js";
import type { ProtectedSpan } from "./reconcile.js";

/** The page block each retain token stands for, by built document, so a retried plan retains the same blocks. */
const retainedIn = new WeakMap<Y.Doc, Map<string, string>>();

/**
 * What the contract reader finds in Markdown that the legacy reader keeps as text: a block tag, an image, a page
 * mention or a native-block token. Null when both readers agree, as they do on escaped tags.
 */
function construct(markdown: string, session: Pick<MarkdownSession, "ref">): string | null {
  // Every such construct opens with < or ![, so other Markdown skips both parses.
  if (!/<|!\[/.test(markdown)) return null;
  const legacy = parseMarkdownToOperations(htmlBlocksAsCode(markdown));
  let blocks: ContractBlock[];
  try {
    blocks = parseContractMarkdown(markdown, session);
  } catch {
    // A fragment of a block tag, or Markdown the legacy reader already reports as lossy.
    return legacy.lossy ? null : "a contract block";
  }
  if (JSON.stringify(blocks) === JSON.stringify(legacy.operations)) return null;
  const kinds = new Set(blocks.map((block) => block.type).filter((type) => !legacy.operations.some((o) => o.type === type)));
  return kinds.size ? `a ${[...kinds].join(", ")} block` : "a page mention";
}

const keptAsText = (markdown: string, kind: string, why = ""): Warning => {
  const line = markdown.trim().split("\n")[0];
  return {
    code: "unsupported_markdown",
    message: `The legacy Markdown importer keeps "${line.length > 80 ? line.slice(0, 79) + "…" : line}" as text because it cannot write ${kind}${why}. affine_update_page on an existing page, or affine_create_pages for a new one, writes it as a native block.`,
  };
};

/**
 * An unsupported_markdown warning for each parsed block that holds a construct the legacy importer keeps as text. A new
 * page or an appended block has no page block to keep, so each one is a loss.
 */
export function constructWarnings(operations: MarkdownOperation[], session: Pick<MarkdownSession, "ref">): Warning[] {
  return operations.flatMap((operation) => {
    const kind = operation.markdown === undefined ? null : construct(operation.markdown, session);
    return kind ? [keptAsText(operation.markdown!, kind)] : [];
  });
}

/**
 * The legacy importer builds each block of contract Markdown as text. Every run of built blocks whose Markdown spells
 * a top-level block of the page is rebuilt as the contract writers build it, so reconciliation keeps the old block
 * wherever its place is certain. An opaque block the contract cannot build from Markdown, such as an inline database
 * or a linked-doc card, is retained by token, as replace_content retains it. Any other such block stays text and
 * returns an unsupported_markdown warning, which makes the write lossy.
 */
export function legacyConstructs(
  session: MarkdownSession,
  doc: Y.Doc,
  rendered: RenderedMarkdown,
  built: Y.Doc,
  /** The Markdown each built block came from, by block ID. */
  sources: Map<string, string>,
): { warnings: Warning[]; retained: ProtectedSpan[] } {
  // A copy of an uploaded file takes the blob the page already shows for that reference.
  const files = new Map<string, string>();
  for (const block of doc.getMap<Y.Map<any>>("blocks").values()) {
    const file = plain(block.get("prop:contractFileReference"));
    if (file) files.set(file.reference, file.sourceId);
  }
  const resolving = { ...session, resolveFile: (ref: string) => files.get(ref) ?? session.resolveFile(ref) };
  const blocks = built.getMap<Y.Map<any>>("blocks"),
    note = blocks.get(children(pageFor(blocks))[0])!;
  const retained = retainedIn.get(built) ?? new Map<string, string>();
  retainedIn.set(built, retained);
  const kept = new Set(retained.values());
  const read = (markdown: string, tokens: Set<string>) => parseContractMarkdown(markdown, resolving, tokens);
  const builds = (markdown: string, tokens = new Set<string>()) => {
    const scratch = new Y.Doc(),
      into = scratch.getMap<Y.Map<any>>("blocks"),
      id = crypto.randomUUID();
    try {
      into.set(id, newBlock("affine:page", {}, id));
      insertContractBlocks(resolving, into, into.get(attach(into, into.get(id)!, newBlock("affine:note")))!, read(markdown, tokens));
      return true;
    } catch {
      return false;
    } finally {
      scratch.destroy();
    }
  };
  // The Markdown that rebuilds `node`, each opaque block in it that the builder cannot make standing as a token.
  const plan = (node: MarkdownSpan) => {
    const tokens = new Map<string, string>();
    if (builds(node.markdown)) return { markdown: node.markdown, tokens };
    let markdown = "",
      cursor = node.start;
    const mask = (span: MarkdownSpan): void => {
      if (!span.opaque) return span.children.forEach(mask);
      // A block is retained once; another copy of its Markdown has no block left to stand for.
      if (kept.has(span.id) || builds(span.markdown)) return;
      const token = preserveToken();
      markdown += rendered.markdown.slice(cursor, span.start) + token;
      cursor = span.end;
      tokens.set(token, span.id);
    };
    mask(node);
    markdown += rendered.markdown.slice(cursor, node.end);
    return tokens.size && builds(markdown, new Set(tokens.keys())) ? { markdown, tokens } : null;
  };
  // Where the run of built blocks from `start` ends if their Markdown, apart from whitespace between them, is `markdown`.
  const runEnd = (markdown: string, ids: string[], start: number) => {
    const space = /\s*/y,
      rest = /\s*$/y;
    for (let i = start, at = 0; i < ids.length; i++) {
      const own = sources.get(ids[i])?.trim();
      space.lastIndex = at;
      space.exec(markdown);
      at = space.lastIndex;
      if (!own || !markdown.startsWith(own, at)) return -1;
      rest.lastIndex = at += own.length;
      if (rest.test(markdown)) return i + 1;
    }
    return -1;
  };
  const remove = (id: string): void => {
    children(blocks.get(id)!).forEach(remove);
    blocks.delete(id);
  };

  const warnings: Warning[] = [];
  // A retried plan finds each matched run already rebuilt, from blocks with no legacy Markdown.
  const ids = children(note);
  for (let i = 0; i < ids.length; ) {
    const markdown = sources.get(ids[i]);
    const kind = markdown === undefined ? null : construct(markdown, session);
    if (!kind) {
      i++;
      continue;
    }
    const runs = rendered.roots
      .map((node) => ({ node, end: runEnd(node.markdown, ids, i) }))
      .filter(({ end }) => end > i)
      .sort((a, b) => b.end - a.end);
    let run: { end: number; plan: NonNullable<ReturnType<typeof plan>> } | undefined;
    for (const { node, end } of runs) {
      const rebuilt = plan(node);
      if (rebuilt) {
        run = { end, plan: rebuilt };
        break;
      }
    }
    if (!run) {
      warnings.push(keptAsText(markdown!, kind, ", and no block on the page has this Markdown"));
      i++;
      continue;
    }
    const index = children(note).indexOf(ids[i]);
    ids.slice(i, run.end).forEach(remove);
    (note.get("sys:children") as Y.Array<string>).delete(index, run.end - i);
    insertContractBlocks(resolving, blocks, note, read(run.plan.markdown, new Set(run.plan.tokens.keys())), index);
    for (const [token, id] of run.plan.tokens) {
      retained.set(token, id);
      kept.add(id);
    }
    i = run.end;
  }
  const spans = [...retained].flatMap(([token, id]) => {
    const node = rendered.spans.get(id);
    return node ? [{ token, node, start: node.start, end: node.end, listChild: false }] : [];
  });
  return { warnings, retained: spans };
}
