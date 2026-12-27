import MarkdownIt from "markdown-it";
import type { MarkdownListStyle, MarkdownOperation, MarkdownParseResult, TextDelta } from "./types.js";
import {
  AFFINE_INLINE_LATEX_NODE,
  AFFINE_LINKED_PAGE_REFERENCE_NODE,
  isInlineEmbedDelta,
} from "./richText.js";
import { markdownItMath } from "./math.js";
import { type Kept, unkeptTokenWarnings } from "./accounting.js";
import { contentLoss, type GuardToken } from "./guard.js";
import { isSafeUrlInput, normalizeBlockUrl } from "../urlSafety.js";

type TokenLike = {
  type: string;
  tag?: string;
  attrs?: Array<[string, string]>;
  level: number;
  nesting: number;
  content: string;
  info?: string;
  children?: TokenLike[];
  attrGet?: (name: string) => string | null;
};

const MAX_MARKDOWN_NESTING = 100;
// markdown-it supports maxNesting; its DefinitelyTyped Options omits that field.
const markdownOptions = {
  html: false,
  linkify: true,
  breaks: false,
  maxNesting: MAX_MARKDOWN_NESTING,
};
const md = new MarkdownIt(markdownOptions).use(markdownItMath);
// linkify-it also links bare domains, and .md, .py, .sh, and .rs are country TLDs, so
// README.md became http://README.md. Like AFFiNE's own GFM import, require a scheme,
// "www.", or an email address (which linkify-it reports as "mailto:").
const matchLinks = md.linkify.match.bind(md.linkify);
md.linkify.match = text => (matchLinks(text) ?? []).filter(
  link => link.schema.endsWith(":") || /^www\./i.test(link.raw),
);

type MarkdownParseOptions = {
  resolveSourceImage?: (url: string) => string | undefined;
  preserveStandaloneLinks?: boolean;
};

type ParseState = MarkdownParseOptions & {
  operations: MarkdownOperation[];
  warnings: string[];
  warningSet: Set<string>;
  unsupportedCount: number;
  /** Every token the operations hold; see accounting.ts. */
  kept: Kept;
};

function isRelativeLink(href: string): boolean {
  return !/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(href);
}

function addWarning(state: ParseState, warning: string): void {
  if (!state.warningSet.has(warning)) {
    state.warningSet.add(warning);
    state.warnings.push(warning);
  }
}

function isJsonString(value: string): boolean {
  try {
    return typeof JSON.parse(value) === "string";
  } catch {
    return false;
  }
}

function isGeneratedFrontmatter(lines: string[]): boolean {
  let index = 0;
  const readJsonString = (key: string): boolean => {
    const prefix = `${key}: `;
    const line = lines[index];
    if (!line?.startsWith(prefix) || !isJsonString(line.slice(prefix.length))) {
      return false;
    }
    index += 1;
    return true;
  };

  if (!readJsonString("docId") || !readJsonString("title")) {
    return false;
  }
  if (lines[index] === "tags: []") {
    index += 1;
  } else if (lines[index] === "tags:") {
    index += 1;
    const firstTagIndex = index;
    while (lines[index]?.startsWith("  - ")) {
      if (!isJsonString(lines[index].slice(4))) {
        return false;
      }
      index += 1;
    }
    if (index === firstTagIndex) {
      return false;
    }
  } else {
    return false;
  }
  if (lines[index] !== "lossy: true" && lines[index] !== "lossy: false") {
    return false;
  }
  index += 1;
  if (lines[index]?.startsWith("fidelityRisk: ") && !readJsonString("fidelityRisk")) {
    return false;
  }
  return index === lines.length;
}

function stripGeneratedFrontmatter(source: string): string {
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match || !isGeneratedFrontmatter(match[1].split(/\r?\n/))) {
    return source;
  }
  return source.slice(match[0].length).replace(/^\r?\n/, "");
}

function getAttr(token: TokenLike, name: string): string {
  if (typeof token.attrGet === "function") {
    return token.attrGet(name) ?? "";
  }
  if (!Array.isArray(token.attrs)) {
    return "";
  }
  for (const [key, value] of token.attrs) {
    if (key === name) {
      return value;
    }
  }
  return "";
}

function findMatchingToken(tokens: TokenLike[], start: number, openType: string, closeType: string): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === openType) {
      depth += 1;
    } else if (token.type === closeType) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findMatchingInline(tokens: TokenLike[], start: number, openType: string, closeType: string): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === openType) {
      depth += 1;
    } else if (token.type === closeType) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function deltaToString(deltas: TextDelta[]): string {
  return deltas.map(delta => delta.insert).join("");
}

function hasInlineEmbed(deltas: TextDelta[]): boolean {
  return deltas.some(isInlineEmbedDelta);
}

function getInlineEmbedTaskPrefix(
  deltas: TextDelta[],
): { checked: boolean; prefixLength: number } | null {
  let leadingText = "";
  for (const delta of deltas) {
    if (isInlineEmbedDelta(delta)) {
      break;
    }
    leadingText += delta.insert;
  }

  const match = leadingText.match(/^\[(\s|x|X)\]\s+/);
  if (!match) {
    return null;
  }
  return {
    checked: match[1].toLowerCase() === "x",
    prefixLength: match[0].length,
  };
}

function deltaToText(deltas: TextDelta[]): string {
  const text = deltaToString(deltas);
  return hasInlineEmbed(deltas) ? text : text.trim();
}

/**
 * Strip deltas corresponding to the first line (up to and including the first
 * "\n" separator).  Used by callout parsing to remove the `[!NOTE]` marker
 * line from the collected blockquote deltas.
 */
function stripFirstDeltaLine(deltas: TextDelta[]): TextDelta[] {
  const result: TextDelta[] = [];
  let pastNewline = false;
  for (const delta of deltas) {
    if (pastNewline) {
      result.push(delta);
      continue;
    }
    const nlIndex = delta.insert.indexOf("\n");
    if (nlIndex >= 0) {
      pastNewline = true;
      const remainder = delta.insert.slice(nlIndex + 1);
      if (remainder.length > 0) {
        result.push({ ...delta, insert: remainder });
      }
    }
  }
  return result;
}

const LINKED_PAGE_SCHEME = "LinkedPage:";

/**
 * Extract the target page id from a `LinkedPage:<docId>` link destination.
 * Returns null for any other destination so regular links keep their
 * existing behavior.
 */
function linkedPageIdFromHref(href: string): string | null {
  if (!href.startsWith(LINKED_PAGE_SCHEME)) {
    return null;
  }
  const pageId = href.slice(LINKED_PAGE_SCHEME.length).trim();
  return pageId.length > 0 ? pageId : null;
}

/**
 * Build the native reference-node delta AFFiNE uses for inline linked-doc
 * references (same shape as database linked-doc rows).
 */
function linkedPageDelta(pageId: string): TextDelta {
  return {
    insert: AFFINE_LINKED_PAGE_REFERENCE_NODE,
    attributes: { reference: { type: "LinkedPage", pageId } },
  };
}

/** Build the embed delta AFFiNE uses for inline math. */
function inlineLatexDelta(latex: string): TextDelta {
  return { insert: AFFINE_INLINE_LATEX_NODE, attributes: { latex } };
}

/** Fold a display-math block into container text, which can only hold inline math. */
function appendContainedDisplayMath(deltas: TextDelta[], token: TokenLike, state: ParseState): boolean {
  const latex = token.content.trim();
  if (!latex) {
    return false;
  }
  if (deltas.length > 0) {
    deltas.push({ insert: "\n" });
  }
  deltas.push(inlineLatexDelta(latex));
  state.kept.set(token, "native"); // reported here
  state.unsupportedCount += 1;
  addWarning(state, "Display math inside lists or quotes was imported as inline math.");
  return true;
}

function renderInline(children: TokenLike[], state?: ParseState): TextDelta[] {
  const kept = state?.kept;
  function applyAttrs(deltas: TextDelta[], attrs: NonNullable<TextDelta["attributes"]>): TextDelta[] {
    return deltas.map(delta => ({
      insert: delta.insert,
      attributes: { ...delta.attributes, ...attrs },
    }));
  }

  function renderRange(start: number, end: number): TextDelta[] {
    const output: TextDelta[] = [];
    for (let i = start; i < end; i += 1) {
      const token = children[i];
      switch (token.type) {
        case "text":
        case "text_special":
        case "html_inline":
          kept?.set(token, "native");
          output.push({ insert: token.content });
          break;
        case "code_inline":
          kept?.set(token, "native");
          output.push({ insert: token.content, attributes: { code: true } });
          break;
        case "math_inline":
          kept?.set(token, "native");
          output.push(inlineLatexDelta(token.content));
          break;
        case "softbreak":
          kept?.set(token, "native");
          output.push({ insert: "\n" });
          break;
        case "hardbreak":
          // AFFiNE text has one kind of line break; the marker spaces or backslash are syntax.
          kept?.set(token, "native");
          output.push({ insert: "\n" });
          break;
        case "image": {
          kept?.set(token, "text");
          const src = getAttr(token, "src");
          const alt = token.content ?? "";
          output.push({ insert: `![${alt}](${src})` });
          break;
        }
        case "link_open": {
          const close = findMatchingInline(children, i, "link_open", "link_close");
          if (close < 0) {
            break;
          }
          kept?.set(token, "native");
          const href = getAttr(token, "href");
          const linkedPageId = linkedPageIdFromHref(href);
          if (linkedPageId) {
            // The reference shows the linked page's title, so the label is held by the reference too,
            // and marks that cover the whole label move onto the reference.
            const label = renderRange(i + 1, close).filter(delta => delta.insert.trim());
            const reference = linkedPageDelta(linkedPageId);
            for (const mark of ["bold", "italic", "strike", "code"])
              if (label.length && label.every(delta => delta.attributes?.[mark] === true))
                reference.attributes = { [mark]: true, ...reference.attributes };
            output.push(reference);
            i = close;
            break;
          }
          const inner = renderRange(i + 1, close);
          output.push(...applyAttrs(inner.length > 0 ? inner : [{ insert: href }], { link: href }));
          i = close;
          break;
        }
        case "strong_open":
        case "em_open":
        case "s_open": {
          const close = findMatchingInline(children, i, token.type, token.type.replace("_open", "_close"));
          if (close < 0) {
            break;
          }
          kept?.set(token, "native");
          const attrs = token.type === "strong_open" ? { bold: true } : token.type === "em_open" ? { italic: true } : { strike: true };
          output.push(...applyAttrs(renderRange(i + 1, close), attrs));
          i = close;
          break;
        }
        default:
          break;
      }
    }
    return output;
  }

  return renderRange(0, children.length);
}

function extractSingleLink(children: TokenLike[]): { href: string; text: string } | null {
  const filtered = children.filter(token => {
    if (token.type === "text" && token.content.trim() === "") {
      return false;
    }
    return true;
  });

  if (filtered.length < 3) {
    return null;
  }

  if (
    filtered[0].type !== "link_open" ||
    findMatchingInline(filtered, 0, "link_open", "link_close") !== filtered.length - 1
  ) {
    return null;
  }

  const href = getAttr(filtered[0], "href");
  if (!href) {
    return null;
  }

  // A bookmark caption is plain text, so a formatted or mixed label stays a paragraph with a link.
  const inner = filtered.slice(1, filtered.length - 1);
  if (!inner.every(token => token.type === "text")) {
    return null;
  }
  const text = deltaToText(renderInline(inner)) || href;
  return { href, text };
}

function parseTable(tokens: TokenLike[], start: number, end: number, state: ParseState): {
  rows: number;
  columns: number;
  tableData: string[][];
  tableCellDeltas: TextDelta[][][];
} | null {
  const kept = state.kept;
  const rows: string[][] = [];
  const rowDeltas: TextDelta[][][] = [];

  let i = start;
  while (i < end) {
    const token = tokens[i];
    if (token.type === "tr_open") {
      const trClose = findMatchingToken(tokens, i, "tr_open", "tr_close");
      if (trClose < 0 || trClose > end) {
        break;
      }
      const cells: string[] = [];
      const cellDeltas: TextDelta[][] = [];
      let j = i + 1;
      while (j < trClose) {
        const cellOpen = tokens[j];
        if (cellOpen.type === "th_open" || cellOpen.type === "td_open") {
          const cellClose = findMatchingToken(
            tokens,
            j,
            cellOpen.type,
            cellOpen.type === "th_open" ? "th_close" : "td_close"
          );
          if (cellClose < 0 || cellClose > trClose) {
            break;
          }
          let cellText = "";
          let deltas: TextDelta[] = [];
          kept.set(cellOpen, "native");
          for (let k = j + 1; k < cellClose; k += 1) {
            if (tokens[k].type === "inline") {
              kept.set(tokens[k], "native");
              deltas = renderInline(tokens[k].children ?? [], state);
              cellText = deltaToText(deltas);
              break;
            }
          }
          cells.push(cellText);
          cellDeltas.push(deltas);
          j = cellClose + 1;
          continue;
        }
        j += 1;
      }
      rows.push(cells);
      rowDeltas.push(cellDeltas);
      kept.set(token, "native");
      i = trClose + 1;
      continue;
    }

    if (token.type === "thead_open" || token.type === "tbody_open") kept.set(token, "native");
    i += 1;
  }

  if (rows.length === 0) {
    return null;
  }

  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (columns === 0) {
    return null;
  }

  const tableData = rows.map(row => {
    const normalized = [...row];
    while (normalized.length < columns) {
      normalized.push("");
    }
    return normalized;
  });

  const tableCellDeltas = rowDeltas.map(row => {
    const normalized = [...row];
    while (normalized.length < columns) {
      normalized.push([]);
    }
    return normalized;
  });

  return {
    rows: tableData.length,
    columns,
    tableData,
    tableCellDeltas,
  };
}

// Blocks a list item keeps as native children, mapped to their closing token ("" for single tokens).
const LIST_CHILD_BLOCKS: Record<string, string> = {
  heading_open: "heading_close",
  blockquote_open: "blockquote_close",
  fence: "",
  code_block: "",
  hr: "",
};

function collectQuoteText(
  tokens: TokenLike[],
  start: number,
  end: number,
  state: ParseState,
): { text: string; deltas: TextDelta[] } {
  const lines: string[] = [];
  const allDeltas: TextDelta[] = [];
  let firstLine = true;
  for (let i = start; i < end; i += 1) {
    const token = tokens[i];
    if (token.type === "inline") {
      // The quote's own paragraphs become its lines; text from any other block inside it is flattened.
      const direct = tokens[i - 1]?.type === "paragraph_open" && tokens[i - 1].level === tokens[start - 1].level + 1;
      if (direct) state.kept.set(tokens[i - 1], "native");
      state.kept.set(token, direct ? "native" : "text");
      const lineDeltas = renderInline(token.children ?? [], state);
      const line = deltaToText(lineDeltas);
      if (line) {
        if (!firstLine) {
          allDeltas.push({ insert: "\n" });
        }
        allDeltas.push(...lineDeltas);
        lines.push(line);
        firstLine = false;
      }
      continue;
    }
    if (token.type === "fence" || token.type === "code_block") {
      state.kept.set(token, "text");
      const language = (token.info ?? "").trim();
      const codeBody = token.content.replace(/\n$/, "");
      const fenceText = `\`\`\`${language}\n${codeBody}\n\`\`\``;
      if (!firstLine) {
        allDeltas.push({ insert: "\n" });
      }
      allDeltas.push({ insert: fenceText });
      lines.push(fenceText);
      firstLine = false;
      continue;
    }
    if (token.type === "math_block" && appendContainedDisplayMath(allDeltas, token, state)) {
      lines.push(AFFINE_INLINE_LATEX_NODE);
      firstLine = false;
    }
  }

  return { text: lines.join("\n"), deltas: allDeltas };
}

function hasCalloutAdmonition(tokens: TokenLike[], start: number): boolean {
  const inline = tokens[start + 1];
  if (tokens[start]?.type !== "paragraph_open" || inline?.type !== "inline") {
    return false;
  }
  // Read the source before inline formatting or escapes turn it into a marker.
  const marker = inline.content.split("\n", 1)[0].trim();
  return /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i.test(marker);
}

function parseList(
  tokens: TokenLike[],
  start: number,
  end: number,
  defaultStyle: Exclude<MarkdownListStyle, "todo">,
  state: ParseState,
): MarkdownOperation[] {
  const operations: MarkdownOperation[] = [];
  // markdown-it stores the start as a number, and a list may start at 0.
  const listStart = getAttr(tokens[start - 1], "start");
  let i = start;

  while (i < end) {
    const token = tokens[i];
    if (token.type === "list_item_open") {
      const close = findMatchingToken(tokens, i, "list_item_open", "list_item_close");
      if (close < 0 || close > end) {
        state.unsupportedCount += 1;
        addWarning(state, "Malformed markdown list item was ignored.");
        break;
      }

      let itemDeltas: TextDelta[] = [];
      let hasParagraph = false;
      const nestedOperations: MarkdownOperation[] = [];
      state.kept.set(token, "native");

      let cursor = i + 1;
      while (cursor < close) {
        const current = tokens[cursor];
        // The item's first paragraph is its text; each later one is a native paragraph child.
        if (current.type === "paragraph_open" && current.level === token.level + 1) {
          const paragraphClose = findMatchingToken(tokens, cursor, "paragraph_open", "paragraph_close");
          const inline = tokens[cursor + 1]?.type === "inline" ? tokens[cursor + 1] : undefined;
          if (paragraphClose < 0 || paragraphClose > close || !inline) {
            cursor += 1;
            continue;
          }
          const deltas = renderInline(inline.children ?? [], state);
          if (hasParagraph || nestedOperations.length > 0) {
            const text = deltaToText(deltas);
            if (text) nestedOperations.push({ type: "paragraph", text, deltas });
          } else {
            if (itemDeltas.length > 0) itemDeltas.push({ insert: "\n" });
            itemDeltas.push(...deltas);
          }
          hasParagraph = true;
          state.kept.set(current, "native");
          state.kept.set(inline, "native");
          cursor = paragraphClose + 1;
          continue;
        }
        if (current.type === "inline") {
          // Text of a block the item cannot hold, such as a table, joins the item text.
          state.kept.set(current, "text");
          const deltas = renderInline(current.children ?? [], state);
          if (nestedOperations.length > 0) {
            // Text after a child block stays after it, as a native paragraph child.
            const text = deltaToText(deltas);
            if (text) nestedOperations.push({ type: "paragraph", text, deltas });
          } else {
            if (itemDeltas.length > 0) {
              itemDeltas.push({ insert: "\n" });
            }
            itemDeltas.push(...deltas);
          }
        }

        if (current.type === "math_block") {
          // Inline math in the item text, or in its own paragraph child once the item has children.
          const deltas: TextDelta[] = nestedOperations.length > 0 ? [] : itemDeltas;
          if (appendContainedDisplayMath(deltas, current, state)) {
            if (deltas !== itemDeltas) nestedOperations.push({ type: "paragraph", text: deltaToText(deltas), deltas });
          }
        }

        // AFFiNE 0.27.4 accepts paragraph (headings and quotes included), callout, code and divider
        // blocks under affine:list, so these become native children in source order.
        const childClose = LIST_CHILD_BLOCKS[current.type];
        if (childClose !== undefined) {
          const blockClose = childClose ? findMatchingToken(tokens, cursor, current.type, childClose) : cursor;
          if (blockClose < 0 || blockClose > close) {
            state.unsupportedCount += 1;
            addWarning(state, "Malformed block inside a markdown list item was ignored.");
            break;
          }
          nestedOperations.push(...parseBlocks(tokens, cursor, blockClose + 1, state));
          cursor = blockClose + 1;
          continue;
        }
        if (current.type === "bullet_list_open" || current.type === "ordered_list_open") {
          const nestedClose = findMatchingToken(
            tokens,
            cursor,
            current.type,
            current.type === "bullet_list_open" ? "bullet_list_close" : "ordered_list_close"
          );
          if (nestedClose < 0 || nestedClose > close) {
            state.unsupportedCount += 1;
            addWarning(state, "Malformed nested list was ignored.");
            break;
          }
          state.kept.set(current, "native");
          const nestedStyle = current.type === "ordered_list_open" ? "numbered" : "bulleted";
          nestedOperations.push(...parseList(tokens, cursor + 1, nestedClose, nestedStyle, state));
          cursor = nestedClose + 1;
          continue;
        }

        cursor += 1;
      }

      let style: MarkdownListStyle = defaultStyle;
      let checked: boolean | undefined;
      const containsInlineEmbed = hasInlineEmbed(itemDeltas);
      const itemRawText = deltaToString(itemDeltas);
      let itemText = containsInlineEmbed ? itemRawText : itemRawText.trim();
      const embedTask = containsInlineEmbed
        ? getInlineEmbedTaskPrefix(itemDeltas)
        : null;
      const taskMatch = containsInlineEmbed
        ? null
        : itemText.match(/^\[(\s|x|X)\]\s+([\s\S]*)$/);
      const task = embedTask ?? (taskMatch
        ? {
            checked: taskMatch[1].toLowerCase() === "x",
            prefixLength: itemRawText.length - taskMatch[2].length,
            text: taskMatch[2],
          }
        : null);
      if (task) {
        style = "todo";
        checked = task.checked;
        itemText = "text" in task ? task.text : itemText.slice(task.prefixLength);
        let remaining = task.prefixLength;
        const trimmedDeltas: TextDelta[] = [];
        for (const delta of itemDeltas) {
          if (remaining <= 0) {
            trimmedDeltas.push(delta);
            continue;
          }
          if (remaining >= delta.insert.length) {
            remaining -= delta.insert.length;
            continue;
          }
          trimmedDeltas.push({ ...delta, insert: delta.insert.slice(remaining) });
          remaining = 0;
        }
        itemDeltas = trimmedDeltas;
      }

      operations.push({
        type: "list",
        text: itemText,
        style,
        ...(style === "todo" ? { checked: Boolean(checked) } : {}),
        ...(style === "numbered" && operations.length === 0 ? { order: listStart === "" ? 1 : Number(listStart) } : {}),
        deltas: itemDeltas,
        ...(nestedOperations.length > 0 ? { children: nestedOperations } : {}),
      });
      i = close + 1;
      continue;
    }

    i += 1;
  }

  return operations;
}

function parseTokens(tokens: TokenLike[], start: number, end: number, state: ParseState): void {
  let i = start;

  while (i < end) {
    const token = tokens[i];

    switch (token.type) {
      case "heading_open": {
        const close = findMatchingToken(tokens, i, "heading_open", "heading_close");
        if (close < 0 || close >= end) {
          state.unsupportedCount += 1;
          addWarning(state, "Malformed markdown heading was ignored.");
          i += 1;
          break;
        }

        const levelNum = Number((token.tag ?? "h1").replace("h", ""));
        const level = Math.max(1, Math.min(6, levelNum)) as 1 | 2 | 3 | 4 | 5 | 6;
        const inline = tokens.slice(i + 1, close).find(inner => inner.type === "inline");
        const headingDeltas = inline ? renderInline(inline.children ?? [], state) : [];
        const text = deltaToText(headingDeltas);
        state.kept.set(token, "native");
        if (inline) state.kept.set(inline, "native");
        state.operations.push({ type: "heading", level, text, deltas: headingDeltas });
        i = close + 1;
        break;
      }

      case "paragraph_open": {
        const close = findMatchingToken(tokens, i, "paragraph_open", "paragraph_close");
        if (close < 0 || close >= end) {
          state.unsupportedCount += 1;
          addWarning(state, "Malformed markdown paragraph was ignored.");
          i += 1;
          break;
        }

        const inline = tokens.slice(i + 1, close).find(inner => inner.type === "inline");
        if (!inline) {
          i = close + 1;
          break;
        }

        const children = inline.children ?? [];
        const keep = (): void => {
          state.kept.set(token, "native");
          state.kept.set(inline, "native");
        };
        const singleLink = state.preserveStandaloneLinks ? null : extractSingleLink(children);
        if (singleLink && linkedPageIdFromHref(singleLink.href) === null && !isRelativeLink(singleLink.href)) {
          keep();
          for (const child of children) state.kept.set(child, "native");
          if (children.some(token => token.type === "image")) {
            state.unsupportedCount += 1;
            addWarning(state, "A Markdown image used as a link label was imported as plain text.");
          }
          if (isSafeUrlInput(singleLink.href)) {
            state.operations.push({ type: "bookmark", url: singleLink.href, caption: singleLink.text });
          } else {
            state.unsupportedCount += 1;
            addWarning(state, "Standalone Markdown links with unsupported destinations were imported as plain text.");
            state.operations.push({ type: "paragraph", text: singleLink.text });
          }
          i = close + 1;
          break;
        }

        const standaloneImage = children.length === 1 && children[0].type === "image";
        if (standaloneImage) {
          const imageToken = children[0];
          const src = getAttr(imageToken, "src");
          const alt = deltaToString(renderInline(imageToken.children ?? [])) || imageToken.content || undefined;
          if (isSafeUrlInput(src)) {
            keep();
            state.kept.set(imageToken, "native"); // reported here
            const url = normalizeBlockUrl(src, "bookmark");
            const sourceId = url.startsWith("affine://blob/") ? state.resolveSourceImage?.(url) : undefined;
            if (sourceId) {
              state.operations.push({ type: "image", sourceId, caption: alt });
            } else {
              state.unsupportedCount += 1;
              addWarning(state, url.startsWith("affine://blob/")
                ? "Markdown images with AFFiNE blob references unavailable from the source document were imported as bookmarks."
                : "Markdown images were imported as bookmark blocks (external image blobs are not auto-uploaded).");
              state.operations.push({ type: "bookmark", url: src, caption: alt });
            }
            i = close + 1;
            break;
          }
          state.kept.set(imageToken, "native"); // reported here
          state.unsupportedCount += 1;
          addWarning(state, "Markdown images with relative, empty, or unsupported destinations were imported as plain text.");
        }

        const paragraphDeltas = renderInline(children, standaloneImage ? undefined : state);
        const text = deltaToText(paragraphDeltas);
        if (text.length > 0) {
          keep();
          state.operations.push({ type: "paragraph", text, deltas: paragraphDeltas });
        }
        i = close + 1;
        break;
      }

      case "fence":
      case "code_block": {
        const language = (token.info ?? "").trim() || undefined;
        const code = token.content.replace(/\n$/, "");
        state.kept.set(token, "native");
        state.operations.push({ type: "code", text: code, language });
        i += 1;
        break;
      }

      case "math_block": {
        state.kept.set(token, "native"); // an empty one is reported below
        const latex = token.content.trim();
        if (latex) {
          state.operations.push({ type: "latex", latex });
        } else {
          state.unsupportedCount += 1;
          addWarning(state, "Empty display math blocks were skipped.");
        }
        i += 1;
        break;
      }

      case "hr":
        state.kept.set(token, "native");
        state.operations.push({ type: "divider" });
        i += 1;
        break;

      case "blockquote_open": {
        const close = findMatchingToken(tokens, i, "blockquote_open", "blockquote_close");
        if (close < 0 || close >= end) {
          state.unsupportedCount += 1;
          addWarning(state, "Malformed blockquote was ignored.");
          i += 1;
          break;
        }
        const quoteResult = collectQuoteText(tokens, i + 1, close, state);
        if (hasCalloutAdmonition(tokens, i + 1)) {
          state.kept.set(token, "native");
          const deltas = stripFirstDeltaLine(quoteResult.deltas);
          state.operations.push({ type: "callout", text: deltaToText(deltas), deltas });
        } else {
          const text = deltaToText(quoteResult.deltas);
          if (text.length > 0) {
            state.kept.set(token, "native");
            state.operations.push({ type: "quote", text, deltas: quoteResult.deltas });
          }
        }
        i = close + 1;
        break;
      }

      case "bullet_list_open":
      case "ordered_list_open": {
        const close = findMatchingToken(
          tokens,
          i,
          token.type,
          token.type === "bullet_list_open" ? "bullet_list_close" : "ordered_list_close"
        );
        if (close < 0 || close >= end) {
          state.unsupportedCount += 1;
          addWarning(state, "Malformed markdown list was ignored.");
          i += 1;
          break;
        }
        const style = token.type === "ordered_list_open" ? "numbered" : "bulleted";
        state.kept.set(token, "native");
        state.operations.push(...parseList(tokens, i + 1, close, style, state));
        i = close + 1;
        break;
      }

      case "table_open": {
        const close = findMatchingToken(tokens, i, "table_open", "table_close");
        if (close < 0 || close >= end) {
          state.unsupportedCount += 1;
          addWarning(state, "Malformed markdown table was ignored.");
          i += 1;
          break;
        }
        const parsedTable = parseTable(tokens, i + 1, close, state);
        state.kept.set(token, "native"); // an unreadable one is reported below
        if (!parsedTable) {
          state.unsupportedCount += 1;
          addWarning(state, "Unsupported markdown table structure was ignored.");
          i = close + 1;
          break;
        }
        state.operations.push({
          type: "table",
          rows: parsedTable.rows,
          columns: parsedTable.columns,
          tableData: parsedTable.tableData,
          tableCellDeltas: parsedTable.tableCellDeltas,
        });
        i = close + 1;
        break;
      }

      // markdown-it runs with html:false, so it never emits html_block tokens; raw HTML arrives as text.
      default:
        i += 1;
        break;
    }
  }
}

// Parses a token range as top-level blocks and returns them instead of appending to the document.
function parseBlocks(tokens: TokenLike[], start: number, end: number, state: ParseState): MarkdownOperation[] {
  const outer = state.operations;
  state.operations = [];
  try {
    parseTokens(tokens, start, end, state);
    return state.operations;
  } finally {
    state.operations = outer;
  }
}

export function parseInlineMarkdown(source: string): TextDelta[] {
  return renderInline((md.parseInline(source, {})[0]?.children ?? []) as unknown as TokenLike[]);
}

const reparse = (markdown: string) => md.parse(markdown, {}) as unknown as GuardToken[];

/** The content guard for inline Markdown, such as a toggle summary: null when its deltas hold all of it. */
export function inlineMarkdownLoss(source: string): string | null {
  const children = (md.parseInline(source, {})[0]?.children ?? []) as unknown as GuardToken[];
  const deltas = renderInline(children as TokenLike[]);
  const block = (type: string, nesting: number): GuardToken => ({ type, nesting, level: 0, content: "" });
  return contentLoss(
    [block("paragraph_open", 1), { ...block("inline", 0), children }, block("paragraph_close", -1)],
    [{ type: "paragraph", text: deltaToText(deltas), deltas }],
    reparse,
  );
}

export function parseMarkdownToOperations(
  markdown: string,
  options: MarkdownParseOptions = {},
): MarkdownParseResult {
  const state: ParseState = {
    operations: [],
    warnings: [],
    warningSet: new Set<string>(),
    unsupportedCount: 0,
    kept: new Map(),
    ...options,
  };

  const source = markdown ?? "";
  const body = stripGeneratedFrontmatter(source);
  const tokens = md.parse(body, {}) as unknown as TokenLike[];
  // Markdown-it skips a container's body once its opener reaches maxNesting.
  // Inline tokens can legitimately have this level without losing any content.
  if (tokens.some(token => token.type.endsWith("_open") && token.level >= MAX_MARKDOWN_NESTING - 1)) {
    state.unsupportedCount += 1;
    addWarning(state, "Markdown nesting limit was reached; deeply nested content may have been omitted.");
  }
  parseTokens(tokens, 0, tokens.length, state);
  for (const warning of unkeptTokenWarnings(tokens, state.kept)) {
    state.unsupportedCount += 1;
    addWarning(state, warning);
  }
  // Token accounting names the known losses; the content guard catches any other one by rendering back.
  const loss = state.unsupportedCount ? null : contentLoss(tokens as GuardToken[], state.operations, reparse);
  if (loss) {
    state.unsupportedCount += 1;
    addWarning(state, loss);
  }
  const countBlocks = (operations: MarkdownOperation[]): number => operations.reduce(
    (count, operation) => count + 1 + (operation.type === "list" ? countBlocks(operation.children ?? []) : 0),
    0,
  );

  return {
    operations: state.operations,
    warnings: state.warnings,
    lossy: state.unsupportedCount > 0,
    stats: {
      inputChars: source.length,
      blockCount: countBlocks(state.operations),
      unsupportedCount: state.unsupportedCount,
    },
  };
}
