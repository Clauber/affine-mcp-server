import * as Y from "yjs";
import { generateNKeysBetween } from "fractional-indexing";
import {
  columnAnchorKey,
  columnGroupKey,
  columnIndexKey,
  layoutPendingKey,
  pendingFile,
  preserveTokenPattern,
} from "./keys.js";
import { parseMarkdownToOperations, parseInlineMarkdown, inlineMarkdownLoss } from "../markdown/parse.js";
import { renderBlocksToMarkdown } from "../markdown/render.js";
import { renderMarkdownImage, escapeMarkdownLinkLabel, escapeMarkdownLinkDestination } from "../markdown/safety.js";
import type { MarkdownRenderableBlock } from "../markdown/types.js";
import { attach, children, newBlock, pageFor, textValue, type ContractSession, type MarkdownSession } from "../affine/contractSession.js";
import { invalid, type Warning } from "./errors.js";
import { plain } from "./properties.js";
import { normalizeBlockUrl } from "../urlSafety.js";
export type ContractBlock = {
  type: string;
  text?: string;
  children?: ContractBlock[];
  [key: string]: any;
};
export type ContentUpdate = {
  old_str: string;
  new_str: string;
  replace_all_matches?: boolean;
};
const padding = (text: string) => [text.match(/^\s*/)?.[0] ?? "", text.match(/\s*$/)?.[0] ?? ""];
// Tag attributes hold free text such as a caption, so quotes and angle brackets are entities.
const escapeAttribute = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescapeAttribute = (text: string) =>
  text.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const attrs = (s: string) => Object.fromEntries([...s.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
/** Inline Yjs attributes that Markdown can express; every other attribute is native-only state. */
export const inlineMarkdownAttributes = new Set(["bold", "italic", "strike", "code", "link", "reference", "latex"]);

export function fenceRanges(source: string): [number, number][] {
  const ranges: [number, number][] = [];
  const lines = /^ {0,3}(`{3,}|~{3,})([^\n\r]*)/gm;
  let opening: { start: number; character: string; length: number } | undefined;
  for (const match of source.matchAll(lines)) {
    const fence = match[1];
    if (!opening) {
      if (fence[0] === "`" && match[2].includes("`")) continue;
      opening = { start: match.index!, character: fence[0], length: fence.length };
    } else if (fence[0] === opening.character && fence.length >= opening.length && !match[2].trim()) {
      ranges.push([opening.start, match.index! + match[0].length]);
      opening = undefined;
    }
  }
  if (opening) ranges.push([opening.start, source.length]);
  return ranges;
}

function escapedAt(source: string, index: number) {
  let count = 0;
  while (index > 0 && source[--index] === "\\") count++;
  return count % 2 === 1;
}

export function codeRanges(source: string): [number, number][] {
  const ranges = fenceRanges(source);
  const ticks = /`+/g;
  let match: RegExpExecArray | null;
  while ((match = ticks.exec(source))) {
    if (escapedAt(source, match.index) || ranges.some(([a, b]) => a <= match!.index && match!.index < b)) continue;
    const closing = new RegExp("(?<!`)" + match[0] + "(?!`)", "g");
    closing.lastIndex = ticks.lastIndex;
    const end = closing.exec(source);
    if (end && !/\r?\n[\t ]*\r?\n/.test(source.slice(ticks.lastIndex, end.index))) {
      ranges.push([match.index, closing.lastIndex]);
      ticks.lastIndex = closing.lastIndex;
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

export function blockTagAt(source: string, index: number, literals: [number, number][]) {
  return (
    !escapedAt(source, index) &&
    /^[ \t]*$/.test(source.slice(source.lastIndexOf("\n", index - 1) + 1, index)) &&
    !literals.some(([from, to]) => from <= index && index < to)
  );
}

function imageAt(source: string, start: number) {
  let index = start + 2,
    depth = 1;
  for (; index < source.length && depth; index++) {
    if (escapedAt(source, index)) continue;
    if (source[index] === "[") depth++;
    if (source[index] === "]") depth--;
  }
  if (depth || source[index] !== "(") return;
  const captionEnd = index - 1;
  index++;
  while (index < source.length && /\s/.test(source[index])) index++;
  const angled = source[index] === "<",
    destinationStart = index + (angled ? 1 : 0);
  if (angled) {
    index++;
    while (index < source.length && (source[index] !== ">" || escapedAt(source, index))) index++;
    if (index === source.length) return;
  } else {
    depth = 1;
    while (index < source.length) {
      if (!escapedAt(source, index)) {
        if (source[index] === "(") depth++;
        if (source[index] === ")" && --depth === 0) break;
      }
      index++;
    }
    if (index === source.length) return;
  }
  const destinationEnd = index;
  if (angled) {
    index++;
    while (index < source.length && /\s/.test(source[index])) index++;
    if (source[index] !== ")") return;
  }
  const unescape = (text: string) => text.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, "$1");
  return {
    caption: unescape(source.slice(start + 2, captionEnd)),
    source: unescape(source.slice(destinationStart, destinationEnd)).replace(/&amp;/g, "&"),
    end: index + 1,
  };
}

export function tableAxes(block: Y.Map<any>, axis: "rows" | "columns") {
  const suffix = axis === "rows" ? "rowId" : "columnId";
  return [...block.keys()]
    .filter((key) => key.startsWith("prop:" + axis + ".") && key.endsWith("." + suffix))
    .sort((a, b) =>
      String(block.get(a.slice(0, -suffix.length) + "order")).localeCompare(
        String(block.get(b.slice(0, -suffix.length) + "order")),
      ),
    )
    .map((key) => block.get(key) as string);
}

function calloutIcon(attributes: Record<string, string>) {
  if (!attributes["icon-json"]) return attributes.icon ?? "💡";
  try {
    const icon = JSON.parse(decodeURIComponent(attributes["icon-json"]));
    if (!icon || typeof icon !== "object" || Array.isArray(icon) || typeof icon.type !== "string")
      invalid("A callout icon-json attribute must encode an icon object.");
    return icon;
  } catch {
    return invalid("A callout icon-json attribute must encode an icon object.");
  }
}

export const unsupportedPlaceholder = /<!--\s*unsupported\b/i;

// CommonMark HTML block starts (types 1, 6 and 7). Contract tags and comments, which carry native
// placeholders, are not HTML blocks here.
const contractTags = new Set(["details", "summary", "callout", "columns", "column", "file", "database", "mention-page"]);
const rawHtmlTags = new Set(["pre", "script", "style", "textarea"]);
const htmlBlockTags = new Set(
  (
    "address article aside base basefont blockquote body caption center col colgroup dd dialog dir div dl dt " +
    "fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li " +
    "link main menu menuitem nav noframes ol optgroup option p param search section table tbody td tfoot th thead " +
    "title tr track ul"
  ).split(" "),
);
const completeTag =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)\s*$/;
// Line ranges [from, to) of the HTML blocks outside code in a Markdown string.
function htmlBlocks(markdown: string) {
  const literals = codeRanges(markdown),
    lines = markdown.split("\n"),
    starts: number[] = [],
    found: { from: number; to: number; first: string }[] = [];
  lines.reduce((offset, line) => (starts.push(offset), offset + line.length + 1), 0);
  for (let i = 0; i < lines.length; i++) {
    const tag = /^ {0,3}<(\/?)([A-Za-z][A-Za-z0-9-]*)(?=[\s/>]|$)/.exec(lines[i]),
      name = tag?.[2].toLowerCase();
    if (!name || contractTags.has(name) || literals.some(([a, b]) => a <= starts[i] && starts[i] < b)) continue;
    const raw = rawHtmlTags.has(name) && !tag![1];
    // Type 7 (any complete tag alone on its line) cannot interrupt a paragraph.
    if (!raw && !htmlBlockTags.has(name) && !((i === 0 || !lines[i - 1].trim()) && completeTag.test(lines[i]))) continue;
    let end = i;
    if (raw) while (end < lines.length - 1 && !new RegExp(`</${name}\\s*>`, "i").test(lines[end])) end++;
    else while (end < lines.length - 1 && lines[end + 1].trim()) end++;
    found.push({ from: i, to: end + 1, first: lines[i].trim() });
    i = end;
  }
  return found;
}
// The contract keeps each HTML block as an html code block, since AFFiNE has no native HTML block.
export function htmlBlocksAsCode(markdown: string) {
  const lines = markdown.split("\n");
  for (const block of htmlBlocks(markdown).reverse()) {
    const body = lines.slice(block.from, block.to),
      indent = body[0].match(/^ */)![0],
      fence = "`".repeat(Math.max(3, ...body.flatMap((l) => [...l.matchAll(/`+/g)].map((m) => m[0].length + 1))));
    lines.splice(block.from, body.length, `${indent}${fence}html`, ...body, `${indent}${fence}`);
  }
  return lines.join("\n");
}
export const unsupportedMarkdownWarnings = (markdown: string): Warning[] =>
  htmlBlocks(markdown).map((block) => ({
    code: "unsupported_markdown",
    message: `HTML block "${block.first}" has no native AFFiNE block, so it is kept as an html code block.`,
  }));

export function parseContractMarkdown(
  source: string,
  session: Pick<ContractSession, "ref">,
  preservedTokens: ReadonlySet<string> = new Set(),
): ContractBlock[] {
  const fences = codeRanges(source);
  const leftover = new RegExp(`${unsupportedPlaceholder.source}|${preserveTokenPattern}`, "gi");
  for (const match of source.matchAll(leftover))
    if (!preservedTokens.has(match[0]) && blockTagAt(source, match.index!, fences))
      invalid("Unsupported native tokens must remain intact in their original block.");
  const result: ContractBlock[] = [];
  const special = /<(details|callout|columns|file|database)\b[^>]*>|!\[/g;
  let start = 0,
    m: RegExpExecArray | null;
  const ordinary = (text: string, inline = false): ContractBlock[] => {
    const labels = new Map<string, string[]>();
    const localFences = codeRanges(text);
    const transformed = text.replace(
      /<mention-page\s+url="([^"]+)">([\s\S]*?)<\/mention-page>/g,
      (_m, url, label, offset) => {
        if (escapedAt(text, offset) || localFences.some(([from, to]) => from <= offset && offset < to)) return _m;
        const id = session.ref(url).docId;
        const decoded = parseInlineMarkdown(label).map((delta) => delta.insert).join("");
        labels.set(id, [...(labels.get(id) ?? []), decoded]);
        return `[${escapeMarkdownLinkLabel(decoded).replace(/\|/g, "\\|")}](LinkedPage:${id})`;
      },
    );
    const loss = inline ? inlineMarkdownLoss(transformed) : null;
    const parsed = inline
      ? { operations: [{ type: "paragraph", deltas: parseInlineMarkdown(transformed) }], lossy: !!loss, warnings: loss ? [loss] : [] }
      : parseMarkdownToOperations(htmlBlocksAsCode(transformed));
    if (parsed.lossy) invalid(parsed.warnings.join(" "));
    const labelReferences = (operations: ContractBlock[]) => {
      for (const operation of operations) {
        for (const delta of [operation.deltas ?? [], ...(operation.tableCellDeltas ?? []).flat()].flat()) {
          const ref = delta.attributes?.reference;
          if (ref?.type === "LinkedPage") ref.contractLabel = labels.get(ref.pageId)?.shift();
        }
        labelReferences(operation.children ?? []);
      }
    };
    labelReferences(parsed.operations as ContractBlock[]);
    const operations = parsed.operations as ContractBlock[];
    if (!inline) result.push(...operations);
    return operations;
  };
  // An indented construct belongs to the block that holds its indentation, such as a list item. It stands in that
  // block's Markdown as a token paragraph until the block is parsed, and then takes the token's place.
  const nested = new Map<string, ContractBlock>();
  let pending = "";
  const add = (block: ContractBlock, at: number, end: number, inline = false) => {
    const lineStart = source.lastIndexOf("\n", at - 1) + 1;
    if (!inline && lineStart < at) {
      const token = "contractnested" + crypto.randomUUID().replaceAll("-", "");
      pending += source.slice(start, lineStart) + "\n\n" + source.slice(lineStart, at) + token + "\n\n";
      nested.set(token, block);
    } else {
      ordinary(pending + source.slice(start, at));
      pending = "";
      result.push(block);
    }
    start = special.lastIndex = end;
  };
  let fenceIndex = 0;
  while ((m = special.exec(source))) {
    while (fenceIndex < fences.length && fences[fenceIndex][1] <= m.index) fenceIndex++;
    if (fenceIndex < fences.length && fences[fenceIndex][0] <= m.index) continue;
    if (escapedAt(source, m.index)) continue;
    if (m[0] === "![") {
      const image = imageAt(source, m.index);
      if (!image) continue;
      const own = blockTagAt(source, m.index, fences) && /^[ \t]*(\n|$)/.test(source.slice(image.end));
      // An image inside top-level text becomes a block of its own after that text. In a list item's text, an indented
      // block or a table row it stays in the text, which reports it as lossy, since lifting it would move it out.
      if (!own && /^([ \t]|[-*+][ \t]|\d+[.)][ \t]|\|)/.test(source.slice(source.lastIndexOf("\n", m.index - 1) + 1, m.index))) continue;
      add({ type: "image", caption: image.caption, source: image.source }, m.index, image.end, !own);
      continue;
    }
    if (!blockTagAt(source, m.index, fences)) continue;
    const tag = m[1],
      at = attrs(m[0]);
    const closing = new RegExp(`<\/?${tag}\\b[^>]*>`, "g");
    closing.lastIndex = special.lastIndex;
    let depth = 1,
      end: RegExpExecArray | null = null;
    while ((end = closing.exec(source))) {
      if (escapedAt(source, end.index) || fences.some(([from, to]) => from <= end!.index && end!.index < to)) continue;
      if (!end[0].startsWith("</") && !blockTagAt(source, end.index, fences)) continue;
      depth += end[0].startsWith("</") ? -1 : 1;
      if (depth === 0) break;
    }
    if (!end) {
      // A bare tag that nothing closes, as in "<file> is the placeholder", is prose. Contract blocks carry
      // attributes, a summary or columns.
      if (m[0] === `<${tag}>` && !/^<(summary|column)>/.test(source.slice(special.lastIndex))) continue;
      invalid(`Unclosed <${tag}> block.`);
    }
    // The body's lines carry the construct's own indentation.
    const indent = m.index - source.lastIndexOf("\n", m.index - 1) - 1;
    const body = source.slice(special.lastIndex, end.index).replace(new RegExp(`\\n[ \\t]{0,${indent}}`, "g"), "\n");
    let block: ContractBlock;
    if (tag === "details") {
      const summary = body.match(/^\s*<summary>([\s\S]*?)<\/summary>/);
      if (!summary) invalid("A details block requires a summary.");
      block = {
        type: "toggle",
        text: summary[1],
        deltas: ordinary(summary[1], true)[0]?.deltas,
        children: parseContractMarkdown(body.slice(summary[0].length), session, preservedTokens),
        padding: padding(body.slice(summary[0].length)),
      };
    } else if (tag === "callout")
      block = {
        type: "callout",
        icon: calloutIcon(at),
        color: at.color ?? "grey",
        children: parseContractMarkdown(body, session, preservedTokens),
        padding: padding(body),
      };
    else if (tag === "columns") {
      const columnBodies: string[] = [],
        literals = codeRanges(body);
      let cursor = 0,
        outside = "";
      for (const column of body.matchAll(/<column>([\s\S]*?)<\/column>/g)) {
        if (escapedAt(body, column.index!) || literals.some(([a, b]) => a <= column.index! && column.index! < b))
          continue;
        if (!blockTagAt(body, column.index!, literals) && body.slice(cursor, column.index).trim()) continue;
        outside += body.slice(cursor, column.index);
        columnBodies.push(column[1].replace(/^\t+/gm, "").replace(/[ \t]+$/gm, ""));
        cursor = column.index! + column[0].length;
      }
      // A column group stores only its columns, so text beside them would vanish.
      if ((outside + body.slice(cursor)).trim()) invalid("Text inside <columns> must sit inside a <column>.");
      const columns = columnBodies.map((column) => parseContractMarkdown(column, session, preservedTokens));
      const columnPadding = columnBodies.map(padding);
      block = { type: "columns", columns, columnPadding };
    } else if (tag === "file")
      block = { type: "file", source: at.src, name: body, caption: at.caption && unescapeAttribute(at.caption) };
    else block = { type: "database", url: at.url, text: body };
    add(block, m.index, closing.lastIndex);
  }
  ordinary(pending + source.slice(start));
  const place = (blocks: ContractBlock[], inList: boolean): ContractBlock[] =>
    blocks.map((block) => {
      const construct = block.type === "paragraph" ? nested.get(block.text!) : undefined;
      if (!construct) return block.children ? { ...block, children: place(block.children, inList || block.type === "list") } : block;
      nested.delete(block.text!);
      if (inList && construct.type === "columns") invalid("A column group cannot sit inside a list item.");
      return construct;
    });
  const placed = place(result, false);
  if (nested.size) invalid("A block tag cannot sit inside this block. Write it on a line of its own, or inside a list item.");
  return placed;
}
export function insertContractBlocks(
  session: MarkdownSession,
  blocks: Y.Map<any>,
  parent: Y.Map<any>,
  operations: ContractBlock[],
  index?: number,
): string[] {
  const inserted: string[] = [];
  for (const o of operations) {
    if (o.type === "database") {
      const ref = session.ref(o.url);
      if (ref.kind === "page" || !blocks.has(ref.blockId))
        invalid("Markdown can only retain an existing inline database.");
      if ([...blocks.values()].some((b) => b !== parent && children(b).includes(ref.blockId)))
        invalid("An inline database cannot have a second parent.");
      const a = parent.get("sys:children") as Y.Array<string>;
      if (!children(parent).includes(ref.blockId)) a.insert(index ?? a.length, [ref.blockId]);
      inserted.push(ref.blockId);
      if (index !== undefined) index++;
      continue;
    }
    if (o.type === "columns") {
      const group = crypto.randomUUID();
      // A native empty paragraph anchors the separate column notes in the document's reading order.
      attach(
        blocks,
        parent,
        newBlock("affine:paragraph", {
          type: "text",
          text: textValue(""),
          [columnAnchorKey]: group,
        }),
        index,
      );
      if (index !== undefined) index++;
      for (let i = 0; i < o.columns.length; i++) {
        const note = newBlock("affine:note", {
          displayMode: "both",
          xywh: JSON.stringify([i * 420, 0, 400, 400]),
          index: `a${i + 1}`,
          hidden: false,
          background: "var(--affine-background-primary-color)",
          [columnGroupKey]: group,
          [columnIndexKey]: i,
          [layoutPendingKey]: true,
          contractPadding: o.columnPadding?.[i] ?? ["", ""],
        });
        attach(blocks, pageFor(blocks), note);
        insertContractBlocks(session, blocks, note, o.columns[i]);
        inserted.push(note.get("sys:id"));
      }
      continue;
    }
    let b: Y.Map<any>;
    const deltas = o.deltas ?? [{ insert: o.text ?? "" }];
    const text = new Y.Text();
    text.applyDelta(deltas);
    switch (o.type) {
      case "heading":
        b = newBlock("affine:paragraph", { type: `h${o.level}`, text });
        break;
      case "paragraph":
      case "quote":
        b = newBlock("affine:paragraph", { type: o.type === "quote" ? "quote" : "text", text });
        break;
      case "list":
      case "toggle":
        b = newBlock("affine:list", {
          type: o.type === "toggle" ? "bulleted" : o.style,
          checked: o.checked ?? false,
          collapsed: o.type === "toggle",
          order: o.order === 1 ? null : (o.order ?? null),
          contractPadding: o.padding ?? ["", ""],
          text,
        });
        break;
      case "callout":
        b = newBlock("affine:callout", {
          icon: typeof o.icon === "object" ? o.icon : { type: "emoji", unicode: o.icon ?? "💡" },
          backgroundColorName: o.color ?? "grey",
          contractPadding: o.padding ?? ["", ""],
          text: textValue(""),
        });
        break;
      case "code":
        b = newBlock("affine:code", { text, language: o.language ?? null, wrap: false });
        break;
      case "divider":
        b = newBlock("affine:divider");
        break;
      case "image":
        b = newBlock("affine:image", {
          ...mediaProps(o.source, session),
          caption: o.caption ?? "",
          width: 0,
          height: 0,
        });
        break;
      case "file":
        b = newBlock("affine:attachment", {
          ...mediaProps(o.source, session),
          name: o.name ?? "file",
          size: 0,
          type: o.content_type ?? "application/octet-stream",
          style: "horizontalThin",
          caption: o.caption || undefined,
          [pendingFile]: true,
        });
        break;
      case "link":
      case "bookmark": {
        let url: string;
        try {
          url = normalizeBlockUrl(o.url, "bookmark");
        } catch (error) {
          return invalid((error as Error).message);
        }
        if (!/^https?:/.test(url)) invalid("Bookmark and link blocks require an HTTP or HTTPS URL.");
        b = newBlock("affine:bookmark", { url, caption: o.caption ?? "" });
        break;
      }
      case "latex":
        b = newBlock("affine:latex", { latex: o.latex });
        break;
      case "table": {
        if (!Number.isInteger(o.rows) || o.rows < 1 || o.rows > 100) invalid("Tables require 1 to 100 rows.");
        if (!Number.isInteger(o.columns) || o.columns < 1 || o.columns > 100)
          invalid("Tables require 1 to 100 columns.");
        b = newBlock("affine:table");
        const rowKeys = generateNKeysBetween(null, null, o.rows),
          colKeys = generateNKeysBetween(null, null, o.columns);
        const rows = rowKeys.map(() => crypto.randomUUID()),
          cols = colKeys.map(() => crypto.randomUUID());
        rows.forEach((id, i) => {
          b.set(`prop:rows.${id}.rowId`, id);
          b.set(`prop:rows.${id}.order`, rowKeys[i]);
        });
        cols.forEach((id, i) => {
          b.set(`prop:columns.${id}.columnId`, id);
          b.set(`prop:columns.${id}.order`, colKeys[i]);
        });
        rows.forEach((row, i) =>
          cols.forEach((col, j) => {
            const t = new Y.Text();
            t.applyDelta(o.tableCellDeltas?.[i]?.[j] ?? [{ insert: o.tableData[i]?.[j] ?? "" }]);
            b.set(`prop:cells.${row}:${col}.text`, t);
          }),
        );
        break;
      }
      default:
        invalid(`Unsupported Markdown block "${o.type}".`);
    }
    const id = attach(blocks, parent, b, index);
    inserted.push(id);
    if (index !== undefined) index++;
    if (o.children?.length) insertContractBlocks(session, blocks, b, o.children);
    else if (o.type === "callout" && o.text)
      insertContractBlocks(session, blocks, b, [{ type: "paragraph", text: o.text, deltas: o.deltas }]);
  }
  return inserted;
}
function mediaProps(source: any, session: Pick<ContractSession, "resolveFile">) {
  if (typeof source !== "string" || !/^(file|https?):\/\//.test(source))
    invalid("Media requires a file reference or an external URL.");
  if (!source.startsWith("file://")) return { sourceId: source };
  const sourceId = session.resolveFile(source);
  return {
    sourceId,
    ...(sourceId === source.slice(7) ? {} : { contractFileReference: { reference: source, sourceId } }),
  };
}
export type MarkdownSpan = {
  id: string;
  parentId: string;
  flavour: string;
  start: number;
  end: number;
  markdown: string;
  ownMarkdown: string;
  opaque: boolean;
  children: MarkdownSpan[];
  /** What an opaque block matches by instead of its ID, set when the new blocks carry no protected tokens. */
  key?: string;
};
export type RenderedMarkdown = {
  markdown: string;
  unknown_block_ids: string[];
  spans: Map<string, MarkdownSpan>;
  roots: MarkdownSpan[];
};

function canonicalInline(source: string) {
  const plainText = (text: string) => text.replace(/(\w)\\_(?=\w)/g, "$1_");
  const parts: string[] = [];
  let cursor = 0,
    opening: { start: number; length: number } | undefined;
  for (const match of source.matchAll(/`+/g)) {
    if (!opening) opening = { start: match.index!, length: match[0].length };
    else if (match[0].length === opening.length) {
      parts.push(
        plainText(source.slice(cursor, opening.start)),
        source.slice(opening.start, match.index! + match[0].length),
      );
      cursor = match.index! + match[0].length;
      opening = undefined;
    }
  }
  parts.push(plainText(source.slice(cursor)));
  return parts.join("");
}

export function markdownOf(session: MarkdownSession, doc: Y.Doc, docId: string): RenderedMarkdown {
  const mentions = new Map<string, string>();
  const expandMentions = (markdown: string) => {
    const result = markdown.replace(/contractmention[a-f0-9]{32}/g, (token) => mentions.get(token) ?? token);
    mentions.clear();
    return result;
  };
  const renderText = (value: unknown, tableCell = false) =>
    value instanceof Y.Text
      ? value.toDelta().map((delta: any) => {
          const reference = delta.attributes?.reference;
          const attributes = Object.fromEntries(
            Object.entries(delta.attributes ?? {}).filter(([key]) => inlineMarkdownAttributes.has(key)),
          );
          if (reference?.type !== "LinkedPage") return { ...delta, attributes };
          const title =
            reference.title ??
            reference.contractLabel ??
            session
              .pages?.()
              .find((page) => page.get("id") === reference.pageId)
              ?.get("title") ??
            reference.pageId;
          const token = "contractmention" + crypto.randomUUID().replaceAll("-", "");
          mentions.set(
            token,
            `<mention-page url="${session.format({ kind: "page", docId: reference.pageId }).url}">${inlineText(title, tableCell)}</mention-page>`,
          );
          delete attributes.reference;
          delete attributes.link;
          return { insert: token, attributes };
        })
      : null;
  const inlineText = (value: unknown, tableCell = false) => {
    const block: MarkdownRenderableBlock = {
      id: "inline",
      parentId: null,
      flavour: "affine:paragraph",
      type: "text",
      text: null,
      textDeltas: typeof value === "string" ? [{ insert: value }] : renderText(value),
      checked: null,
      language: null,
      childIds: [],
      url: null,
      sourceId: null,
      caption: null,
      tableData: null,
    };
    const rendered = canonicalInline(
      renderBlocksToMarkdown({
        rootBlockIds: [block.id],
        blocksById: new Map([[block.id, block]]),
      }).markdown,
    );
    const expanded = typeof value === "string" ? rendered : expandMentions(rendered);
    return tableCell ? expanded.replace(/\|/g, "\\|") : expanded;
  };
  const blocks = doc.getMap<Y.Map<any>>("blocks");
  const spans = new Map<string, MarkdownSpan>();
  const unknown: string[] = [];
  const groups = new Map<string, Y.Map<any>[]>();
  const anchored = new Set<string>();
  for (const block of blocks.values()) {
    const group = block.get("prop:" + columnGroupKey);
    if (group) {
      const notes = groups.get(group) ?? [];
      notes.push(block);
      groups.set(group, notes);
    }
    const anchor = block.get("prop:" + columnAnchorKey);
    if (anchor) anchored.add(anchor);
  }
  for (const notes of groups.values())
    notes.sort((a, b) => a.get("prop:" + columnIndexKey) - b.get("prop:" + columnIndexKey));
  const renderedGroups = new Set<string>(),
    visiting = new Set<string>();
  const parts: string[] = [];
  let offset = 0;
  const write = (text: string) => {
    parts.push(text);
    offset += text.length;
  };
  const isToggle = (block: Y.Map<any>) =>
    block.get("prop:type") === "bulleted" && block.get("prop:collapsed") && children(block).length > 0;
  const styleOf = (id: string) => {
    const block = blocks.get(id);
    return block?.get("sys:flavour") === "affine:list" && !isToggle(block) ? block.get("prop:type") : null;
  };
  // `hang`: the first child starts on its parent's line, as a callout's text does after its tag, so only its later
  // lines take the indentation.
  const renderChildren = (ids: string[], parentId: string, indent = 0, hang = false): MarkdownSpan[] => {
    const nodes: MarkdownSpan[] = [];
    let previousStyle: string | null = null,
      number = 0,
      hasOutput = false;
    for (const id of ids) {
      const block = blocks.get(id);
      if (
        block?.get("sys:flavour") === "affine:surface" ||
        (block?.get("sys:flavour") === "affine:note" && block.get("prop:displayMode") === "edgeless")
      )
        continue;
      const group = block?.get("prop:" + columnGroupKey);
      if (group && (anchored.has(group) || renderedGroups.has(group))) continue;
      const style = styleOf(id);
      const ordinal = style === "numbered"
        ? style === previousStyle ? number + 1 : (block?.get("prop:order") ?? 1)
        : 1;
      const before = offset,
        partCount = parts.length;
      if (hasOutput) write(style && style === previousStyle ? "\n" : "\n\n");
      const node = render(id, parentId, ordinal, indent, hang && !nodes.length);
      nodes.push(node);
      if (node.end > node.start) {
        hasOutput = true;
        number = ordinal;
        previousStyle = style;
      } else {
        offset = before;
        parts.length = partCount;
        node.start = node.end = before;
      }
    }
    return nodes;
  };
  const render = (id: string, parentId: string, number = 1, indent = 0, hang = false): MarkdownSpan => {
    const lead = hang ? "" : " ".repeat(indent);
    const block = blocks.get(id);
    const type = block?.get("sys:flavour") ?? "unknown";
    const node: MarkdownSpan = {
      id,
      parentId,
      flavour: type,
      start: offset,
      end: offset,
      markdown: "",
      ownMarkdown: "",
      opaque: false,
      children: [],
    };
    spans.set(id, node);
    if (!block || visiting.has(id)) {
      node.opaque = true;
      unknown.push(id);
      write(`<!-- unsupported: blockId=${id} -->`);
      node.end = offset;
      return node;
    }
    visiting.add(id);
    const kids = children(block),
      text = block.get("prop:text");
    const pad = plain(block.get("prop:contractPadding")) ?? ["", ""];
    const anchor = block.get("prop:" + columnAnchorKey);
    const group = anchor ?? block.get("prop:" + columnGroupKey);
    if (group && !renderedGroups.has(group)) {
      renderedGroups.add(group);
      node.flavour = "contract:columns";
      write("<columns>");
      for (const note of groups.get(group) ?? []) {
        const noteId = note.get("sys:id");
        const column: MarkdownSpan = {
          id: noteId,
          parentId: id,
          flavour: "contract:column",
          start: offset,
          end: offset,
          markdown: "",
          ownMarkdown: "",
          opaque: false,
          children: [],
        };
        spans.set(noteId, column);
        const columnPad = plain(note.get("prop:contractPadding")) ?? ["", ""];
        write("<column>" + columnPad[0]);
        column.children = renderChildren(children(note), noteId);
        write(columnPad[1] + "</column>");
        column.end = offset;
        node.children.push(column);
      }
      write("</columns>");
    } else if (["affine:page", "affine:note", "affine:surface"].includes(type)) {
      node.children = renderChildren(kids, id);
    } else if (type === "affine:database") {
      node.opaque = true;
      write(
        `${lead}<database url="${session.format({ kind: "block", docId, blockId: id }).url}" inline="true">${block.get("prop:title")?.toString() ?? ""}</database>`,
      );
    } else if (type === "affine:callout" || (type === "affine:list" && isToggle(block))) {
      const toggle = type === "affine:list";
      const icon = plain(block.get("prop:icon")) ?? { type: "emoji", unicode: "💡" };
      const iconAttribute =
        icon.type === "emoji" ? `icon="${icon.unicode}"` : `icon-json="${encodeURIComponent(JSON.stringify(icon))}"`;
      const open = toggle
        ? `<details><summary>${inlineText(text)}</summary>`
        : `<callout ${iconAttribute} color="${block.get("prop:backgroundColorName") ?? "grey"}">`;
      node.ownMarkdown = lead + open;
      write(lead + open + pad[0]);
      node.children = renderChildren(kids, id, indent, !pad[0].includes("\n"));
      if (!toggle && !kids.length) write(text?.toString() ?? "");
      write(pad[1] + (pad[1].includes("\n") ? " ".repeat(indent) : "") + (toggle ? "</details>" : "</callout>"));
    } else {
      const sourceId = block.get("prop:sourceId");
      const original = plain(block.get("prop:contractFileReference"));
      const mediaUrl =
        original && original.sourceId === sourceId
          ? original.reference
          : /^https?:/.test(sourceId ?? "")
            ? sourceId
            : "file://" + sourceId;
      let content: string;
      if (type === "affine:attachment") {
        const caption = block.get("prop:caption");
        content = `<file src="${mediaUrl}"${caption ? ` caption="${escapeAttribute(caption)}"` : ""}>${block.get("prop:name") ?? "file"}</file>`;
      } else if (type === "affine:image") {
        const alt = block.get("prop:caption") ?? "";
        content = sourceId
          ? mediaUrl.startsWith("file://")
            ? `![${canonicalInline(escapeMarkdownLinkLabel(alt))}](${escapeMarkdownLinkDestination(mediaUrl)})`
            : canonicalInline(renderMarkdownImage(alt, mediaUrl) ?? "")
          : "";
        if (!content) node.opaque = true;
      } else if (type === "affine:embed-linked-doc" || type === "affine:embed-synced-doc") {
        // A card has no Markdown form, so it stays a protected token that names its target page in place.
        const pageId = String(block.get("prop:pageId") ?? ""),
          title = String(session.pages?.().find((page) => page.get("id") === pageId)?.get("title") ?? "");
        node.opaque = true;
        content = `<!-- unsupported: flavour=${type} blockId=${id} page="${pageId && session.format({ kind: "page", docId: pageId }).url}" title="${escapeAttribute(title)}" -->`;
      } else if (type === "affine:code") {
        const raw = text?.toString() ?? "";
        const length = Math.max(3, ...[...raw.matchAll(/`+/g)].map((m) => m[0].length + 1));
        const fence = "`".repeat(length);
        content = fence + (block.get("prop:language") ?? "") + "\n" + raw + "\n" + fence;
      } else {
        const rowIds = type === "affine:table" ? tableAxes(block, "rows") : [];
        const colIds = type === "affine:table" ? tableAxes(block, "columns") : [];
        const deltas = renderText(text);
        const renderedBlock: MarkdownRenderableBlock = {
          id,
          parentId: null,
          flavour: type === "affine:list" ? "affine:paragraph" : type,
          type: type === "affine:list" ? "text" : (block.get("prop:type") ?? null),
          text: text?.toString() ?? null,
          textDeltas: deltas,
          checked: block.get("prop:checked") ?? null,
          language: null,
          childIds: [],
          url: block.get("prop:url") ?? null,
          sourceId: sourceId ?? null,
          caption: block.get("prop:caption") ?? null,
          latex: block.get("prop:latex") ?? null,
          tableData: rowIds.length
            ? rowIds.map((row) => colIds.map((col) => block.get(`prop:cells.${row}:${col}.text`)?.toString() ?? ""))
            : null,
          tableCellDeltas: rowIds.length
            ? rowIds.map((row) => colIds.map((col) => renderText(block.get(`prop:cells.${row}:${col}.text`), true) ?? []))
            : null,
        };
        const rendered = renderBlocksToMarkdown({ rootBlockIds: [id], blocksById: new Map([[id, renderedBlock]]) });
        node.opaque =
          rendered.lossy || !["affine:paragraph", "affine:list", "affine:divider", "affine:table"].includes(type);
        content = expandMentions(canonicalInline(rendered.markdown));
      }
      if (node.opaque) unknown.push(id);
      if (type === "affine:list") {
        const style = block.get("prop:type");
        const marker =
          style === "numbered"
            ? number + "."
            : style === "todo"
              ? block.get("prop:checked")
                ? "- [x]"
                : "- [ ]"
              : "-";
        const nestedIndent = indent + (style === "numbered" ? marker.length + 1 : 2);
        const [first, ...rest] = content.replaceAll("&#10;", "\n").split(/\r\n|\r|\n/);
        content = lead + marker + (first ? " " + first : "");
        if (rest.length) content += "\n" + rest.map((line) => " ".repeat(nestedIndent) + line).join("\n");
        node.ownMarkdown = content;
        write(content);
        if (kids.length) {
          // A toggle is a list block too, but its tag must start a block of its own.
          const firstStyle = styleOf(kids[0]);
          const tight = !!firstStyle && (firstStyle !== "numbered" || (blocks.get(kids[0])!.get("prop:order") ?? 1) === 1);
          write(tight ? "\n" : "\n\n");
          node.children = renderChildren(kids, id, nestedIndent);
        }
      } else {
        if (indent) content = content.replace(hang ? /(?<=\n)/g : /^/gm, " ".repeat(indent));
        node.ownMarkdown = content;
        write(content);
        if (kids.length) {
          write("\n\n");
          node.children = renderChildren(kids, id);
        }
      }
    }
    node.end = offset;
    visiting.delete(id);
    return node;
  };
  const roots = render(pageFor(blocks).get("sys:id"), "").children.flatMap((node) =>
    node.flavour === "affine:note" ? node.children : [node],
  );
  const markdown = parts.join("");
  for (const node of spans.values()) node.markdown = markdown.slice(node.start, node.end);
  return { markdown, unknown_block_ids: unknown, spans, roots };
}
