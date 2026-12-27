#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as Y from 'yjs';

import { parseMarkdownToOperations } from '../dist/markdown/parse.js';
import { renderBlocksToMarkdown } from '../dist/markdown/render.js';
import { richTextValueToDeltas } from '../dist/markdown/richText.js';
import { markdownItMath } from '../dist/markdown/math.js';
import MarkdownIt from 'markdown-it';

function markdownBlock(overrides = {}) {
  return {
    id: 'block-1',
    parentId: null,
    flavour: 'affine:paragraph',
    type: 'text',
    text: null,
    checked: null,
    language: null,
    childIds: [],
    url: null,
    sourceId: null,
    caption: null,
    tableData: null,
    textDeltas: null,
    tableCellDeltas: null,
    ...overrides,
  };
}

function renderSingleBlock(block) {
  return renderBlocksToMarkdown({
    rootBlockIds: [block.id],
    blocksById: new Map([[block.id, block]]),
  });
}

function hasDelta(deltas, insert, attrs) {
  return deltas.some(delta =>
    delta.insert === insert &&
    (attrs === undefined || Object.entries(attrs).every(([key, value]) => delta.attributes?.[key] === value))
  );
}

function calloutBlocks() {
  return new Map([
    ['callout-1', markdownBlock({
      id: 'callout-1',
      flavour: 'affine:callout',
      type: null,
      childIds: ['paragraph-1'],
    })],
    ['paragraph-1', markdownBlock({
      id: 'paragraph-1',
      parentId: 'callout-1',
      text: 'Callout body',
    })],
  ]);
}

function testRenderCalloutAsAdmonition() {
  const rendered = renderBlocksToMarkdown({
    rootBlockIds: ['callout-1'],
    blocksById: calloutBlocks(),
  });

  assert.equal(rendered.markdown, '> [!NOTE]\n> Callout body');
  assert.equal(rendered.lossy, false);
  assert.deepEqual(rendered.warnings, []);
}

function testParseAdmonitionAsCallout() {
  const parsed = parseMarkdownToOperations('> [!NOTE]\n> Callout body');

  assert.deepEqual(parsed.operations, [{
    type: 'callout',
    text: 'Callout body',
    deltas: [{ insert: 'Callout body' }],
  }]);
  assert.equal(parsed.lossy, false);
}

function testOnlyUnformattedAdmonitionMarkersCreateCallouts() {
  for (const marker of ['\\[!NOTE]', '**[!NOTE]**', '`[!NOTE]`', '# [!NOTE]', '> [!NOTE]']) {
    const parsed = parseMarkdownToOperations(`> ${marker}\n> Quote body`);
    assert.equal(parsed.operations[0]?.type, 'quote', marker);
    assert.equal(parsed.operations[0]?.text, '[!NOTE]\nQuote body', marker);
  }

  const bold = parseMarkdownToOperations('> **[!NOTE]**\n> Body').operations[0];
  assert.ok(hasDelta(bold.deltas, '[!NOTE]', { bold: true }));

  const embedded = parseMarkdownToOperations('> [!NOTE]\n> [ref](LinkedPage:target)').operations[0];
  assert.equal(embedded.type, 'callout');
  assert.equal(embedded.text, ' ', 'a native embed is represented by a space of text');
  assert.deepEqual(embedded.deltas, [{
    insert: ' ',
    attributes: { reference: { type: 'LinkedPage', pageId: 'target' } },
  }]);
}

function testParserRetainsInlineDeltas() {
  const examples = [
    ['## A **bold** heading', 'heading', 'A bold heading', 'bold', { bold: true }],
    ['A **bold** paragraph', 'paragraph', 'A bold paragraph', 'bold', { bold: true }],
    ['> A *quoted* value', 'quote', 'A quoted value', 'quoted', { italic: true }],
    ['> [!NOTE]\n> A ~~removed~~ value', 'callout', 'A removed value', 'removed', { strike: true }],
  ];

  for (const [markdown, type, text, insert, attrs] of examples) {
    const parsed = parseMarkdownToOperations(markdown);
    assert.equal(parsed.operations.length, 1, markdown);
    assert.equal(parsed.operations[0]?.type, type, markdown);
    assert.equal(parsed.operations[0]?.text, text, markdown);
    assert.ok(hasDelta(parsed.operations[0]?.deltas ?? [], insert, attrs), markdown);
  }
  assert.equal(parseMarkdownToOperations(examples[0][0]).operations[0]?.level, 2);
  assert.ok(
    !hasDelta(parseMarkdownToOperations(examples[3][0]).operations[0]?.deltas ?? [], '[!NOTE]'),
    'callout marker must not leak into rich-text deltas',
  );
}

function testNestedListParserPreservesHierarchyAndRichText() {
  const parsed = parseMarkdownToOperations([
    '## Plan',
    '',
    '- Parent **A**',
    '  - Child *A1*',
    '    - [x] Grandchild ~~done~~',
    '  - Child A2',
    '- Parent B',
  ].join('\n'));

  assert.equal(parsed.operations.length, 3);
  const [, parent, sibling] = parsed.operations;
  assert.equal(parent.type, 'list');
  assert.equal(parent.text, 'Parent A');
  assert.equal(sibling.text, 'Parent B');
  assert.deepEqual(parent.children.map(child => child.text), ['Child A1', 'Child A2']);
  const grandchild = parent.children[0].children[0];
  assert.equal(grandchild.style, 'todo');
  assert.equal(grandchild.checked, true);
  assert.ok(hasDelta(parent.deltas, 'A', { bold: true }));
  assert.ok(hasDelta(parent.children[0].deltas, 'A1', { italic: true }));
  assert.ok(hasDelta(grandchild.deltas, 'done', { strike: true }));
  assert.equal(parsed.stats.blockCount, 6, 'count every descendant and the heading');
  assert.equal(parsed.stats.unsupportedCount, 0);
  assert.equal(parsed.lossy, false);
  assert.deepEqual(parsed.warnings, []);
}

function testMixedNestedListParserPreservesOrderAndTaskStates() {
  const parsed = parseMarkdownToOperations([
    '1. First',
    '   - [ ] [pending](https://example.com)',
    '     1. `code`',
    '     2. Done',
    '   - [X] complete',
    '2. Second',
  ].join('\n'));

  assert.deepEqual(parsed.operations.map(item => [item.text, item.style]), [
    ['First', 'numbered'],
    ['Second', 'numbered'],
  ]);
  const [pending, complete] = parsed.operations[0].children;
  assert.deepEqual([pending.style, pending.checked], ['todo', false]);
  assert.deepEqual([complete.style, complete.checked], ['todo', true]);
  assert.deepEqual(pending.children.map(item => [item.text, item.style]), [
    ['code', 'numbered'],
    ['Done', 'numbered'],
  ]);
  assert.ok(hasDelta(pending.deltas, 'pending', { link: 'https://example.com' }));
  assert.ok(hasDelta(pending.children[0].deltas, 'code', { code: true }));
  assert.equal(parsed.stats.blockCount, 6);
  assert.equal(parsed.lossy, false);
  assert.deepEqual(parsed.warnings, []);

  const emptyParent = parseMarkdownToOperations('-\n  - Child');
  assert.equal(emptyParent.operations.length, 1);
  assert.equal(emptyParent.operations[0].text, '');
  assert.equal(emptyParent.operations[0].children[0].text, 'Child');
  assert.equal(emptyParent.stats.blockCount, 2);
  assert.equal(emptyParent.lossy, false);
}

function testUnsupportedListContentRetainsTruthfulWarnings() {
  const trailing = parseMarkdownToOperations('- Parent\n  - Child\n\n  Tail **after**\n- Next');
  assert.equal(trailing.operations[0].text, 'Parent');
  assert.deepEqual(trailing.operations[0].children.map(child => [child.type, child.text]), [
    ['list', 'Child'],
    ['paragraph', 'Tail after'],
  ]);
  assert.ok(hasDelta(trailing.operations[0].children[1].deltas, 'after', { bold: true }));
  assert.equal(trailing.operations[1].text, 'Next');
  assert.equal(trailing.lossy, false);
  assert.deepEqual(trailing.warnings, []);

  const code = parseMarkdownToOperations('- Parent\n\n  ```js\n  kept()\n  ```\n  - Child');
  assert.equal(code.operations[0].text, 'Parent');
  assert.deepEqual(code.operations[0].children.map(child => [child.type, child.text, child.language]), [
    ['code', 'kept()', 'js'],
    ['list', 'Child', undefined],
  ]);
  assert.equal(code.lossy, false);

  const quoteHoldsList = parseMarkdownToOperations('> Reasons:\n> - first\n> - second');
  assert.equal(quoteHoldsList.operations[0].text, 'Reasons:\nfirst\nsecond');
  assert.equal(quoteHoldsList.lossy, true);
  assert.ok(quoteHoldsList.warnings.some(warning => /Lists inside markdown blockquotes were flattened/.test(warning)));

  const table = parseMarkdownToOperations('- Parent\n\n  | Header | Value |\n  | --- | --- |\n  | A | B |');
  assert.match(table.operations[0].text, /Header\nValue\nA\nB/);
  assert.equal(table.lossy, true);
  assert.ok(table.warnings.some(warning => /Tables inside.*flattened/.test(warning)));
}

// AEK-415: Notion lists whose items hold a quote with a link lost the quote into the item text.
function testListItemQuotesBecomeNativeChildren() {
  const item = n => `"Review ${n}." Source: [review ${n}](https://example.com/r${n})`;
  const shapes = {
    blank: [1, 2, 3].map(n => `${n}. Pain point ${n}\n\n   > ${item(n)}`).join('\n\n'),
    tight: [1, 2, 3].map(n => `${n}. Pain point ${n}\n   > ${item(n)}`).join('\n'),
    tab: [1, 2, 3].map(n => `${n}. Pain point ${n}\n\t> ${item(n)}`).join('\n'),
    crlf: [1, 2, 3].map(n => `${n}. Pain point ${n}\r\n\r\n   > ${item(n)}`).join('\r\n\r\n'),
  };
  // The Notion export shape: inline HTML titles, <br /> inside the quote and escaped pipes.
  const notion = [1, 2, 3].map(n =>
    `${n}. <b>Title ${n} \\| role \\| date</b>\n   > Quoted line ${n}<br />Source: [https://example.com/${n}](https://example.com/${n})`,
  ).join('\n');
  for (const markdown of [notion, notion.replace(/^ {3}>/gm, '\t>')]) {
    const parsed = parseMarkdownToOperations(markdown);
    assert.equal(parsed.lossy, false);
    assert.deepEqual(parsed.warnings, []);
    parsed.operations.forEach((operation, index) => {
      const n = index + 1;
      assert.match(operation.text, new RegExp(`Title ${n} \\| role \\| date`));
      assert.deepEqual(operation.children.map(child => child.type), ['quote']);
      assert.match(operation.children[0].text, new RegExp(`^Quoted line ${n}`));
      assert.ok(hasDelta(operation.children[0].deltas, `https://example.com/${n}`, { link: `https://example.com/${n}` }));
    });
  }
  for (const [name, markdown] of Object.entries(shapes)) {
    const parsed = parseMarkdownToOperations(markdown);
    assert.equal(parsed.lossy, false, name);
    assert.deepEqual(parsed.warnings, [], name);
    assert.equal(parsed.stats.blockCount, 6, name);
    parsed.operations.forEach((operation, index) => {
      const n = index + 1;
      assert.equal(operation.text, `Pain point ${n}`, name);
      assert.equal(operation.children.length, 1, name);
      const [quote] = operation.children;
      assert.equal(quote.type, 'quote', name);
      assert.equal(quote.text, `"Review ${n}." Source: review ${n}`, name);
      assert.ok(hasDelta(quote.deltas, `review ${n}`, { link: `https://example.com/r${n}` }), name);
    });

    // Export keeps each quote inside its item, so a second import gives the same tree.
    const blocksById = new Map();
    const rootBlockIds = parsed.operations.map((operation, index) => {
      const id = `item-${index}`;
      const quoteId = `quote-${index}`;
      blocksById.set(id, markdownBlock({ id, flavour: 'affine:list', type: 'numbered', text: operation.text, textDeltas: operation.deltas, childIds: [quoteId] }));
      blocksById.set(quoteId, markdownBlock({ id: quoteId, parentId: id, type: 'quote', text: operation.children[0].text, textDeltas: operation.children[0].deltas }));
      return id;
    });
    const rendered = renderBlocksToMarkdown({ rootBlockIds, blocksById });
    assert.equal(rendered.lossy, false, name);
    assert.equal((rendered.markdown.match(/^ {3}> /gm) ?? []).length, 3, rendered.markdown);
    assert.equal((rendered.markdown.match(/\]\(https:/g) ?? []).length, 3, rendered.markdown);
    const reparsed = parseMarkdownToOperations(rendered.markdown);
    assert.deepEqual(reparsed.operations.map(operation => [operation.text, operation.children?.[0]?.type, operation.children?.[0]?.text]),
      parsed.operations.map(operation => [operation.text, 'quote', operation.children[0].text]), name);
  }

  const withSource = parseMarkdownToOperations('1. Pain point\n\n   > "Review."\n\n   Source: [review](https://example.com/r)');
  assert.equal(withSource.lossy, false);
  assert.deepEqual(withSource.operations[0].children.map(child => [child.type, child.text]), [
    ['quote', '"Review."'],
    ['paragraph', 'Source: review'],
  ]);
}

// AEK-415 round 3: no block structure becomes item or quote text while the result says lossless.
function testFlattenedStructureIsNativeOrReportedLossy() {
  const heading = parseMarkdownToOperations('- Parent\n\n  ## Child heading\n\n  After');
  assert.equal(heading.lossy, false);
  assert.deepEqual(heading.warnings, []);
  assert.equal(heading.operations[0].text, 'Parent');
  assert.deepEqual(heading.operations[0].children.map(child => [child.type, child.level, child.text]), [
    ['heading', 2, 'Child heading'],
    ['paragraph', undefined, 'After'],
  ]);
  // Export keeps the heading inside its item, so a second import gives the same tree.
  const rendered = renderBlocksToMarkdown({
    rootBlockIds: ['item'],
    blocksById: new Map([
      ['item', markdownBlock({ id: 'item', flavour: 'affine:list', type: 'bulleted', text: 'Parent', childIds: ['child'] })],
      ['child', markdownBlock({ id: 'child', parentId: 'item', type: 'h2', text: 'Child heading' })],
    ]),
  });
  assert.equal(rendered.markdown.trim(), '- Parent\n\n  ## Child heading');
  assert.deepEqual(parseMarkdownToOperations(rendered.markdown).operations[0].children.map(child => child.type), ['heading']);

  for (const [markdown, warning] of [
    ['- ![image](https://example.com/a.png)', /images inside text, list items.*kept as Markdown text/],
    ['Text ![image](https://example.com/a.png) more', /images inside text.*kept as Markdown text/],
    ['> quote\n>\n> ```js\n> const secret = 123;\n> ```', /Code blocks inside markdown blockquotes were flattened/],
  ]) {
    const parsed = parseMarkdownToOperations(markdown);
    assert.equal(parsed.lossy, true, markdown);
    assert.ok(parsed.warnings.some(w => warning.test(w)), `${markdown}: ${JSON.stringify(parsed.warnings)}`);
  }
  // An image that becomes its own block is reported once, as a bookmark, not as kept text.
  const own = parseMarkdownToOperations('![image](https://example.com/a.png)');
  assert.deepEqual(own.operations.map(operation => operation.type), ['bookmark']);
  assert.ok(!own.warnings.some(w => /kept as Markdown text/.test(w)));
}

// What a Markdown document says, as one line per block in source order: the containers it sits in,
// then its text with inline markup. A quote's paragraphs compare as lines of one quote block,
// because AFFiNE stores a quote as one paragraph.
const shapeParser = new MarkdownIt({ html: false, linkify: true, breaks: false }).use(markdownItMath);
function inlineShape(children) {
  const marks = { strong: '**', em: '*', s: '~~' };
  const hrefs = [];
  return children.map((token) => {
    const mark = marks[token.type.replace(/_(open|close)$/, '')];
    if (mark) return mark;
    switch (token.type) {
      case 'text': return token.content;
      case 'code_inline': return `\`${token.content}\``;
      case 'math_inline': return `$${token.content}$`;
      case 'softbreak': case 'hardbreak': return '\n';
      case 'image': return `img(${token.attrGet('src')})`;
      case 'link_open': hrefs.push(token.attrGet('href')); return '[';
      case 'link_close': return `](${hrefs.pop()})`;
      default: return `<${token.type}>`;
    }
  }).join('').replace(/[ \t]+\n/g, '\n').trim();
}
function documentShape(markdown) {
  const lines = [];
  const path = [];
  const quotes = [];
  let quoteCount = 0;
  for (const token of shapeParser.parse(markdown, {})) {
    if (token.type === 'paragraph_open' || token.type === 'paragraph_close') continue;
    if (token.nesting === 1) {
      if (token.type === 'blockquote_open') quotes.push(++quoteCount);
      path.push(token.type === 'heading_open' ? token.tag : token.type.replace(/_open$/, ''));
      continue;
    }
    if (token.nesting === -1) {
      if (token.type === 'blockquote_close') quotes.pop();
      path.pop();
      continue;
    }
    const where = path.filter((part) => !/^(thead|tbody|tr|th|td)$/.test(part)).join('>');
    const quote = path.at(-1) === 'blockquote' ? quotes.at(-1) : undefined;
    let text;
    if (token.type === 'inline') text = inlineShape(token.children);
    else if (token.type === 'fence' || token.type === 'code_block') text = `code(${(token.info ?? '').trim()}):${token.content.replace(/\n$/, '')}`;
    else if (token.type === 'math_block') text = `math:${token.content.trim()}`;
    else text = `<${token.type}>`;
    const last = lines.at(-1);
    if (quote !== undefined && last?.quote === quote && last.where === where) last.text += `\n${text}`;
    else lines.push({ where, quote, text });
  }
  return lines.map(({ where, text }) => `${where} | ${text}`);
}

// The legacy writer's block for each operation, so the renderer reads back what a write stores.
function readBack(operations) {
  const blocksById = new Map();
  let next = 0;
  const add = (operation, parentId) => {
    const id = `shape-${next++}`;
    const text = { id, parentId, text: operation.text ?? null, textDeltas: operation.deltas ?? null };
    const block = {
      paragraph: () => markdownBlock({ ...text, type: 'text' }),
      heading: () => markdownBlock({ ...text, type: `h${operation.level}` }),
      quote: () => markdownBlock({ ...text, type: 'quote' }),
      callout: () => markdownBlock({ id, parentId, flavour: 'affine:callout', type: null }),
      list: () => markdownBlock({ ...text, flavour: 'affine:list', type: operation.style, checked: operation.checked ?? null }),
      code: () => markdownBlock({ id, parentId, flavour: 'affine:code', type: null, text: operation.text, language: operation.language ?? null }),
      divider: () => markdownBlock({ id, parentId, flavour: 'affine:divider', type: null }),
      table: () => markdownBlock({ id, parentId, flavour: 'affine:table', type: null, tableData: operation.tableData, tableCellDeltas: operation.tableCellDeltas ?? null }),
      bookmark: () => markdownBlock({ id, parentId, flavour: 'affine:bookmark', type: null, url: operation.url, caption: operation.caption ?? null }),
      latex: () => markdownBlock({ id, parentId, flavour: 'affine:latex', type: null, latex: operation.latex }),
    }[operation.type]();
    blocksById.set(id, block);
    if (operation.type === 'callout') block.childIds.push(add({ type: 'paragraph', text: operation.text, deltas: operation.deltas }, id));
    for (const child of operation.children ?? []) block.childIds.push(add(child, id));
    return id;
  };
  const rootBlockIds = operations.map((operation) => add(operation, null));
  return renderBlocksToMarkdown({ rootBlockIds, blocksById }).markdown;
}

// AEK-415 round 4: the parser accounts for every token, so no shape can lose content and still
// report lossy:false. Each case either reads back with the same blocks or reports lossy.
function testEveryShapeIsKeptOrReportedLossy() {
  const cases = [
    ['> Before\n>\n> ---\n>\n> After', 'lossy'],
    ['- Parent\n\n  > Before\n  >\n  > ---\n  >\n  > After', 'lossy'],
    ['> [!NOTE]\n> before\n>\n> ---\n> after', 'lossy'],
    ['- First\n\n  Second paragraph', 'kept'],
    ['1. One\n\n   Two\n\n   Three\n2. Next', 'kept'],
    ['- First\n\n  ---\n\n  After', 'kept'],
    ['- [ ] Task\n\n  Details', 'kept'],
    ['- Parent\n  - Child\n\n    Child detail\n- Next', 'kept'],
    ['- Parent\n\n  ## Child heading\n\n  After', 'kept'],
    ['- Parent\n\n  ```js\n  kept()\n  ```\n\n  After', 'kept'],
    ['- Parent\n\n  > Quoted\n\n  After', 'kept'],
    ['- Parent\n\n  | H | V |\n  | --- | --- |\n  | A | B |', 'lossy'],
    ['- ![image](https://example.com/a.png)', 'lossy'],
    ['> Reasons:\n> - first\n> - second', 'lossy'],
    ['> quote\n>\n> ```js\n> const x = 1;\n> ```', 'lossy'],
    ['> outer\n>\n> > inner', 'lossy'],
    ['> q\n>\n> ## h', 'lossy'],
    ['> one\n>\n> two', 'kept'],
    ['> **bold** and [link](https://example.com)', 'kept'],
    ['Text ![image](https://example.com/a.png) more', 'lossy'],
    ['![image](https://example.com/a.png)', 'lossy'],
    ['[Docs](https://example.com)', 'kept'],
    ['[**Docs**](https://example.com)', 'kept'],
    ['[a](https://a.example) [b](https://b.example)', 'kept'],
    ['# Title [link](https://example.com) `code`', 'kept'],
    ['Before\n\n---\n\nAfter', 'kept'],
    ['```\nplain\n```\n\n    indented code', 'kept'],
    ['| a | b |\n| - | - |\n| **x** | `y` |', 'kept'],
    ['| a | b |\n| - | - |\n| ![x](https://example.com/x.png) | y |', 'lossy'],
    ['- a\n\tb\n\n\n- c', 'kept'],
    ['- tab\n\n\tindented paragraph', 'kept'],
    ['Para one\nsoft line\n\n\n\nPara two', 'kept'],
    ['1. x\n   - y\n     1. z\n\n        deep', 'kept'],
    ['- item\n\n  > quote with ---\n  >\n  > ***', 'lossy'],
    ['>', 'lossy'],
  ];
  const failures = [];
  for (const [markdown, expected] of cases) {
    const parsed = parseMarkdownToOperations(markdown);
    const label = `${JSON.stringify(markdown)} warnings=${JSON.stringify(parsed.warnings)}`;
    if (parsed.lossy && parsed.warnings.length === 0) failures.push(`lossy without a warning: ${label}`);
    if (!parsed.lossy) {
      const back = readBack(parsed.operations);
      const [had, got] = [documentShape(markdown), documentShape(back)];
      if (JSON.stringify(had) !== JSON.stringify(got))
        failures.push(`lossy:false but content changed: ${label} source=${JSON.stringify(had)} readback=${JSON.stringify(got)}`);
    }
    if (parsed.lossy !== (expected === 'lossy')) failures.push(`expected ${expected}, got lossy=${parsed.lossy}: ${label}`);
  }
  assert.deepEqual(failures, [], failures.join('\n'));
  // The rule inside a quote is named; the second list paragraph is a native child, not item text.
  assert.ok(parseMarkdownToOperations('> Before\n>\n> ---\n>\n> After').warnings.some((w) => /Horizontal rules inside markdown blockquotes were dropped/.test(w)));
  const second = parseMarkdownToOperations('- First\n\n  Second paragraph').operations[0];
  assert.equal(second.text, 'First');
  assert.deepEqual(second.children.map((child) => [child.type, child.text]), [['paragraph', 'Second paragraph']]);
}

// markdown-it runs with html:false, so block HTML is text and no parser branch handles html_block.
function testBlockHtmlIsParagraphText() {
  const parsed = parseMarkdownToOperations('<div class="note">Hello</div>');
  assert.deepEqual(parsed.operations.map(operation => [operation.type, operation.text]), [['paragraph', '<div class="note">Hello</div>']]);
  assert.deepEqual(parsed.warnings, []);
  const source = readFileSync(new URL('../src/markdown/parse.ts', import.meta.url), 'utf8');
  assert.ok(!/["']html_block["']/.test(source), 'parse.ts keeps no unreachable html_block branch');
}

function testMarkdownNestingLimitReportsPossibleLoss() {
  const nestedList = depth => Array.from({ length: depth }, (_, index) =>
    `${'  '.repeat(index)}- node${index}`,
  ).join('\n');
  const supported = parseMarkdownToOperations(nestedList(49));
  assert.equal(supported.stats.blockCount, 49);
  assert.equal(supported.lossy, false);
  assert.deepEqual(supported.warnings, []);

  for (const depth of [50, 60]) {
    const limited = parseMarkdownToOperations(nestedList(depth));
    assert.equal(limited.lossy, true);
    assert.ok(limited.warnings.some(warning => /nesting limit.*omitted/.test(warning)));
  }
}

function testPlainTextExportCompatibility() {
  const legacy = renderSingleBlock(markdownBlock({ text: '  Plain text  ' }));
  const deltaBacked = renderSingleBlock(markdownBlock({
    text: '  Plain text  ',
    textDeltas: [{ insert: '  Plain text  ' }],
  }));

  assert.equal(legacy.markdown, 'Plain text');
  assert.equal(deltaBacked.markdown, legacy.markdown);
  assert.equal(deltaBacked.lossy, false);
  assert.equal(deltaBacked.stats.unsupportedInlineAttributeCount, 0);
}

function testSupportedRichTextExport() {
  const rendered = renderSingleBlock(markdownBlock({
    text: 'Plain bold italic strike code link',
    textDeltas: [
      { insert: 'Plain ' },
      { insert: 'bold', attributes: { bold: true } },
      { insert: ' ' },
      { insert: 'italic', attributes: { italic: true } },
      { insert: ' ' },
      { insert: 'strike', attributes: { strike: true } },
      { insert: ' ' },
      { insert: 'code', attributes: { code: true } },
      { insert: ' ' },
      { insert: 'link', attributes: { link: 'https://example.com' } },
    ],
  }));

  assert.equal(
    rendered.markdown,
    'Plain **bold** *italic* ~~strike~~ `code` [link](https://example.com)',
  );
  assert.equal(rendered.lossy, false);
  assert.deepEqual(rendered.warnings, []);
}

function testAllSupportedAttributeCombinationsRoundTrip() {
  const attributeNames = ['bold', 'italic', 'strike', 'code', 'link'];
  for (let mask = 1; mask < (1 << attributeNames.length); mask += 1) {
    const attributes = {};
    for (let index = 0; index < attributeNames.length; index += 1) {
      if ((mask & (1 << index)) === 0) continue;
      const name = attributeNames[index];
      attributes[name] = name === 'link' ? 'https://example.com' : true;
    }

    const rendered = renderSingleBlock(markdownBlock({
      text: 'before value after',
      textDeltas: [
        { insert: 'before ' },
        { insert: 'value', attributes },
        { insert: ' after' },
      ],
    }));
    assert.equal(rendered.lossy, false, JSON.stringify(attributes));

    const operation = parseMarkdownToOperations(rendered.markdown).operations[0];
    assert.equal(operation?.type, 'paragraph', rendered.markdown);
    assert.equal(operation?.text, 'before value after', rendered.markdown);
    const delta = operation?.deltas?.find(entry => entry.insert === 'value');
    assert.ok(delta, `${JSON.stringify(attributes)} did not round-trip from ${rendered.markdown}`);
    for (const name of attributeNames) {
      assert.equal(delta.attributes?.[name], attributes[name], `${name} differed in ${rendered.markdown}`);
    }
  }
}

function testInlineCodeBoundaryCharactersRoundTrip() {
  const rendered = renderSingleBlock(markdownBlock({
    text: 'A  spaced  and `ticks`',
    textDeltas: [
      { insert: 'A ' },
      { insert: ' spaced ', attributes: { code: true } },
      { insert: ' and ' },
      { insert: '`ticks`', attributes: { code: true } },
    ],
  }));

  assert.equal(rendered.markdown, 'A `  spaced  ` and `` `ticks` ``');
  const deltas = parseMarkdownToOperations(rendered.markdown).operations[0]?.deltas ?? [];
  assert.ok(hasDelta(deltas, ' spaced ', { code: true }));
  assert.ok(hasDelta(deltas, '`ticks`', { code: true }));
}

function testLargeInlineCodeWithManyBacktickRuns() {
  const largeCode = '`x'.repeat(150_000);
  const renderedCode = renderSingleBlock(markdownBlock({
    textDeltas: [{ insert: largeCode, attributes: { code: true } }],
  }));
  assert.ok(hasDelta(
    parseMarkdownToOperations(renderedCode.markdown).operations[0]?.deltas ?? [],
    largeCode,
    { code: true },
  ));
}

function testFormattedWhitespaceAndEquivalentRunCoalescing() {
  const whitespace = renderSingleBlock(markdownBlock({
    text: 'A  bold  B',
    textDeltas: [
      { insert: 'A ' },
      { insert: ' bold ', attributes: { bold: true } },
      { insert: ' B' },
    ],
  }));
  assert.equal(whitespace.markdown, 'A  **bold**  B');
  assert.equal(parseMarkdownToOperations(whitespace.markdown).operations[0]?.text, 'A  bold  B');

  const coalesced = renderSingleBlock(markdownBlock({
    text: 'bold code',
    textDeltas: [
      { insert: 'bo', attributes: { bold: true, highlight: 'yellow' } },
      { insert: 'ld', attributes: { bold: true } },
      { insert: ' ' },
      { insert: 'co', attributes: { code: true } },
      { insert: 'de', attributes: { code: true } },
    ],
  }));
  assert.equal(coalesced.markdown, '**bold** `code`');
  assert.equal(coalesced.stats.unsupportedInlineAttributeCount, 1);
  assert.equal(coalesced.warnings.length, 1);
}

function testUnsupportedInlineAttributeFidelity() {
  const rendered = renderSingleBlock(markdownBlock({
    text: 'marked again',
    textDeltas: [
      { insert: 'marked', attributes: { bold: true, highlight: 'yellow' } },
      { insert: ' again', attributes: { highlight: 'yellow' } },
    ],
  }));

  assert.equal(rendered.markdown, '**marked** again');
  assert.equal(rendered.lossy, true);
  assert.equal(rendered.stats.unsupportedCount, 1);
  assert.equal(rendered.stats.unsupportedInlineAttributeCount, 1);
  assert.equal(rendered.warnings.length, 1);
  assert.match(rendered.warnings[0], /inline attribute 'highlight'/);
}

function testRichTextAcrossBlockTypes() {
  const blocks = new Map([
    ['heading', markdownBlock({
      id: 'heading',
      type: 'h2',
      text: 'A bold heading',
      textDeltas: [
        { insert: 'A ' },
        { insert: 'bold', attributes: { bold: true } },
        { insert: ' heading' },
      ],
    })],
    ['quote', markdownBlock({
      id: 'quote',
      type: 'quote',
      text: 'A quote',
      textDeltas: [
        { insert: 'A ' },
        { insert: 'quote', attributes: { italic: true } },
      ],
    })],
    ['list', markdownBlock({
      id: 'list',
      flavour: 'affine:list',
      type: 'bulleted',
      text: 'done',
      textDeltas: [{ insert: 'done', attributes: { strike: true } }],
    })],
  ]);

  const rendered = renderBlocksToMarkdown({
    rootBlockIds: ['heading', 'quote', 'list'],
    blocksById: blocks,
  });
  assert.equal(rendered.markdown, '## A **bold** heading\n\n> A *quote*\n\n- ~~done~~');
  assert.equal(rendered.lossy, false);

  const parsed = parseMarkdownToOperations(rendered.markdown);
  assert.deepEqual(parsed.operations.map(operation => operation.type), ['heading', 'quote', 'list']);
  assert.ok(hasDelta(parsed.operations[0].deltas ?? [], 'bold', { bold: true }));
  assert.ok(hasDelta(parsed.operations[1].deltas ?? [], 'quote', { italic: true }));
  assert.ok(hasDelta(parsed.operations[2].deltas ?? [], 'done', { strike: true }));
}

function testTableCellRichTextRoundTrip() {
  const rendered = renderSingleBlock(markdownBlock({
    flavour: 'affine:table',
    type: null,
    tableData: [
      ['Header', 'Value'],
      ['Alpha', 'Important'],
    ],
    tableCellDeltas: [
      [[{ insert: 'Header', attributes: { bold: true } }], []],
      [[], [{ insert: 'Important', attributes: { italic: true } }]],
    ],
  }));

  assert.equal(
    rendered.markdown,
    '| **Header** | Value |\n| --- | --- |\n| Alpha | *Important* |',
  );
  const operation = parseMarkdownToOperations(rendered.markdown).operations[0];
  assert.equal(operation?.type, 'table');
  assert.deepEqual(operation?.tableData, [
    ['Header', 'Value'],
    ['Alpha', 'Important'],
  ]);
  assert.ok(hasDelta(operation?.tableCellDeltas?.[0]?.[0] ?? [], 'Header', { bold: true }));
  assert.ok(hasDelta(operation?.tableCellDeltas?.[1]?.[1] ?? [], 'Important', { italic: true }));
}

function testYTextDeltaCollection() {
  const doc = new Y.Doc();
  const value = doc.getText('rich-text');
  value.insert(0, 'Plain ');
  value.insert(6, 'bold', { bold: true });
  value.insert(10, ' ', {
    reference: { type: 'LinkedPage', pageId: 'doc-2' },
  });

  const deltas = richTextValueToDeltas(value);
  assert.deepEqual(deltas, [
    { insert: 'Plain ' },
    { insert: 'bold', attributes: { bold: true } },
    {
      insert: ' ',
      attributes: { reference: { type: 'LinkedPage', pageId: 'doc-2' } },
    },
  ]);

  const rendered = renderSingleBlock(markdownBlock({
    text: value.toString(),
    textDeltas: deltas,
  }));
  assert.equal(rendered.markdown, 'Plain **bold**[doc-2](LinkedPage:doc-2)');
  assert.equal(rendered.lossy, false);
  assert.equal(rendered.stats.unsupportedInlineAttributeCount, 0);
  assert.deepEqual(rendered.warnings, []);
}

function testLinkedPageReferenceBoundaryExport() {
  const attributes = { reference: { type: 'LinkedPage', pageId: 'doc-2' } };
  const link = '[doc-2](LinkedPage:doc-2)';
  const render = deltas => renderSingleBlock(markdownBlock({
    text: deltas.map(delta => delta.insert).join(''),
    textDeltas: deltas,
  })).markdown;

  assert.equal(render([
    { insert: ' ', attributes },
    { insert: 'after' },
  ]), `${link}after`);
  assert.equal(render([
    { insert: 'before ' },
    { insert: ' ', attributes },
  ]), `before ${link}`);
  assert.equal(render([{ insert: ' ', attributes }]), link);

  const coalesced = render([{ insert: '  ', attributes }]);
  assert.equal(coalesced, `${link}${link}`);
  assert.equal(render([{ insert: '\u200B\u200B', attributes }]), `${link}${link}`);
  assert.equal(render([{ insert: ' \u200B', attributes }]), `${link}${link}`);
  assert.equal(render([{ insert: 'Component register', attributes }]), link);
  const reparsed = parseMarkdownToOperations(coalesced).operations[0];
  assert.equal(
    (reparsed.deltas ?? []).filter(delta => delta.attributes?.reference?.type === 'LinkedPage').length,
    2,
    'coalesced native sentinels should export and re-import as one link per marker',
  );
}

function testFileNamesAndBareDomainsStayPlainText() {
  for (const text of ['README.md', 'Edit setup.py, then run build.sh.', '//main.rs', 'example.com/a']) {
    const { operations } = parseMarkdownToOperations(text);
    assert.deepEqual(operations, [{ type: 'paragraph', text, deltas: [{ insert: text }] }], text);

    const rendered = renderSingleBlock(markdownBlock({ text, textDeltas: operations[0].deltas }));
    assert.equal(rendered.markdown, text);
  }

  const { operations } = parseMarkdownToOperations([
    '# README.md', '- main.rs', '> **setup.py**', '| build.sh |\n| --- |\n| lib.rs |',
  ].join('\n\n'));
  assert.deepEqual(operations.map(operation => operation.type), ['heading', 'list', 'quote', 'table']);
  assert.ok(!JSON.stringify(operations).includes('"link"'));
}

function testExplicitUrlsAndEmailsStayLinked() {
  for (const [source, link] of [
    ['https://example.com/a_b_(c)', 'https://example.com/a_b_(c)'],
    ['www.example.com/a_b_(c)', 'http://www.example.com/a_b_(c)'],
    ['WWW.example.com', 'http://www.example.com'],
    ['me@example.com', 'mailto:me@example.com'],
    ['john.md@example.com', 'mailto:john.md@example.com'],
  ]) {
    const inline = parseMarkdownToOperations(`See README.md, ${source}, and setup.py`).operations[0];
    assert.deepEqual(inline.deltas.map(delta => [delta.insert, delta.attributes?.link?.toLowerCase()]), [
      ['See README.md, ', undefined],
      [source, link],
      [', and setup.py', undefined],
    ]);

    const [standalone] = parseMarkdownToOperations(source).operations;
    assert.equal(standalone.type, 'bookmark', source);
    assert.equal(standalone.url.toLowerCase(), link);
  }

  assert.deepEqual(parseMarkdownToOperations('See [README.md](README.md)').operations[0].deltas, [
    { insert: 'See ' },
    { insert: 'README.md', attributes: { link: 'README.md' } },
  ]);
}

function testStandaloneRelativeLinksAndImages() {
  const parsed = parseMarkdownToOperations([
    '[README](./README.md)', '[Runbook](#runbook)', '![Architecture](./images/architecture.png)',
  ].join('\n\n'));
  assert.deepEqual(parsed.operations[0].deltas, [{ insert: 'README', attributes: { link: './README.md' } }]);
  assert.deepEqual(parsed.operations[1].deltas, [{ insert: 'Runbook', attributes: { link: '#runbook' } }]);
  assert.equal(parsed.operations[2].text, '![Architecture](./images/architecture.png)');
  assert.equal(parsed.stats.unsupportedCount, 1);
  assert.match(parsed.warnings[0], /relative.*plain text/);

  const external = parseMarkdownToOperations('![Architecture](https://example.com/image.png)');
  assert.deepEqual(external.operations, [
    { type: 'bookmark', url: 'https://example.com/image.png', caption: 'Architecture' },
  ]);
  assert.match(external.warnings[0], /external image blobs are not auto-uploaded/);
}

testRenderCalloutAsAdmonition();
testParseAdmonitionAsCallout();
testOnlyUnformattedAdmonitionMarkersCreateCallouts();
testParserRetainsInlineDeltas();
testNestedListParserPreservesHierarchyAndRichText();
testMixedNestedListParserPreservesOrderAndTaskStates();
testUnsupportedListContentRetainsTruthfulWarnings();
testListItemQuotesBecomeNativeChildren();
testFlattenedStructureIsNativeOrReportedLossy();
testEveryShapeIsKeptOrReportedLossy();
testBlockHtmlIsParagraphText();
testMarkdownNestingLimitReportsPossibleLoss();
testPlainTextExportCompatibility();
testSupportedRichTextExport();
testAllSupportedAttributeCombinationsRoundTrip();
testInlineCodeBoundaryCharactersRoundTrip();
testLargeInlineCodeWithManyBacktickRuns();
testFormattedWhitespaceAndEquivalentRunCoalescing();
testUnsupportedInlineAttributeFidelity();
testRichTextAcrossBlockTypes();
testTableCellRichTextRoundTrip();
testYTextDeltaCollection();
testLinkedPageReferenceBoundaryExport();
testFileNamesAndBareDomainsStayPlainText();
testExplicitUrlsAndEmailsStayLinked();
testStandaloneRelativeLinksAndImages();
// A wide chunk must not be spread into a single function call.
const ids = Array.from({ length: 70_000 }, (_, i) => String(i));
const wide = new Map(ids.map(id => [id, { id, flavour: 'affine:paragraph', text: id }]));
wide.set('wide', markdownBlock({ id: 'wide', flavour: 'affine:note', childIds: ids }));
assert.equal(renderBlocksToMarkdown({ rootBlockIds: ['wide'], blocksById: wide }).markdown, ids.join('\n\n'));
const padded = [...Array.from({ length: 5000 }, () => ({ insert: ' ' })),
  { insert: ' padded ', attributes: { bold: true } }, { insert: '\n' }];
assert.equal(renderSingleBlock(markdownBlock({ textDeltas: padded })).markdown, '**padded**');
assert.equal(padded.at(-2).insert, ' padded ');

// A cycle or shared child should never duplicate content. Keep quote prefixes
// on blank separators and preserve list markers across container boundaries.
const mixed = [
  markdownBlock({ id: 'root', flavour: 'affine:note', childIds: ['a', 'shared'] }),
  markdownBlock({ id: 'a', flavour: 'affine:callout', childIds: ['list', 'inner'] }),
  markdownBlock({ id: 'list', flavour: 'affine:list', type: 'numbered', text: 'first', childIds: ['a'] }),
  markdownBlock({ id: 'inner', flavour: 'affine:callout', childIds: ['shared', 'last'] }),
  markdownBlock({ id: 'shared', text: 'second' }),
  markdownBlock({ id: 'last', text: 'third' }),
];
const nested = renderBlocksToMarkdown({ rootBlockIds: ['root'], blocksById: new Map(mixed.map(b => [b.id, b])) });
assert.equal(nested.markdown, '> [!NOTE]\n> 1. first\n>\n> > [!NOTE]\n> > second\n> >\n> > third');
assert.equal(nested.stats.blockCount, mixed.length);
console.log('Markdown round-trip tests passed');
