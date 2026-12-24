// Generated tests for the two write guards. Each fuzzer compares the source with what lands in native
// blocks through its own oracle, independent of the guard code: a write is lossless, or it reports.
import assert from "node:assert/strict";
import { isDeepStrictEqual as same } from "node:util";
import MarkdownIt from "markdown-it";
import * as Y from "yjs";
import { parseMarkdownToOperations } from "../../dist/markdown/parse.js";
import { markdownItMath } from "../../dist/markdown/math.js";
import { attach, children, newBlock, textValue } from "../../dist/affine/contractSession.js";
import { insertContractBlocks, markdownOf, parseContractMarkdown, tableAxes } from "../../dist/contract/markdown.js";
import { renderBlocksToMarkdown } from "../../dist/markdown/render.js";
import { contentLoss } from "../../dist/markdown/guard.js";
import { layoutColumns } from "../../dist/contract/columns.js";
import { editContent, replaceMarkdown, replaceWithBlocks } from "../../dist/contract/reconcile.js";
import { promoteTitleRows } from "../../dist/contract/database.js";
import { repairVideos } from "../../dist/contract/attachments.js";
import { pendingFile } from "../../dist/contract/keys.js";
import { ContractError } from "../../dist/contract/errors.js";
import { docId, page, session } from "./fixture.mjs";

let seed = 415;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const subset = (items) => items.filter(() => random() < 0.5);
const pick = (items) => items[Math.floor(random() * items.length)];

// ---------- Guard A: every Markdown shape is written losslessly or reported ----------

const md = new MarkdownIt({ html: false, linkify: true, breaks: false }).use(markdownItMath);
const EMBED = "\uFFFC";

// The content oracle: block kinds with depth, and every visible character with its marks and link.
function sourceContent(markdown) {
  const tokens = md.parse(markdown, {}),
    kinds = [],
    chars = [];
  const space = () => chars.at(-1) !== " " && chars.push(" ");
  const text = (children, strip = 0) => {
    const marks = [];
    let skip = strip;
    for (let i = 0; i < (children ?? []).length; i += 1) {
      const token = children[i];
      const mark = (name) => [...marks, ...(name ? [name] : [])].sort().join(",");
      const put = (value, name) => {
        for (const ch of value) {
          if (skip > 0) {
            skip -= 1;
            continue;
          }
          if (/\s/.test(ch)) space();
          else chars.push(ch + "|" + mark(name));
        }
      };
      if (token.type === "text" || token.type === "html_inline") put(token.content);
      else if (token.type === "code_inline") put(token.content, "code");
      else if (token.type === "softbreak" || token.type === "hardbreak") space();
      else if (token.type === "math_inline") chars.push(EMBED + "|math " + token.content.trim());
      else if (["strong_open", "em_open", "s_open"].includes(token.type))
        marks.push({ strong_open: "bold", em_open: "italic", s_open: "strike" }[token.type]);
      else if (["strong_close", "em_close", "s_close", "link_close"].includes(token.type)) marks.pop();
      else if (token.type === "link_open") {
        const href = token.attrGet("href");
        if (!href.startsWith("LinkedPage:")) {
          marks.push(`link ${href} ${token.attrGet("title") ?? ""}`);
          continue;
        }
        let close = i + 1;
        while (children[close].type !== "link_close") close += 1;
        // Marks every visible label character has move onto the page reference.
        const open = [],
          seen = [];
        for (const t of children.slice(i + 1, close)) {
          const name = { strong_open: "bold", em_open: "italic", s_open: "strike" }[t.type];
          if (name) open.push(name);
          else if (t.nesting === -1) open.pop();
          else if (/\S/.test(t.content)) seen.push(t.type === "code_inline" ? [...open, "code"] : [...open]);
        }
        const wraps = seen.length ? seen.reduce((a, b) => a.filter((m) => b.includes(m))) : [];
        // A mark on only part of the label has no place on the one reference: no native form holds it.
        const partial = [...new Set(seen.flat())].filter((m) => !wraps.includes(m)).map((m) => "partial " + m);
        chars.push(EMBED + "|" + [...new Set([...marks, ...wraps, ...partial])].sort().concat("page " + href.slice(11)).sort().join(","));
        i = close;
      } else chars.push(EMBED + "|" + token.type);
    }
  };
  let depth = 0;
  const shown = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === "list_item_open") {
      const inline = tokens[i + 1]?.type === "paragraph_open" ? tokens[i + 2] : undefined;
      const task = inline && /^\[(\s|x|X)\]\s+/.exec(inline.content);
      const list = tokens.slice(0, i).reverse().find((t) => t.level === token.level - 1 && t.nesting === 1);
      // An ordered item shows its list's start plus its position.
      const number = Number(list.attrGet("start") ?? 1) + (shown.get(list) ?? 0);
      shown.set(list, (shown.get(list) ?? 0) + 1);
      kinds.push(`${task ? `li-todo-${task[1].toLowerCase() === "x"}` : list.type === "ordered_list_open" ? `li-numbered-${number}` : "li-bullet"}@${depth}`);
      space();
      if (inline) {
        text(inline.children, task?.[0].length ?? 0);
        i += 3;
      }
      depth += 1;
    } else if (token.type === "list_item_close") depth -= 1;
    else if (token.type === "heading_open") kinds.push(`${token.tag}@${depth}`), space(), text(tokens[i + 1].children);
    else if (token.type === "paragraph_open") {
      const inQuote = tokens.slice(0, i).reverse().find((t) => t.level === token.level - 1 && t.nesting === 1)?.type === "blockquote_open";
      if (!inQuote) kinds.push(`p@${depth}`);
      space();
      text(tokens[i + 1].children);
    } else if (token.type === "blockquote_open") kinds.push(`quote@${depth}`), space();
    else if (token.type === "fence" || token.type === "code_block") {
      kinds.push(`code@${depth}`), space();
      for (const ch of token.content.replace(/\n$/, "")) /\s/.test(ch) ? space() : chars.push(ch + "|code");
    } else if (token.type === "hr") kinds.push(`hr@${depth}`);
    else if (token.type === "math_block") kinds.push(`math@${depth}`);
    else if (token.type === "table_open") {
      const close = tokens.findIndex((t, j) => j > i && t.type === "table_close");
      const align = tokens.slice(i, close).filter((t) => t.type === "th_open").map((t) => t.attrGet("style") ?? "");
      kinds.push(`table${align.some(Boolean) ? " " + align.join(",") : ""}@${depth}`);
      for (const cell of tokens.slice(i, close).filter((t) => t.type === "inline")) space(), text(cell.children);
      i = close;
    }
  }
  space();
  return { kinds, chars: chars.join("") === " " ? [] : chars.slice(chars[0] === " " ? 1 : 0, chars.at(-1) === " " ? -1 : undefined) };
}

function nativeContent({ blocks, note }) {
  const kinds = [],
    chars = [];
  const space = () => chars.at(-1) !== " " && chars.push(" ");
  const deltas = (list, extra) => {
    for (const delta of list) {
      const a = delta.attributes ?? {};
      const marks = ["bold", "italic", "strike", "code"].filter((m) => a[m] === true).concat(a.link || extra ? [`link ${a.link ?? extra} `] : []);
      if (a.reference) chars.push(EMBED + "|" + [...marks, "page " + a.reference.pageId].sort().join(","));
      else if (typeof a.latex === "string") chars.push(EMBED + "|math " + a.latex.trim());
      else for (const ch of delta.insert) /\s/.test(ch) ? space() : chars.push(ch + "|" + marks.sort().join(","));
    }
  };
  // A numbered item shows its own order, or one more than the numbered item before it.
  const walkAll = (ids, depth) => ids.reduce((number, id) => walk(id, depth, number), 0);
  const walk = (id, depth, previous) => {
    const block = blocks.get(id),
      flavour = block.get("sys:flavour"),
      type = block.get("prop:type"),
      value = block.get("prop:text"),
      number = flavour === "affine:list" && type === "numbered" ? (block.get("prop:order") ?? previous + 1) : 0;
    const kind = {
      "affine:paragraph": type === "text" ? "p" : type,
      "affine:list": type === "todo" ? `li-todo-${block.get("prop:checked") === true}` : type === "numbered" ? `li-numbered-${number}` : "li-bullet",
      "affine:code": "code",
      "affine:divider": "hr",
      "affine:table": "table",
      "affine:bookmark": "p",
      "affine:latex": "math",
    }[flavour] ?? flavour;
    kinds.push(`${kind}@${depth}`);
    space();
    if (flavour === "affine:code") for (const ch of value.toString()) /\s/.test(ch) ? space() : chars.push(ch + "|code");
    else if (flavour === "affine:bookmark") deltas([{ insert: block.get("prop:caption") ?? "" }], block.get("prop:url"));
    else if (flavour === "affine:table")
      for (const row of tableAxes(block, "rows"))
        for (const column of tableAxes(block, "columns")) space(), deltas(block.get(`prop:cells.${row}:${column}.text`)?.toDelta() ?? []);
    else if (value instanceof Y.Text) deltas(value.toDelta());
    walkAll(children(block), depth + 1);
    return number;
  };
  walkAll(children(note), 0);
  space();
  return { kinds, chars: chars.slice(chars[0] === " " ? 1 : 0, chars.at(-1) === " " ? -1 : undefined) };
}

const atoms = [
  "plain words", "**bold**", "*italic*", "~~strike~~", "`code`", "[link](https://example.com/a)",
  "[Alpha\nBeta](https://example.com/b)", "[Alpha  \nBeta](https://example.com/c)", "[Alpha\\\nBeta](https://example.com/d)",
  '[titled](https://example.com/e "Tip")', "[**bold link**](https://example.com/f)", "[](https://example.com/g)",
  "[Page](LinkedPage:page-1)", "**[Page](LinkedPage:page-2)**", "[**Page**](LinkedPage:page-3)", "[**Page** label](LinkedPage:page-4)", "line\nbreak",
  "hard  \nbreak", "back\\\nslash", "$x^2$", "\\*escaped\\*", "a &amp; b", "https://example.com/bare", "*a **b** c*",
];
const wrappers = [
  (s) => s,
  (s) => "# " + s,
  (s) => "### " + s,
  (s) => "> " + s.replace(/\n/g, "\n> "),
  (s) => "> > " + s.replace(/\n/g, "\n> > "),
  (s) => "- " + s.replace(/\n/g, "\n  "),
  (s) => "1. " + s.replace(/\n/g, "\n   "),
  (s) => "42. " + s.replace(/\n/g, "\n    "),
  (s) => "0. " + s.replace(/\n/g, "\n   "),
  (s) => "- [x] " + s.replace(/\n/g, "\n  "),
  (s) => "- Parent\n  - " + s.replace(/\n/g, "\n    "),
  (s) => "- Item\n\n  " + s.replace(/\n/g, "\n  "),
  (s) => "- Item\n\n  > " + s.replace(/\n/g, "\n  > "),
  (s) => "| H | I |\n| --- | --- |\n| " + s.replace(/\n/g, " ") + " | x |",
  (s) => "| H |\n| :--- |\n| " + s.replace(/\n/g, " ") + " |",
  (s) => "```js\n" + s + "\n```",
  (s) => s + "\n\n---\n\n" + s,
];
{
  const counts = { lossless: 0, reported: 0 };
  const inputs = new Set();
  for (const a of atoms) for (const wrap of wrappers) inputs.add(wrap(a));
  for (let i = 0; i < 1500; i += 1) inputs.add(pick(wrappers)(pick(atoms) + " " + pick(atoms)) + "\n\n" + pick(wrappers)(pick(atoms)));
  for (const markdown of inputs) {
    const parsed = parseMarkdownToOperations(markdown);
    let native;
    try {
      native = page(markdown);
    } catch (error) {
      assert.ok(parsed.lossy, `the contract refused a lossless parse of ${JSON.stringify(markdown)}: ${error.message}`);
      assert.ok(parsed.warnings.length, `lossy without a warning: ${JSON.stringify(markdown)}`);
      // A report must be real: written anyway, the operations really lose something.
      const forced = page("");
      insertContractBlocks(session, forced.blocks, forced.note, parsed.operations);
      assert.notDeepEqual(nativeContent(forced), sourceContent(markdown), `reported lossy but nothing was lost: ${JSON.stringify(markdown)}: ${parsed.warnings}`);
      forced.doc.destroy();
      counts.reported += 1;
      continue;
    }
    assert.ok(!parsed.lossy, `the contract wrote a lossy parse of ${JSON.stringify(markdown)}: ${parsed.warnings}`);
    assert.deepEqual(nativeContent(native), sourceContent(markdown), `lossless claim lost content: ${JSON.stringify(markdown)}`);
    native.doc.destroy();
    counts.lossless += 1;
  }
  assert.ok(counts.lossless > 800 && counts.reported > 100, JSON.stringify(counts));
  console.log(`PASS guard A fuzzer: ${inputs.size} Markdown shapes, ${counts.lossless} lossless and verified, ${counts.reported} reported`);
}
{
  // Audit 3 F1: a multiline link label keeps its line break and its link.
  for (const markdown of ["[Alpha\nBeta](https://example.com/a)", "[Alpha  \nBeta](https://example.com/a)", "[Alpha\\\nBeta](https://example.com/a)"]) {
    const parsed = parseMarkdownToOperations(markdown);
    assert.equal(parsed.lossy, false, markdown);
    assert.deepEqual(parsed.operations, [
      { type: "paragraph", text: "Alpha\nBeta", deltas: ["Alpha", "\n", "Beta"].map((insert) => ({ insert, attributes: { link: "https://example.com/a" } })), source: markdown },
    ]);
  }
  // Link titles, alignment and empty labels have no native form, so they report.
  for (const markdown of ['[Link](https://example.com/a "Tooltip content")', "| L | R |\n| :--- | ---: |\n| A | B |", "[](https://example.com/a)"])
    assert.ok(parseMarkdownToOperations(markdown).lossy, markdown);
  console.log("PASS guard A: multiline link labels are kept; link titles, alignment and empty labels report");
}
{
  // Audit 4 F3: the legacy writer's render-back keeps a list start, and the guard reports a write that drops it.
  const markdown = "42. Alpha\n43. Beta";
  const { operations, lossy } = parseMarkdownToOperations(markdown);
  assert.equal(lossy, false);
  assert.equal(operations[0].order, 42);
  const blocksById = new Map(
    operations.map((op, i) => [
      String(i),
      { id: String(i), parentId: null, flavour: "affine:list", type: "numbered", text: op.text, textDeltas: op.deltas, order: op.order ?? null, checked: false, language: null, childIds: [], url: null, sourceId: null, caption: null, tableData: null },
    ]),
  );
  assert.match(renderBlocksToMarkdown({ rootBlockIds: [...blocksById.keys()], blocksById }).markdown, /^42\. Alpha\n1\. Beta\n?$/);
  const unordered = operations.map(({ order, ...op }) => op);
  assert.match(contentLoss(md.parse(markdown, {}), unordered, (m) => md.parse(m, {})) ?? "no loss", /li 42\./);
  // A list may start at 0, which markdown-it stores as the number 0.
  assert.equal(parseMarkdownToOperations("0. Alpha\n1. Beta").operations[0].order, 0);
  // Audit 4 F4: a mark on part of a page-reference label has no native form, so it reports; a uniform one is kept.
  assert.ok(parseMarkdownToOperations("[**Alpha** Beta](LinkedPage:page-4)").lossy);
  assert.equal(parseMarkdownToOperations("[**Alpha Beta**](LinkedPage:page-4)").lossy, false);
  console.log("PASS guard A: list starts survive render-back or report; partial page-label marks report");
}
{
  // Audit 5 E1: a numbered child list exports as a list that keeps its start, under a paragraph, heading,
  // quote or list item, first or after a paragraph child.
  const block = (id, flavour, type, text, childIds = [], order = null) => ({
    id, parentId: null, flavour, type, text, textDeltas: [{ insert: text }], order, checked: false, language: null, childIds, url: null, sourceId: null, caption: null, tableData: null,
  });
  let checked = 0;
  for (const [flavour, type] of [["affine:paragraph", "text"], ["affine:paragraph", "h2"], ["affine:paragraph", "quote"], ["affine:list", "bulleted"], ["affine:list", "numbered"]])
    for (const start of [0, 1, 2, 42])
      for (const lead of type === "quote" ? [false] : [false, true]) {
        const blocksById = new Map([
          ["parent", block("parent", flavour, type, "Parent", lead ? ["lead", "child"] : ["child"])],
          ["lead", block("lead", "affine:paragraph", "text", "Lead")],
          ["child", block("child", "affine:list", "numbered", "Child", [], start)],
        ]);
        const { markdown, lossy } = renderBlocksToMarkdown({ rootBlockIds: ["parent"], blocksById });
        const tokens = md.parse(markdown, {});
        const list = tokens.findLastIndex((t) => t.type === "ordered_list_open");
        const label = `${type} parent${lead ? " with a lead paragraph" : ""}, start ${start}: ${JSON.stringify(markdown)}`;
        assert.equal(lossy, false, label);
        assert.ok(list >= 0, `${label} has no list`);
        assert.equal(Number(tokens[list].attrGet("start") ?? 1), start, label);
        assert.ok(tokens.slice(list).some((t) => t.type === "inline" && t.content === "Child"), label);
        checked += 1;
      }
  console.log(`PASS guard A: ${checked} child numbered lists export as lists at their start`);
}

// ---------- Guard B: native state on rows, notes and paragraphs is kept or warned ----------

// Every attribute value and reference detail the deltas hold, once per range that holds it, and a page
// reference once per marker character, so losing one of several identical occurrences counts.
const textState = (deltas) => {
  const out = [];
  let previous = {};
  for (const d of deltas) {
    const attributes = d.attributes ?? {};
    for (const [key, value] of Object.entries(attributes))
      if (key === "reference")
        for (let i = 0; i < (typeof d.insert === "string" ? d.insert.length : 1); i += 1)
          out.push(["text attribute reference", value.pageId], ...Object.entries(value).filter(([k]) => !["type", "pageId"].includes(k)).map(([k, v]) => ["reference " + k, v]));
      else if (!same(previous[key], value)) out.push(["text attribute " + key, value]);
    previous = attributes;
  }
  return out;
};
const count = (state, item, value) => state.filter(([k, v]) => k === item && same(v, value)).length;
const warned = (warnings, item) => warnings.some((w) => ["native_state_dropped", "native_state_preserved"].includes(w.code) && w.message.includes(item));

{
  // Title promotion over generated row texts.
  let checked = 0;
  for (let n = 0; n < 300; n += 1) {
    const doc = new Y.Doc(),
      blocks = doc.getMap("blocks"),
      root = newBlock("affine:page", {}, "root");
    blocks.set("root", root);
    const note = newBlock("affine:note", {}, "note");
    attach(blocks, root, note);
    const db = newBlock("affine:database", { cells: new Y.Map() }, "db");
    attach(blocks, note, db);
    const row = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "row");
    attach(blocks, db, row);
    db.get("prop:cells").set("row", { name: { value: "Migration name" } });
    const annotate = () => Object.fromEntries(subset([["underline", true], ["background", "yellow"], ["comment-a", true], ["bold", true], ["color", "red"]]));
    const segments = [];
    // Audit 4 F5: sometimes the row repeats its own reference, each marker with the same alias and comment.
    if (random() < 0.7)
      segments.push({ insert: " ".repeat(random() < 0.3 ? 2 + Math.floor(random() * 2) : 1), attributes: { ...annotate(), reference: { type: "LinkedPage", pageId: "row-page", ...Object.fromEntries(subset([["alias", "Alias"], ["params", { mode: "inspect" }]])) } } });
    for (const insert of subset(["Migration ", "name", " tail"])) segments.push({ insert, attributes: annotate() });
    if (random() < 0.2) segments.push({ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: "other-page" } } });
    if (!segments.length) segments.push({ insert: "Migration name", attributes: annotate() });
    segments.forEach((s) => Object.keys(s.attributes).length || delete s.attributes);
    row.get("prop:text").applyDelta(segments);
    if (!segments.some((s) => s.attributes?.reference?.pageId === "row-page")) row.set("prop:contractDocId", "row-page");
    const before = row.get("prop:text").toDelta();
    const entries = doc.getMap("pages"),
      entry = (id) => entries.get(id) ?? (entries.set(id, new Y.Map([["id", id]])), entries.get(id));
    entry("row-page").set("title", "Migration name");
    const fake = {
      format: (ref) => `${ref.docId}:${ref.blockId}`,
      pages: () => [...entries.values()],
      entry,
      create: async (title) => ({ id: "created", loaded: { blocks: new Y.Map() } }),
      load: async () => ({ blocks: new Y.Map() }),
      save: async () => {},
    };
    const warnings = await promoteTitleRows(fake, { ref: { docId: "host", blockId: "db" }, loaded: { blocks }, block: db }, { id: "name", name: "Name", type: "rich-text", data: {} });
    const after = textState(row.get("prop:text").toDelta());
    for (const [item, value] of textState(before)) {
      const kept = count(after, item, value) >= count(textState(before), item, value);
      assert.ok(kept || warned(warnings, item), `row ${JSON.stringify(before)} lost ${item}=${JSON.stringify(value)} silently: ${JSON.stringify(warnings)}`);
      checked += 1;
    }
    doc.destroy();
  }
  console.log(`PASS guard B fuzzer: title promotion keeps or warns ${checked} row text states across 300 generated rows`);
}
{
  // Column removal over generated continuation-note state.
  const group = "<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>";
  let checked = 0;
  const states = [
    ["background", "red"],
    ["background", { light: "#111111", dark: "#222222" }],
    ["background", "var(--affine-background-primary-color)"],
    ["comments", { review: "Keep" }],
    ["hidden", true],
    ["edgeless", { style: { borderRadius: 12 } }],
    ["lockedBySelf", true],
    ["customFlag", "x"],
  ];
  // Each state alone, then generated combinations, each after a note of each background.
  const defaultBackground = "var(--affine-background-primary-color)";
  const backgroundOf = (note) => note.get("prop:background") ?? defaultBackground;
  const predecessors = [undefined, "red", defaultBackground, { light: "#333333", dark: "#444444" }];
  const cases = [...states.map((state) => [state]), ...Array.from({ length: 60 }, () => subset(states))].flatMap((chosen) =>
    predecessors.map((previous) => [chosen, previous]),
  );
  for (const [chosen, previous] of cases) {
    const p = page(`Before\n\n${group}\n\nAfter`);
    layoutColumns(p.blocks);
    const notes = () => children(p.blocks.get("root")).map((id) => p.blocks.get(id));
    const continuation = notes().find((b) => b.get("prop:contractColumnContinuation"));
    const props = Object.fromEntries(chosen);
    for (const [key, value] of Object.entries(props)) continuation.set("prop:" + key, value);
    if (previous === undefined) notes()[0].delete("prop:background");
    else notes()[0].set("prop:background", previous);
    // An edgeless-only note on the same page keeps its own z-order through every layout pass.
    const edgeless = newBlock("affine:note", { displayMode: "edgeless", index: "z9", xywh: "[2000,2000,200,100]" }, "edgeless");
    attach(p.blocks, p.blocks.get("root"), edgeless);
    const shownBackground = backgroundOf(continuation);
    const markdown = markdownOf(session, p.doc, docId).markdown;
    const warnings = editContent(session, docId, p.doc, [{ old_str: markdown.slice(markdown.indexOf("<columns>"), markdown.indexOf("</columns>") + 10), new_str: "" }]);
    assert.equal(edgeless.get("prop:index"), "z9", "a column layout pass reindexed an edgeless-only note");
    const holder = notes().find((b) => children(b).some((id) => p.blocks.get(id).get("prop:text")?.toString() === "After"));
    // Audit 4 F2: the retained text keeps the background it showed, default or not, or a warning names it.
    assert.ok(
      same(backgroundOf(holder), shownBackground) || warned(warnings, "prop:background"),
      `After moved from a ${JSON.stringify(shownBackground)} note into a ${JSON.stringify(backgroundOf(holder))} one silently: ${JSON.stringify(warnings)}`,
    );
    checked += 1;
    for (const [key, value] of Object.entries(props)) {
      // The constructors' own background is not the user's state.
      if (key === "background" && value === "var(--affine-background-primary-color)") continue;
      const kept = same(holder.get("prop:" + key), value);
      assert.ok(kept || warned(warnings, "prop:" + key), `note lost prop:${key}=${JSON.stringify(value)} silently: ${JSON.stringify(warnings)}`);
      checked += 1;
    }
    // A note whose only state is the default background merges back into a default-background note before it.
    if (Object.keys(props).every((key) => key === "background") && props.background === defaultBackground && backgroundOf(notes()[0]) === defaultBackground)
      assert.equal(holder, notes()[0], "a continuation with no state of its own stayed separate");
    p.doc.destroy();
  }
  console.log(`PASS guard B fuzzer: column removal keeps or warns ${checked} continuation-note states and backgrounds across ${cases.length} generated pages`);
}
{
  // Audit 5 N2: moving a column group, by a substring edit or a whole replacement, keeps the background
  // each retained text showed, or a warning names prop:background. Every pair of note backgrounds, the
  // default left unset or written out included, and every position of the group.
  const defaultBackground = "var(--affine-background-primary-color)";
  const backgrounds = [undefined, defaultBackground, "red", "blue", { light: "#111111", dark: "#222222" }];
  const texts = ["Before", "Middle", "After", "Tail"];
  let checked = 0;
  for (const first of backgrounds)
    for (const continued of backgrounds)
      for (const at of [0, 1, 2, 3, 4])
        for (const command of ["update", "replace"]) {
          const p = page("Before\n\nMiddle\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter\n\nTail");
          layoutColumns(p.blocks);
          const notes = () => children(p.blocks.get("root")).map((id) => p.blocks.get(id));
          for (const [note, value] of [[notes()[0], first], [notes().find((b) => b.get("prop:contractColumnContinuation")), continued]])
            if (value === undefined) note.delete("prop:background");
            else note.set("prop:background", value);
          const shown = () =>
            Object.fromEntries(
              texts.map((text) => {
                const note = notes().find((b) => children(b).some((id) => p.blocks.get(id)?.get("prop:text")?.toString() === text));
                const value = note.get("prop:background") ?? defaultBackground;
                return [text, value instanceof Y.AbstractType ? value.toJSON() : value];
              }),
            );
          const before = shown();
          const markdown = markdownOf(session, p.doc, docId).markdown;
          const group = markdown.slice(markdown.indexOf("<columns>"), markdown.indexOf("</columns>") + 10);
          const order = [...texts];
          order.splice(at, 0, group);
          const next = order.join("\n\n");
          const warnings =
            command === "update"
              ? editContent(session, docId, p.doc, [{ old_str: markdown, new_str: next }])
              : replaceMarkdown(session, docId, p.doc, next);
          assert.equal(markdownOf(session, p.doc, docId).markdown, next, `moving the group to ${at}`);
          const after = shown();
          for (const text of texts)
            assert.ok(
              same(after[text], before[text]) || warned(warnings, "prop:background"),
              `${command} moving the group to ${at} after ${JSON.stringify(first)}/${JSON.stringify(continued)} notes moved ${text} from a ${JSON.stringify(before[text])} note into a ${JSON.stringify(after[text])} one silently: ${JSON.stringify(warnings)}`,
            );
          checked += texts.length;
          p.doc.destroy();
        }
  console.log(`PASS guard B generator: column group moves keep or warn ${checked} retained-text backgrounds`);
}
{
  // Paragraph rewrites and caption moves over generated paragraph state.
  let checked = 0;
  for (let n = 0; n < 120; n += 1) {
    const p = page("Alpha beta gamma\n\nTail");
    const paragraph = p.blocks.get(children(p.note)[0]);
    const text = paragraph.get("prop:text");
    const marks = subset([[0, 5, { "comment-a": true }], [6, 4, { underline: true }], [11, 5, { background: "yellow" }], [0, 16, { color: "red" }], [11, 5, { "comment-a": true }]]);
    for (const [index, length, attributes] of marks) text.format(index, length, attributes);
    const props = Object.fromEntries(subset([["comments", { c: "Keep" }], ["textAlign", "center"], ["customFlag", "x"]]));
    for (const [key, value] of Object.entries(props)) paragraph.set("prop:" + key, value);
    const before = [...textState(text.toDelta()), ...Object.entries(props).map(([k, v]) => ["property prop:" + k, v])];
    const edit = pick([
      ["Tail", "Tail edited"],
      ["beta", "delta"],
      ["gamma", "gamma more"],
      ["Alpha beta gamma", "Completely new words"],
      [" gamma", ""],
    ]);
    let warnings;
    try {
      warnings = editContent(session, docId, p.doc, [{ old_str: edit[0], new_str: edit[1] }]);
    } catch {
      p.doc.destroy();
      continue;
    }
    const states = [...p.blocks.values()].flatMap((b) => [
      ...textState(b.get("prop:text") instanceof Y.Text ? b.get("prop:text").toDelta() : []),
      ...Object.keys(props).filter((k) => b.has("prop:" + k)).map((k) => ["property prop:" + k, b.get("prop:" + k)]),
    ]);
    for (const [item, value] of before) {
      const kept = count(states, item, value) >= count(before, item, value);
      assert.ok(kept || warned(warnings, item.replace(/^property /, "")), `edit ${JSON.stringify(edit)} lost ${item}=${JSON.stringify(value)} silently: ${JSON.stringify(warnings)}`);
      checked += 1;
    }
    p.doc.destroy();
  }
  for (let n = 0; n < 60; n += 1) {
    const p = page(`<file src="file://vid">clip.mp4</file>\n\nCaption words`);
    for (const b of p.blocks.values()) b.delete("prop:" + pendingFile);
    const paragraph = [...p.blocks.values()].find((b) => b.get("prop:text")?.toString() === "Caption words");
    const props = Object.fromEntries(subset([["comments", { c: "Keep" }], ["textAlign", "center"]]));
    for (const [key, value] of Object.entries(props)) paragraph.set("prop:" + key, value);
    const attributes = Object.fromEntries(subset([["comment-a", true], ["underline", true], ["bold", true]]));
    if (Object.keys(attributes).length) paragraph.get("prop:text").format(0, 7, attributes);
    const id = paragraph.get("sys:id");
    const { warnings } = await repairVideos(p.blocks, async () => ({ type: "video/mp4", size: 68755 }), undefined, true);
    // A caption is a plain string: native state keeps the paragraph, and dropped Markdown marks warn.
    const native = Object.keys(props).length > 0 || Object.keys(attributes).some((key) => key !== "bold");
    assert.equal(p.blocks.has(id), native, `caption move of ${JSON.stringify({ props, attributes })}`);
    if (native) assert.ok(warned(warnings, id), JSON.stringify(warnings));
    else if (attributes.bold) assert.ok(warnings.some((w) => w.code === "caption_formatting_dropped"), JSON.stringify(warnings));
    checked += Object.keys(props).length + Object.keys(attributes).length;
    p.doc.destroy();
  }
  console.log(`PASS guard B fuzzer: paragraph rewrites and caption moves keep or warn ${checked} paragraph states`);
}
{
  // Audit 4 F1, audit 5 N1: a legacy replacement reconciles the page with the blocks the legacy writer built.
  // Every native state either stays on a block or a warning names the block that held it.
  let checked = 0;
  const descendants = (blocks, ids) => ids.flatMap((id) => [id, ...descendants(blocks, children(blocks.get(id)))]);
  const sources = ["Alpha beta gamma\n\nTail", "- Alpha beta gamma\n  - Nested child\n- Tail", "# Alpha beta gamma\n\n[Link](https://example.com/x) tail"];
  for (let n = 0; n < 240; n += 1) {
    const source = pick(sources),
      p = page(source);
    const before = [];
    for (const id of descendants(p.blocks, children(p.note))) {
      const block = p.blocks.get(id),
        text = block.get("prop:text");
      if (!(text instanceof Y.Text) || random() < 0.5) continue;
      for (const [index, length, attributes] of subset([[0, 5, { "comment-a": true }], [6, 4, { underline: true }], [11, 5, { "comment-a": true }]]))
        if (index + length <= text.length) text.format(index, length, attributes);
      for (const [key, value] of subset([["comments", { c: "Keep" }], ["textAlign", "center"], ["background", "red"], ["customFlag", "x"]]))
        block.set("prop:" + key, value);
      for (const [item, value] of textState(text.toDelta())) before.push([id, item, value]);
      for (const key of ["comments", "textAlign", "background", "customFlag"])
        if (block.has("prop:" + key)) before.push([id, "property prop:" + key, block.get("prop:" + key)]);
    }
    // Link marks are Markdown; the rebuilt blocks hold their own, so only the native state is checked.
    const total = before.filter(([, item]) => item !== "text attribute link").map(([, item, value]) => [item, value]);
    const replacement = pick([source, source, source.replace("gamma", "delta"), source.replace(/Tail|tail/, "End"), "Completely new words"]);
    const built = page(replacement);
    const lost = replaceWithBlocks(session, docId, p.doc, built.doc).map((w) => w.message);
    built.doc.destroy();
    if (replacement === source) assert.deepEqual(lost, [], `an identical replacement of ${JSON.stringify(source)} dropped state`);
    const states = [...p.blocks.values()].flatMap((b) => [
      ...textState(b.get("prop:text") instanceof Y.Text ? b.get("prop:text").toDelta() : []),
      ...["comments", "textAlign", "background", "customFlag"].filter((k) => b.has("prop:" + k)).map((k) => ["property prop:" + k, b.get("prop:" + k)]),
    ]);
    // Each occurrence the page no longer holds belongs to a block a warning names for it.
    const named = (id, item) => lost.some((message) => message.includes(`"${id}"`) && message.includes(item));
    for (const [item, value] of total) {
      const missing = count(total, item, value) - count(states, item, value),
        explained = before.filter(([id, i, v]) => i === item && same(v, value) && named(id, item)).length;
      assert.ok(missing <= explained, `replacing ${JSON.stringify(source)} with ${JSON.stringify(replacement)} lost ${item}=${JSON.stringify(value)} silently: ${JSON.stringify(lost)}`);
      checked += 1;
    }
    p.doc.destroy();
  }
  console.log(`PASS guard B fuzzer: legacy replacements keep or name ${checked} native states`);
}
{
  // Audit 5 N1: repeated paragraphs keep their own state. Two or three sections of identical text, every
  // set of annotated sections, every kind of state, and identical, dropped, reordered and heading-edited
  // replacements: each paragraph holds the state of its own section, or none with a warning naming the block.
  const kinds = {
    comment: (b, i) => b.get("prop:text").format(0, 8, { [`comment-s${i}`]: true }),
    "block comment": (b, i) => b.set("prop:comments", { [`c${i}`]: "Keep" }),
    background: (b, i) => b.set("prop:background", `color-${i}`),
    alignment: (b, i) => b.set("prop:textAlign", ["center", "right", "left"][i]),
  };
  const single = Object.values(kinds);
  kinds.combined = (b, i) => single.forEach((apply) => apply(b, i));
  const stateOf = (b) =>
    JSON.stringify([b.get("prop:text").toDelta().map((d) => d.attributes ?? null), b.get("prop:comments") ?? null, b.get("prop:background") ?? null, b.get("prop:textAlign") ?? null]);
  const permutations = (items) => (items.length < 2 ? [items] : items.flatMap((item, k) => permutations(items.filter((_, i) => i !== k)).map((rest) => [item, ...rest])));
  const plain = page("Repeated text"),
    none = stateOf(plain.blocks.get(children(plain.note)[0]));
  plain.doc.destroy();
  let cases = 0;
  for (const sectionCount of [2, 3]) {
    const indexes = [...Array(sectionCount).keys()];
    const orders = [...permutations(indexes), ...indexes.map((dropped) => indexes.filter((i) => i !== dropped))];
    for (let mask = 1; mask < 1 << sectionCount; mask += 1)
      for (const [kind, apply] of Object.entries(kinds))
        for (const order of orders)
          for (const headings of [true, false]) {
            // Without headings, only the identical replacement has one right answer.
            if (!headings && order.join() !== indexes.join()) continue;
            for (const edited of headings ? [false, true] : [false]) {
              const section = (i, rename = false) => (headings ? `## Section ${i}${rename ? " renamed" : ""}\n\n` : "") + "Repeated text";
              const p = page(indexes.map((i) => section(i)).join("\n\n"));
              const paragraphs = children(p.note).map((id) => p.blocks.get(id)).filter((b) => b.get("prop:type") === "text");
              paragraphs.forEach((b, i) => mask & (1 << i) && apply(b, i));
              const expected = paragraphs.map((b) => ({ id: b.get("sys:id"), state: stateOf(b) }));
              // A heading edit renames the first listed section's heading.
              const built = page(order.map((i, k) => section(i, edited && k === 0)).join("\n\n"));
              const warnings = replaceWithBlocks(session, docId, p.doc, built.doc);
              built.doc.destroy();
              const label = `${sectionCount} sections, mask ${mask}, ${kind}, order ${order}, headings ${headings}, edited ${edited}`;
              let current = -1,
                position = 0;
              for (const b of children(p.note).map((id) => p.blocks.get(id))) {
                if (b.get("prop:type") === "h2") current = Number(b.get("prop:text").toString().split(" ")[1]);
                else {
                  const owner = expected[headings ? current : order[position++]],
                    got = stateOf(b);
                  assert.ok(got === owner.state || (got === none && warned(warnings, owner.id)), `${label}: a paragraph holds ${got}, expected ${owner.state}: ${JSON.stringify(warnings)}`);
                }
              }
              for (const i of indexes.filter((i) => !order.includes(i)))
                if (expected[i].state !== none) assert.ok(warned(warnings, expected[i].id), `${label}: the dropped section's state is not named`);
              if (order.join() === indexes.join() && !edited) {
                assert.deepEqual(warnings, [], label);
                assert.deepEqual(children(p.note).map((id) => p.blocks.get(id)).filter((b) => b.get("prop:type") === "text").map((b) => b.get("sys:id")), expected.map((e) => e.id), label);
              }
              p.doc.destroy();
              cases += 1;
            }
          }
  }
  console.log(`PASS guard B generator: repeated paragraphs keep their own section's state or name it across ${cases} legacy replacements`);
}
{
  // Audit 5 N3: a block link into the page reaches a block that exists after a legacy replacement, or a
  // warning names the link's target. An identical replacement keeps every block ID.
  const lines = ["Alpha one", "Beta two", "Gamma three", "Delta four"];
  let cases = 0;
  for (const target of [0, 1, 2, 3, 4])
    for (const change of ["identical", "drop target", "edit other", "drop link", "drop all but link"]) {
      const p = page([...lines, "Link holder"].join("\n\n"));
      const ids = children(p.note);
      p.blocks.get(ids[4]).get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: docId, params: { blockIds: [ids[target]] } } });
      const parts = markdownOf(session, p.doc, docId).markdown.split("\n\n");
      const next =
        change === "identical" ? parts
        : change === "drop target" ? parts.filter((_, i) => i !== target)
        : change === "edit other" ? parts.map((part, i) => (i === (target + 1) % 4 ? part + " edited" : part))
        : change === "drop link" ? parts.slice(0, 4)
        : parts.slice(4);
      const built = page(next.join("\n\n"));
      const warnings = replaceWithBlocks(session, docId, p.doc, built.doc);
      built.doc.destroy();
      for (const [id, block] of p.blocks)
        for (const { attributes } of block.get("prop:text") instanceof Y.Text ? block.get("prop:text").toDelta() : [])
          for (const linked of attributes?.reference?.pageId === docId ? (attributes.reference.params?.blockIds ?? []) : [])
            assert.ok(
              p.blocks.has(linked) || warnings.some((w) => w.code === "native_state_dropped" && w.message.includes(`"${id}"`) && w.message.includes(linked)),
              `${change} of target ${target}: block ${id} links to the missing block ${linked} silently: ${JSON.stringify(warnings)}`,
            );
      if (change === "identical") {
        assert.deepEqual(warnings, []);
        assert.deepEqual(children(p.note), ids);
      }
      p.doc.destroy();
      cases += 1;
    }
  console.log(`PASS guard B generator: block links keep a target or name it across ${cases} legacy replacements`);
}
const permutations = (items) =>
  items.length < 2 ? [items] : items.flatMap((item, k) => permutations(items.filter((_, i) => i !== k)).map((rest) => [item, ...rest]));
const engines = {
  legacy: (p, target) => {
    const built = page(target);
    try {
      return replaceWithBlocks(session, docId, p.doc, built.doc);
    } finally {
      built.doc.destroy();
    }
  },
  replace: (p, target) => replaceMarkdown(session, docId, p.doc, target),
  confirmed: (p, target) => replaceMarkdown(session, docId, p.doc, target, true),
  edit: (p, target) => editContent(session, docId, p.doc, [{ old_str: markdownOf(session, p.doc, docId).markdown, new_str: target }]),
};
// Applies a write and returns its warnings, or the refusal after checking that it changed nothing.
function attempt(p, apply, target, label) {
  let changed = false;
  const onUpdate = () => (changed = true);
  p.doc.on("update", onUpdate);
  try {
    return { warnings: apply(p, target) };
  } catch (error) {
    assert.ok(error instanceof ContractError, `${label}: ${error.stack}`);
    assert.ok(!changed, `${label}: a refused write changed the page`);
    return { error };
  } finally {
    p.doc.off("update", onUpdate);
  }
}
const names = (warnings, id) => warnings.some((w) => w.code === "native_state_dropped" && w.message.includes(`"${id}"`));
{
  // Round 8 F1: repeated paragraphs whose neighbours repeat too. One to three repeated paragraphs precede
  // each copy, so no finite context tells the copies apart. Every reorder, drop and insertion of whole
  // sections, edits, every annotated subset and every engine: no state lands on another paragraph, and an
  // annotated paragraph whose state is gone is named by a warning, or the write refuses unchanged.
  const fillers = [
    ["Context"],
    ["Context", "Subcontext"],
    ["Context", "Subcontext", "Detail"],
    ["Repeated text"],
    ["Context", "Repeated text"],
    ["Repeated text", "Repeated text"],
  ];
  const inserted = "Inserted paragraph";
  const stateOf = (b) => [
    ...(b.get("prop:text")?.toDelta() ?? []).flatMap((d) => Object.keys(d.attributes ?? {}).filter((k) => k.startsWith("comment-")).map((k) => k.slice(8))),
    ...(b.has("prop:background") ? [b.get("prop:background")] : []),
  ];
  let cases = 0,
    kept = 0,
    named = 0,
    refused = 0;
  for (const filler of fillers)
    for (const n of [2, 3]) {
      const indexes = [...Array(n).keys()];
      const variants = [
        ...permutations(indexes).map((order) => ({ order })),
        ...indexes.map((dropped) => ({ order: indexes.filter((i) => i !== dropped) })),
        ...[...Array(n + 1).keys()].map((at) => ({ order: [...indexes.slice(0, at), 9, ...indexes.slice(at)] })),
        ...[indexes, [...indexes].reverse()].flatMap((order) => [order[0], order.at(-1)].map((edited) => ({ order, edited }))),
        // A new paragraph inside a section, before its last copy, holds no one's state.
        ...indexes.map((inside) => ({ order: indexes, inside })),
      ];
      const section = (i, edited, inside) =>
        [`## Section ${i}`, ...filler, ...(inside === i ? [inserted] : []), "Repeated text" + (edited === i ? " updated" : "")].join("\n\n");
      for (const { order, edited, inside } of variants)
        for (let mask = 1; mask < 1 << n; mask += 1)
          for (const every of [false, true])
            for (const [engine, apply] of Object.entries(engines)) {
              const p = page(indexes.map((i) => section(i)).join("\n\n"));
              const annotated = [];
              let current = -1,
                position = 0;
              for (const id of children(p.note)) {
                const b = p.blocks.get(id);
                if (b.get("prop:type") === "h2") {
                  current += 1;
                  position = 0;
                  continue;
                }
                if (mask & (1 << current) && (every || position === filler.length)) {
                  const value = `s${current}p${position}`;
                  b.get("prop:text").format(0, 4, { [`comment-${value}`]: true });
                  b.set("prop:background", value);
                  annotated.push({ id, value });
                }
                position += 1;
              }
              const label = `filler ${filler}, order ${order}, edited ${edited}, inside ${inside}, mask ${mask}, every ${every}, ${engine}`;
              const { warnings, error } = attempt(p, apply, order.map((i) => section(i, edited, inside)).join("\n\n"), label);
              cases += 1;
              if (error) {
                refused += 1;
                p.doc.destroy();
                continue;
              }
              const seen = new Map();
              current = -1;
              for (const id of children(p.note)) {
                const b = p.blocks.get(id);
                if (b.get("prop:type") === "h2") {
                  current = Number(b.get("prop:text").toString().split(" ")[1]);
                  position = 0;
                  continue;
                }
                if (b.get("prop:text").toString() === inserted) {
                  assert.deepEqual(stateOf(b), [], `${label}: the inserted paragraph took state: ${JSON.stringify(warnings)}`);
                  continue;
                }
                for (const value of stateOf(b)) {
                  assert.equal(value, `s${current}p${position}`, `${label}: state ${value} sits on section ${current} paragraph ${position}: ${JSON.stringify(warnings)}`);
                  seen.set(value, (seen.get(value) ?? 0) + 1);
                }
                position += 1;
              }
              for (const { id, value } of annotated) {
                assert.ok((seen.get(value) ?? 0) <= 2, `${label}: state ${value} was copied`);
                if (seen.get(value) === 2) kept += 1;
                else {
                  assert.ok(names(warnings, id), `${label}: ${value} lost state silently: ${JSON.stringify(warnings)}`);
                  named += 1;
                }
              }
              p.doc.destroy();
            }
    }
  console.log(`PASS guard B generator: ${cases} writes over repeated neighbours misplace no state; ${kept} states kept, ${named} named, ${refused} writes refused`);
}
{
  // Round 8 F1: an empty paragraph with state after repeated text keeps it on an empty paragraph of its own
  // section, or a warning names it, or the write refuses unchanged. Its state never moves onto text.
  // update_content keeps empty paragraphs, which Markdown cannot show, before the next kept block, so there
  // their section is not checked; bef8dd1 places them the same way.
  const targets = [
    "## Section 0\n\nContext\n\n## Section 1\n\nContext edited",
    "## Section 0\n\nContext edited\n\n## Section 1\n\nContext",
    "## Section 1\n\nContext\n\n## Section 0\n\nContext",
    "## Section 0\n\nContext",
    "## Section 1\n\nContext",
    "## Section 9\n\nContext\n\n## Section 0\n\nContext\n\n## Section 1\n\nContext",
  ];
  let cases = 0;
  for (const target of targets)
    for (let mask = 1; mask < 4; mask += 1)
      for (const [engine, apply] of Object.entries(engines)) {
        const p = page("");
        const empties = [0, 1].map((i) => {
          for (const [type, text] of [["h2", `Section ${i}`], ["text", "Context"]]) attach(p.blocks, p.note, newBlock("affine:paragraph", { type, text: textValue(text) }));
          return attach(p.blocks, p.note, newBlock("affine:paragraph", { type: "text", text: textValue(""), ...(mask & (1 << i) ? { background: `e${i}` } : {}) }));
        });
        const label = `${JSON.stringify(target)}, mask ${mask}, ${engine}`;
        const { warnings, error } = attempt(p, apply, target, label);
        cases += 1;
        if (!error) {
          let section;
          for (const b of children(p.note).map((id) => p.blocks.get(id))) {
            if (b.get("prop:type") === "h2") section = b.get("prop:text").toString().split(" ")[1];
            if (b.has("prop:background"))
              assert.ok(
                b.get("prop:text").toString() === "" && (engine === "edit" || b.get("prop:background") === `e${section}`),
                `${label}: ${b.get("prop:background")} sits on "${b.get("prop:text")}" in section ${section}`,
              );
          }
          empties.forEach((id, i) => {
            if (mask & (1 << i) && !p.blocks.has(id)) assert.ok(names(warnings, id), `${label}: e${i} lost silently: ${JSON.stringify(warnings)}`);
          });
        }
        p.doc.destroy();
      }
  console.log(`PASS guard B generator: ${cases} writes keep empty-paragraph state off other blocks`);
}
{
  // Round 8 F2: a block shows the background of the note it sits in. Text that moves between page notes
  // with different backgrounds, by any reorder, drop or insertion and through every engine, keeps the
  // background it showed, or a warning names the block it came from, or the write refuses unchanged.
  const lines = ["Alpha", "Beta", "Gamma", "Delta"];
  const targets = [
    ...permutations([0, 1, 2, 3]),
    ...[[0, 2], [1, 3], [2, 0], [3, 1], [0, 1, 3], [2, 3, 0], [3, 0]],
    ...[0, 1, 2, 3, 4].map((at) => [...[2, 3, 0, 1].slice(0, at), -1, ...[2, 3, 0, 1].slice(at)]),
  ].map((order) => order.map((i) => (i < 0 ? "Inserted" : lines[i])));
  const backgroundOf = (note) => note.get("prop:background") ?? "var(--affine-background-primary-color)";
  let cases = 0,
    moved = 0;
  for (const [first, second] of [["red", "blue"], ["red", "red"]])
    for (const target of targets)
      for (const [engine, apply] of Object.entries(engines)) {
        const p = page("Alpha\n\nBeta");
        p.note.set("prop:background", first);
        const other = attach(p.blocks, p.blocks.get("root"), newBlock("affine:note", { displayMode: "both", background: second, xywh: "[0,0,800,100]", index: "a1" }));
        for (const text of ["Gamma", "Delta"]) attach(p.blocks, p.blocks.get(other), newBlock("affine:paragraph", { type: "text", text: textValue(text) }));
        const original = new Map(
          ["note", other].flatMap((note) => children(p.blocks.get(note)).map((id) => [p.blocks.get(id).get("prop:text").toString(), { id, background: backgroundOf(p.blocks.get(note)) }])),
        );
        const label = `${first}/${second}, ${target}, ${engine}`;
        const { warnings, error } = attempt(p, apply, target.join("\n\n"), label);
        cases += 1;
        if (!error) {
          for (const note of children(p.blocks.get("root")).map((id) => p.blocks.get(id)))
            for (const id of children(note)) {
              const was = original.get(p.blocks.get(id).get("prop:text")?.toString());
              if (!was || same(was.background, backgroundOf(note))) continue;
              assert.ok(names(warnings, was.id), `${label}: ${p.blocks.get(id).get("prop:text")} changed background silently: ${JSON.stringify(warnings)}`);
              moved += 1;
            }
          if (first === second) assert.ok(!warnings.some((w) => w.message.includes("note background")), `${label}: ${JSON.stringify(warnings)}`);
        }
        p.doc.destroy();
      }
  console.log(`PASS guard B generator: ${cases} multi-note writes keep each text's note background or name it (${moved} named)`);
}
{
  // Round 8 F3: replacing the body with empty Markdown clears a body that holds only empty paragraphs,
  // while an identical nonempty replacement still keeps them with their IDs.
  for (const [source, empties, target, left] of [["", 1, "", 0], ["", 2, "", 0], ["Keep", 1, "Keep", 2], ["Keep", 1, "", 0]]) {
    const p = page(source);
    for (let i = 0; i < empties; i += 1) attach(p.blocks, p.note, newBlock("affine:paragraph", { type: "text", text: textValue("") }));
    const ids = children(p.note);
    engines.legacy(p, target);
    assert.equal(children(p.note).length, left, `${JSON.stringify(source)} with ${empties} empty paragraphs replaced by ${JSON.stringify(target)}`);
    if (left) assert.deepEqual(children(p.note), ids);
    p.doc.destroy();
  }
  console.log("PASS guard B: an empty replacement clears an empty-only body; identical replacements keep empty paragraphs");
}
