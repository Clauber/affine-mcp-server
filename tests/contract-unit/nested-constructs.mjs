// A toggle, callout, file or image inside a list item is part of that item. Its export says so, and every writer that
// takes the page's own export, unchanged or with an edit elsewhere, keeps the block in the item with its ID.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { insertContractBlocks, markdownOf, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { editContent, replaceMarkdown } from "../../dist/contract/reconcile.js";
import { loopback, tree } from "./legacy-loopback.mjs";
import { session } from "./fixture.mjs";

const { call, saved, markdown, close } = await loopback();
const kinds = {
  toggle: "<details><summary>Toggle title</summary>\n\nToggle body.\n\n</details>",
  "toggle with callout": '<details><summary>Outer</summary>\n\n<callout icon="💡" color="grey">Inner</callout>\n\n</details>',
  callout: '<callout icon="💡" color="blue">\n\nCallout body.\n\n</callout>',
  file: '<file src="file://blob-1">a.pdf</file>',
  image: "![Pic](file://blob-2)",
};
// Before, then "- Parent" holding the construct, then a sibling item, then After. `depth` nests the item that deep.
const nested = (construct, depth) => {
  const list = Array.from({ length: depth }, (_, i) => `${"  ".repeat(i)}- Level ${i}`).join("\n");
  return saved(list || "- Parent", (p) => {
    let item = p.blocks.get(children(p.note)[1]);
    while (children(item).length) item = p.blocks.get(children(item)[0]);
    insertContractBlocks(session, p.blocks, item, parseContractMarkdown(construct, session));
  });
};
const writers = {
  "replace_doc_with_markdown strict": async (page, md) => call("replace_doc_with_markdown", { docId: page.docId, markdown: md }, true),
  "replace_doc_with_markdown": async (page, md) => call("replace_doc_with_markdown", { docId: page.docId, markdown: md }, false),
  "affine_update_page replace_content": async (page, md) => ({ payload: { warnings: replaceMarkdown(session, page.docId, page.doc, md) } }),
  "affine_update_page update_content": async (page, md) => ({
    payload: { warnings: editContent(session, page.docId, page.doc, [{ old_str: page.source, new_str: md }]) },
  }),
};

let cases = 0;
for (const [kind, construct] of Object.entries(kinds))
  for (const depth of [0, 2]) {
    // The same construct after the list, not in it, must export differently.
    const after = saved(`${depth ? "- Level 0\n  - Level 1" : "- Parent"}\n\n${construct}`);
    for (const [writer, write] of Object.entries(writers))
      for (const edit of [false, true]) {
        const page = nested(construct, depth);
        assert.notEqual(page.source, after.source, `${kind}: the export of a construct inside a list item equals one after the list`);
        const shape = JSON.stringify(tree(page.doc));
        const target = edit ? page.source.replace("Before", "Before edited") : page.source;
        const out = await write(page, target);
        const label = `${kind}, depth ${depth}, ${writer}${edit ? ", nearby edit" : ""}`;
        assert.ok(!out.refused, `${label}: refused: ${out.payload.message}`);
        assert.deepEqual(out.payload.warnings, [], `${label}: warned`);
        if (out.payload.lossy !== undefined) assert.equal(out.payload.lossy, false, `${label}: lossy`);
        // Only the edited paragraph's text may change; every block keeps its ID, flavour and parent.
        assert.equal(JSON.stringify(tree(page.doc)), shape, `${label}: a block moved or was recreated`);
        assert.equal(markdown(page.doc, page.docId), target, `${label}: the page does not show the Markdown written`);
        cases++;
      }
  }

// An image inside a list item's text, an indented paragraph or a table row has no native form there. The reader never
// lifts it out of that block: a web image refuses as lossy, and a file:// one, which is no Markdown link, stays text.
// Inside top-level text it becomes a block of its own after that text, as an insert right after a heading writes it.
for (const text of ["- Item ![Pic](%s)", "- Parent\n\n  See ![Pic](%s) here", "| a |\n| --- |\n| ![Pic](%s) |"]) {
  assert.throws(() => parseContractMarkdown(text.replace("%s", "https://example.com/a.png"), session), /images inside text/, text);
  const kept = JSON.stringify(parseContractMarkdown(text.replace("%s", "file://blob-2"), session));
  assert.ok(!kept.includes('"type":"image"') && kept.includes("![Pic](file://blob-2)"), `${text}: ${kept}`);
}
assert.deepEqual(parseContractMarkdown("## Context![Pic](file://blob-2)", session).map((b) => b.type), ["heading", "image"]);
// A column group has no form inside a list item, so a write that would put one there refuses.
assert.throws(
  () => parseContractMarkdown("- Parent\n\n  <columns><column>\n\n  Left\n\n  </column></columns>", session),
  /list item/,
);
close();
console.log(`PASS ${cases} writes keep a toggle, callout, file or image inside its list item with its ID, its export differs from one after the list, and an image inside a list item's text stays in it`);
