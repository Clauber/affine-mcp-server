// append_markdown and create_doc_from_markdown write new blocks, so no page block can keep a contract construct. Each
// block of the inventory the legacy importer can only write as text warns unsupported_markdown, the receipt is lossy,
// and strict refuses before writing anything. Legacy Markdown, escaped tags and raw HTML import as before, with no warning.
import assert from "node:assert/strict";
import { inventory, legacySyntax, loopback, stored } from "./legacy-loopback.mjs";

const { call, saved, root, close } = await loopback();
const pageCount = () => root.getMap("meta").get("pages").length;
const tools = ["append_markdown", "create_doc_from_markdown"];
const write = (tool, target, markdown, strict) =>
  call(tool, tool === "append_markdown" ? { docId: target.docId, markdown } : { title: "Imported", markdown }, strict);

let constructs = 0;
for (const [syntax, md, , extra] of inventory) {
  // A page's own contract export, written onto another page and into a new one.
  const { source } = saved(md, extra);
  const target = saved("");
  const before = stored(target.doc),
    count = pageCount();
  for (const tool of tools) {
    const out = await write(tool, target, source, true);
    if (legacySyntax.has(syntax)) {
      assert.ok(!out.refused, `${syntax}: strict ${tool} refused legacy Markdown: ${out.payload.message}`);
      assert.equal(out.payload.lossy, false, `${syntax}: ${tool} of legacy Markdown is lossy: ${JSON.stringify(out.payload.warnings)}`);
      assert.deepEqual(out.payload.warnings, [], `${syntax}: ${tool} of legacy Markdown warned`);
      continue;
    }
    assert.ok(out.refused, `${syntax}: strict ${tool} wrote a construct as text: ${JSON.stringify(out.payload)}`);
    assert.match(out.payload.message, /unsupported_markdown: /, `${syntax}: the ${tool} refusal names no construct: ${out.payload.message}`);
  }
  if (legacySyntax.has(syntax)) continue;
  constructs++;
  assert.equal(stored(target.doc), before, `${syntax}: the refused append changed the page`);
  assert.equal(pageCount(), count, `${syntax}: the refused create made a page`);
  // Without strict, the legacy result stands, text showing the construct, and the receipt says why it is lossy.
  for (const tool of tools) {
    const out = await write(tool, target, source, false);
    assert.ok(!out.refused && out.payload.lossy === true, `${syntax}: ${tool} without strict: ${JSON.stringify(out.payload)}`);
    assert.ok(out.payload.warnings.some((w) => w.startsWith("unsupported_markdown: ")), `${syntax}: ${tool} names no construct: ${JSON.stringify(out.payload.warnings)}`);
  }
}

// Escaped text that only looks like a tag, and raw HTML, stay text with no warning.
for (const markdown of ['\\<callout icon="💡" color="grey"\\>Literal\\</callout\\>', "<div>Raw block</div>", "Raw <b>inline</b> HTML"]) {
  const target = saved("");
  for (const tool of tools) {
    const out = await write(tool, target, markdown, true);
    assert.ok(!out.refused && out.payload.lossy === false && !out.payload.warnings.length, `${markdown}: ${tool}: ${JSON.stringify(out.payload)}`);
  }
}
close();
console.log(`PASS strict append_markdown and create_doc_from_markdown refuse all ${constructs} contract constructs the legacy importer writes as text, and import ${legacySyntax.size} legacy syntaxes, escaped tags and raw HTML with no warning`);
