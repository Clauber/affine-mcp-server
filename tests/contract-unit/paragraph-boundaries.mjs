// Two callouts or toggles with the same text, one in one paragraph and one in two. An identical legacy replace of the
// page's own export keeps both blocks, their IDs and their paragraph boundaries, in either order and strict setting.
import assert from "node:assert/strict";
import { loopback, stored, tree } from "./legacy-loopback.mjs";

const { call, saved, markdown, close } = await loopback();
const wrap = {
  callout: (body) => `<callout icon="💡" color="grey">${body}</callout>`,
  toggle: (body) => `<details><summary>Title</summary>${body}</details>`,
};
let cases = 0;
for (const [kind, w] of Object.entries(wrap))
  for (const join of [" ", "\n"])
    for (const singleFirst of [true, false])
      for (const strict of [true, false]) {
        const single = w(`\n\nFirst${join}Second\n\n`),
          multi = w("\n\nFirst\n\nSecond\n\n");
        const { docId, doc, source } = saved((singleFirst ? [single, multi] : [multi, single]).join("\n\n"));
        const before = stored(doc),
          shape = JSON.stringify(tree(doc));
        const out = await call("replace_doc_with_markdown", { docId, markdown: source }, strict);
        const label = `${kind}, join ${JSON.stringify(join)}, ${singleFirst ? "single" : "multi"} first, strict ${strict}`;
        assert.ok(!out.refused, `${label}: refused: ${out.payload.message}`);
        assert.deepEqual([out.payload.lossy, out.payload.warnings], [false, []], label);
        assert.equal(JSON.stringify(tree(doc)), shape, `${label}: a block was recreated or its paragraphs merged`);
        assert.equal(stored(doc), before, `${label}: native state changed`);
        assert.equal(markdown(doc, docId), source, `${label}: paragraph boundaries changed`);
        cases++;
      }
close();
console.log(`PASS ${cases} identical legacy replaces keep each callout and toggle with its own paragraph boundaries and IDs`);
