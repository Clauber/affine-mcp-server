// A column group stores only its columns. Text placed inside <columns> but outside every <column> is refused by
// every writer, under either strict setting, and leaves the page as it was.
import assert from "node:assert/strict";
import { parseContractMarkdown } from "../../dist/contract/markdown.js";
import { replaceMarkdown } from "../../dist/contract/reconcile.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { loopback } from "./legacy-loopback.mjs";
import { docId, page, session } from "./fixture.mjs";

const column = (text) => `<column>\n\n${text}\n\n</column>`;
const cases = {
  before: `<columns>\n\nStray text.\n\n${column("A")}${column("B")}\n\n</columns>`,
  between: `<columns>${column("A")}\n\nStray text.\n\n${column("B")}</columns>`,
  after: `<columns>${column("A")}${column("B")}\n\nStray text.\n\n</columns>`,
};
assert.equal(parseContractMarkdown(`<columns>${column("A")}${column("B")}</columns>`, session)[0].type, "columns");

const { call, saved, close } = await loopback();
let calls = 0;
for (const [where, markdown] of Object.entries(cases)) {
  assert.throws(() => parseContractMarkdown(markdown, session), /must sit inside a <column>/, `${where}: the reader accepted stray text`);
  const p = page("Initial text.");
  const before = markdownOf(session, p.doc, docId).markdown;
  assert.throws(() => replaceMarkdown(session, docId, p.doc, markdown), /must sit inside a <column>/, `${where}: replace_content`);
  assert.equal(markdownOf(session, p.doc, docId).markdown, before, `${where}: replace_content changed the page`);
  p.doc.destroy();
  for (const strict of [true, false])
    for (const tool of ["replace_doc_with_markdown", "append_markdown", "create_doc_from_markdown"]) {
      const target = saved("Initial text.");
      const args = tool === "create_doc_from_markdown" ? { title: "Columns", markdown } : { docId: target.docId, markdown };
      const out = await call(tool, args, strict);
      assert.ok(out.refused, `${where}: ${tool} strict ${strict} wrote text it then dropped`);
      calls++;
    }
}
close();
console.log(`PASS text beside the columns of a column group is refused by replace_content and in ${calls} legacy writes`);
