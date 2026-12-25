// Prose that starts with a tag-like word, such as "<file> is the placeholder", is text, not an unclosed block tag.
// The three legacy Markdown tools write it as a paragraph with no warning under either strict setting, and
// affine_update_page replace_content writes the same paragraph.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { parseContractMarkdown } from "../../dist/contract/markdown.js";
import { replaceMarkdown } from "../../dist/contract/reconcile.js";
import { loopback } from "./legacy-loopback.mjs";
import { session } from "./fixture.mjs";

const { call, saved, root, close } = await loopback();
const prose = [
  "<file> is the placeholder for a filename.",
  "<details> describes the response field in our API.",
  "<columns> is the placeholder for the CSV headings.",
  "<database> is the placeholder for the database name.",
  "<callout> is an example token in this document.",
];
const texts = (doc) =>
  children(doc.getMap("blocks").get("note")).map((id) => {
    const block = doc.getMap("blocks").get(id);
    return [block.get("sys:flavour"), block.get("prop:type"), block.get("prop:text")?.toString()];
  });
const newDoc = (id) => {
  const meta = root.getMap("meta").get("pages").toArray().find((page) => page.get("id") === id);
  assert.ok(meta, `no page ${id}`);
};
let calls = 0;
for (const line of prose) {
  const markdown = `Before\n\n${line}\n\nAfter`;
  const expected = [["affine:paragraph", "text", "Before"], ["affine:paragraph", "text", line], ["affine:paragraph", "text", "After"]];
  assert.deepEqual(parseContractMarkdown(markdown, session).map((b) => [b.type, b.text]), expected.map(([, , t]) => ["paragraph", t]));
  // The contract writer, on a page that holds other text.
  const contract = saved("Initial text.");
  assert.deepEqual(replaceMarkdown(session, contract.docId, contract.doc, markdown), []);
  assert.deepEqual(texts(contract.doc), expected, `${line}: replace_content`);
  for (const strict of [true, false]) {
    for (const tool of ["replace_doc_with_markdown", "append_markdown", "create_doc_from_markdown"]) {
      const target = saved("Initial text.");
      const args = tool === "create_doc_from_markdown" ? { title: "Prose", markdown } : { docId: target.docId, markdown };
      const out = await call(tool, args, strict);
      const label = `${line}: ${tool} strict ${strict}`;
      assert.ok(!out.refused, `${label}: refused: ${out.payload.message}`);
      assert.deepEqual([out.payload.lossy, out.payload.warnings], [false, []], label);
      if (tool === "replace_doc_with_markdown") assert.deepEqual(texts(target.doc), texts(contract.doc), `${label}: differs from replace_content`);
      if (tool === "append_markdown") assert.deepEqual(texts(target.doc).slice(-3), expected, label);
      if (tool === "create_doc_from_markdown") newDoc(out.payload.docId);
      calls++;
    }
  }
}
close();
console.log(`PASS ${prose.length} tag-like prose lines stay paragraphs in ${calls} legacy writes with no refusal or warning, as replace_content writes them`);
