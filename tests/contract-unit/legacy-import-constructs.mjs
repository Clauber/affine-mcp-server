// append_markdown and create_doc_from_markdown hand Markdown with contract syntax to the contract writers, as
// affine_create_pages builds it. A construct they can build anew, such as a callout, a toggle, a file or a mention, is
// written natively with no warning. One that only a page block can stand for, an inline database, a card or an unknown
// block's token, refuses under either strict setting and writes nothing. Legacy Markdown, escaped tags and raw HTML
// import as before, with no warning.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { attach, newBlock } from "../../dist/affine/contractSession.js";
import { layoutColumns } from "../../dist/contract/columns.js";
import { insertContractBlocks, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { inventory, legacySyntax, loopback, stored } from "./legacy-loopback.mjs";

const { call, saved, root, doc, markdown, reading, close } = await loopback();
const pageCount = () => root.getMap("meta").get("pages").length;
const tools = ["append_markdown", "create_doc_from_markdown"];
const write = (tool, target, markdown, strict) =>
  call(tool, tool === "append_markdown" ? { docId: target.docId, markdown } : { title: "Imported", markdown }, strict);
// What affine_create_pages does with the Markdown: its layout notes, or its refusal.
const contractBuild = (markdown) => {
  const scratch = new Y.Doc(),
    blocks = scratch.getMap("blocks");
  blocks.set("root", newBlock("affine:page", {}, "root"));
  try {
    insertContractBlocks(reading, blocks, blocks.get(attach(blocks, blocks.get("root"), newBlock("affine:note"))), parseContractMarkdown(markdown, reading));
    return { warnings: layoutColumns(blocks).map((w) => w.message) };
  } catch (error) {
    return { refusal: error.message };
  } finally {
    scratch.destroy();
  }
};

let written = 0,
  refused = 0;
for (const [syntax, md, , extra] of inventory) {
  // A page's own contract export, written onto another page and into a new one.
  const { source } = saved(md, extra);
  const { refusal, warnings } = contractBuild(source);
  for (const strict of [true, false])
    for (const tool of tools) {
      const target = saved("");
      const before = stored(target.doc),
        shown = markdown(target.doc, target.docId),
        count = pageCount();
      const out = await write(tool, target, source, strict);
      const label = `${syntax}: ${tool} strict ${strict}`;
      if (refusal) {
        assert.ok(!legacySyntax.has(syntax), `${label}: the contract writers refuse legacy Markdown: ${refusal}`);
        assert.ok(out.refused, `${label}: wrote what affine_create_pages refuses: ${JSON.stringify(out.payload)}`);
        assert.ok(out.payload.message.includes(refusal), `${label}: ${out.payload.message}`);
        assert.equal(stored(target.doc), before, `${label}: the refused append changed the page`);
        assert.equal(pageCount(), count, `${label}: the refused create made a page`);
        refused++;
        continue;
      }
      assert.ok(!out.refused, `${label}: refused: ${out.payload.message}`);
      assert.equal(out.payload.lossy, false, `${label}: lossy: ${JSON.stringify(out.payload.warnings)}`);
      assert.deepEqual(out.payload.warnings, warnings, `${label}: warned other than affine_create_pages`);
      const page = tool === "append_markdown" ? target : { docId: out.payload.docId, doc: doc(out.payload.docId) };
      assert.equal(markdown(page.doc, page.docId), tool === "append_markdown" ? `${shown}\n\n${source}` : source, `${label}: the page does not show the Markdown written`);
      written++;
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
console.log(`PASS append_markdown and create_doc_from_markdown write ${written} page exports natively and refuse ${refused} that only a page block can stand for, as affine_create_pages does, and import ${legacySyntax.size} legacy syntaxes, escaped tags and raw HTML with no warning`);
