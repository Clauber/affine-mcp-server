// Content guard for every Markdown write. The operations a parse produced are rendered back with the
// exporter, parsed again, and both token streams are compared in one normalized shape: block kinds and
// nesting, text, inline marks, link and page targets, and order. Any difference is content the write
// would lose, whichever handler or later step dropped it, so no list of lossy shapes is needed.

import { renderBlocksToMarkdown } from "./render.js";
import type { MarkdownOperation, MarkdownRenderableBlock } from "./types.js";

export type GuardToken = {
  type: string;
  tag?: string;
  level?: number;
  nesting: number;
  content: string;
  info?: string;
  attrs?: Array<[string, string]> | null;
  children?: GuardToken[] | null;
};

/** One character of text or one embed, with every mark that applies to it. */
type Run = [text: string, key: string];
type Shape = { kind: string; runs: Run[]; targets: string[]; children: Shape[] };

const EMBED = "\uFFFC";
const attr = (token: GuardToken, name: string) => token.attrs?.find(([key]) => key === name)?.[1] ?? "";
const url = (value: string) => {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
};
// The exporter spaces '<' and ']' in math so plain renderers cannot read them as HTML or links.
const latex = (value: string) => value.trim().replace(/< (?=[A-Za-z/!?])/g, "<").replace(/\] (?=[(:])/g, "]");

function inline(children: GuardToken[]): { runs: Run[]; targets: string[] } {
  const runs: Run[] = [],
    targets: string[] = [],
    marks: string[] = [];
  const key = (...extra: string[]) => [...new Set([...marks, ...extra])].sort().join("\u0001");
  // Marks on whitespace are not content: the exporter moves edge spaces outside links and emphasis.
  const add = (text: string, k: string, whole = false) => {
    for (const part of whole || !k ? [text] : text.split(/(\s+)/)) {
      if (!part) continue;
      const partKey = !whole && /^\s+$/.test(part) ? "" : k;
      const last = runs.at(-1);
      if (last && last[1] === partKey) last[0] += part;
      else runs.push([part, partKey]);
    }
  };
  for (let i = 0; i < children.length; i += 1) {
    const token = children[i];
    switch (token.type) {
      case "text":
      case "html_inline":
        add(token.content, key());
        break;
      case "code_inline":
        add(token.content, key("code"), true);
        break;
      case "softbreak":
      case "hardbreak":
        add("\n", "");
        break;
      case "math_inline":
        add(EMBED, key("math " + latex(token.content)), true);
        break;
      case "image":
        add(EMBED, key(`image ${url(attr(token, "src"))} ${token.content} ${attr(token, "title")}`), true);
        break;
      case "strong_open":
        marks.push("bold");
        break;
      case "em_open":
        marks.push("italic");
        break;
      case "s_open":
        marks.push("strike");
        break;
      case "strong_close":
      case "em_close":
      case "s_close":
      case "link_close":
        marks.pop();
        break;
      case "link_open": {
        const target = url(attr(token, "href"));
        if (!target.startsWith("LinkedPage:")) {
          marks.push(`link ${target} ${attr(token, "title")}`);
          if (targets.at(-1) !== target) targets.push(target);
          break;
        }
        // A page reference shows its page's title, so its label is not content; marks on all of it are.
        let close = i + 1;
        for (let depth = 0; close < children.length; close += 1) {
          if (children[close].type === "link_open") depth += 1;
          if (children[close].type === "link_close" && depth-- === 0) break;
        }
        const label = inline(children.slice(i + 1, close))
          .runs.filter(([text]) => /\S/.test(text))
          .map(([, k]) => (k ? k.split("\u0001") : []));
        const shared = label.length ? label.reduce((a, b) => a.filter((mark) => b.includes(mark))) : [];
        // The one reference holds one set of marks, so a mark on part of the label is content it cannot keep.
        const partial = [...new Set(label.flat())].filter((mark) => !shared.includes(mark)).map((mark) => "partial " + mark);
        add(EMBED, key(...shared, ...partial, "page " + target.slice("LinkedPage:".length).trim()), true);
        i = close;
        break;
      }
      default:
        add(EMBED, key(token.type), true);
    }
  }
  const first = runs[0],
    last = runs.at(-1);
  if (first && !first[1]) first[0] = first[0].trimStart();
  if (last && !last[1]) last[0] = last[0].trimEnd();
  return { runs: runs.filter(([text]) => text), targets };
}

const leaf = (kind: string, token?: GuardToken): Shape => ({
  kind,
  ...(token ? inline(token.children ?? []) : { runs: [], targets: [] }),
  children: [],
});

function closing(tokens: GuardToken[], open: number): number {
  const close = tokens[open].type.replace(/_open$/, "_close");
  for (let i = open + 1; i < tokens.length; i += 1)
    if (tokens[i].type === close && tokens[i].level === tokens[open].level) return i;
  return tokens.length - 1;
}

// A quote holds its paragraphs as lines of one block; the callout marker on its first line ignores case.
function quote(children: Shape[]): Shape {
  if (!children.length || children.some((child) => child.kind !== "p" || child.children.length))
    return { kind: "quote", runs: [], targets: [], children };
  const runs = children
    .flatMap((child, i) => (i ? [["\n", ""] as Run, ...child.runs] : child.runs))
    .reduce<Run[]>((merged, [text, key]) => {
      const last = merged.at(-1);
      if (last && last[1] === key) last[0] += text;
      else merged.push([text, key]);
      return merged;
    }, []);
  const marker = runs[0] && /^\[!\w+\](?=\n|$)/.exec(runs[0][0]);
  if (marker) runs[0] = [marker[0].toUpperCase() + runs[0][0].slice(marker[0].length), runs[0][1]];
  return { kind: "quote", runs, targets: children.flatMap((child) => child.targets), children: [] };
}

// AFFiNE has no list containers, so each item is a block; a task marker makes it a todo of either list.
// An ordered item is the number it shows, so a list start the write drops is a difference.
function items(tokens: GuardToken[], start: number, end: number, first?: number): Shape[] {
  const out: Shape[] = [];
  for (let i = start; i < end; i += 1) {
    if (tokens[i].type !== "list_item_open") continue;
    const close = closing(tokens, i),
      inner = shapes(tokens, i + 1, close),
      head = inner[0]?.kind === "p" ? inner.shift()! : leaf("p");
    let kind = first === undefined ? "li -" : `li ${first + out.length}.`,
      runs = head.runs;
    const task = /^\[(\s|x|X)\]\s+/.exec(runs.map(([text]) => text).join(""));
    if (task) {
      kind = task[1].toLowerCase() === "x" ? "li [x]" : "li [ ]";
      let drop = task[0].length;
      runs = runs.flatMap(([text, key]): Run[] => {
        const cut = Math.min(drop, text.length);
        drop -= cut;
        return text.length > cut ? [[text.slice(cut), key]] : [];
      });
    }
    out.push({ kind, runs, targets: head.targets, children: inner });
    i = close;
  }
  return out;
}

function table(tokens: GuardToken[], start: number, end: number): Shape {
  const rows: string[] = [],
    align: string[] = [];
  for (let i = start; i < end; i += 1) {
    if (tokens[i].type !== "tr_open") continue;
    const cells: string[] = [];
    for (let j = i + 1; tokens[j].type !== "tr_close"; j += 1) {
      const cell = tokens[j];
      if (cell.type !== "th_open" && cell.type !== "td_open") continue;
      if (!rows.length) align.push(attr(cell, "style"));
      cells.push(JSON.stringify(inline(tokens[j + 1]?.type === "inline" ? tokens[j + 1].children ?? [] : [])));
    }
    rows.push(cells.join("|"));
  }
  return { kind: `table ${align.join(",")}\n${rows.join("\n")}`, runs: [], targets: [], children: [] };
}

function shapes(tokens: GuardToken[], start: number, end: number): Shape[] {
  const out: Shape[] = [];
  for (let i = start; i < end; i += 1) {
    const token = tokens[i];
    if (token.nesting < 0) continue;
    const close = token.nesting > 0 ? closing(tokens, i) : i;
    switch (token.type) {
      case "heading_open":
        out.push(leaf(token.tag ?? "h1", tokens[i + 1]));
        break;
      case "paragraph_open": {
        const paragraph = leaf("p", tokens[i + 1]);
        // An empty paragraph is a blank line, which Markdown imports and exports as nothing.
        if (paragraph.runs.length || paragraph.targets.length) out.push(paragraph);
        break;
      }
      case "blockquote_open":
        out.push(quote(shapes(tokens, i + 1, close)));
        break;
      case "bullet_list_open":
      case "ordered_list_open":
        out.push(...items(tokens, i + 1, close, token.type === "ordered_list_open" ? Number(token.attrs?.find(([key]) => key === "start")?.[1] ?? 1) : undefined));
        break;
      case "fence":
      case "code_block":
        out.push({
          kind: `code ${(token.info ?? "").replace(/\s+/g, " ").trim()}`,
          runs: [[token.content.replace(/\n$/, ""), "code"]],
          targets: [],
          children: [],
        });
        break;
      case "math_block":
        out.push(leaf("math " + latex(token.content)));
        break;
      case "table_open":
        out.push(table(tokens, i, close));
        break;
      default:
        out.push(leaf(token.type));
    }
    i = close;
  }
  return out;
}

const lines = (list: Shape[], depth = 0): string[] =>
  list.flatMap((shape) => [
    `${depth}\u0002${shape.kind}\u0002${JSON.stringify(shape.runs)}\u0002${shape.targets.join(" ")}`,
    ...lines(shape.children, depth + 1),
  ]);

function describe(line: string | undefined): string {
  if (line === undefined) return "nothing";
  const [depth, kind, runs] = line.split("\u0002");
  const text = (JSON.parse(runs) as Run[]).map(([part]) => part).join("");
  const first = kind.split("\n")[0];
  const name = first.startsWith("table")
    ? `table${/text-align/.test(first) ? " with column alignment" : ""}`
    : ({ p: "paragraph", quote: "quote", hr: "divider" }[kind] ?? first);
  return `${name}${text ? ` ${JSON.stringify(text.length > 60 ? text.slice(0, 57) + "..." : text)}` : ""}${depth === "0" ? "" : ` at nesting depth ${depth}`}`;
}

/** The written blocks of each operation, as the exporter reads them back from AFFiNE. */
function written(operations: MarkdownOperation[]) {
  const blocksById = new Map<string, MarkdownRenderableBlock>();
  const add = (operation: MarkdownOperation): string => {
    const id = String(blocksById.size);
    const block: MarkdownRenderableBlock = {
      id,
      parentId: null,
      flavour: "affine:paragraph",
      type: "text",
      text: "text" in operation ? operation.text : null,
      checked: null,
      language: null,
      childIds: [],
      url: null,
      sourceId: null,
      caption: null,
      tableData: null,
      textDeltas: "deltas" in operation ? operation.deltas : null,
    };
    blocksById.set(id, block);
    switch (operation.type) {
      case "heading":
        block.type = `h${operation.level}`;
        break;
      case "quote":
        block.type = "quote";
        break;
      case "callout":
        block.flavour = "affine:callout";
        break;
      case "list":
        Object.assign(block, { flavour: "affine:list", type: operation.style, checked: operation.checked ?? false, order: operation.order ?? null });
        block.childIds = (operation.children ?? []).map(add);
        break;
      case "code":
        Object.assign(block, { flavour: "affine:code", language: operation.language ?? null });
        break;
      case "divider":
        block.flavour = "affine:divider";
        break;
      case "table":
        Object.assign(block, { flavour: "affine:table", tableData: operation.tableData, tableCellDeltas: operation.tableCellDeltas });
        break;
      case "bookmark":
        Object.assign(block, { flavour: "affine:bookmark", url: operation.url, caption: operation.caption ?? null });
        break;
      case "image":
        Object.assign(block, { flavour: "affine:image", sourceId: operation.sourceId, caption: operation.caption ?? null });
        break;
      case "latex":
        Object.assign(block, { flavour: "affine:latex", latex: operation.latex });
        break;
    }
    return id;
  };
  const rootBlockIds = operations.map(add);
  return renderBlocksToMarkdown({ rootBlockIds, blocksById }).markdown;
}

/**
 * Returns a warning naming the first block whose written form differs from the source Markdown,
 * or null when the operations hold everything the source tokens hold.
 */
export function contentLoss(
  source: GuardToken[],
  operations: MarkdownOperation[],
  parse: (markdown: string) => GuardToken[],
): string | null {
  const shape = (tokens: GuardToken[]) => lines(shapes(tokens, 0, tokens.length));
  const expected = shape(source),
    actual = shape(parse(written(operations)));
  const at = expected.findIndex((line, i) => line !== actual[i]);
  const index = at < 0 ? (expected.length === actual.length ? -1 : expected.length) : at;
  if (index < 0) return null;
  const [from, to] = [describe(expected[index]), describe(actual[index])];
  return `Markdown block ${index + 1} (${from}) would be written as ${to === from ? `${to} with different formatting, links or attributes` : to}, so the write would change content.`;
}
