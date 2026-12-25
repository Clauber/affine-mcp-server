// Two copies of one paragraph whose comments select different text are not interchangeable: reordering their
// sections must keep each selection under its own section, or refuse or report it, never swap it silently.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { editContent, replaceMarkdown, replaceWithBlocks } from "../../dist/contract/reconcile.js";
import { docId, page, session } from "./fixture.mjs";

const section = (name) => `## Task ${name}\n\nContext\n\nRepeated text`;
const source = ["A", "B"].map(section).join("\n\n"),
  target = ["B", "A"].map(section).join("\n\n");
const selections = (p) => {
  let owner;
  const out = {};
  for (const id of children(p.note)) {
    const text = p.blocks.get(id).get("prop:text");
    const plainText = text?.toString();
    if (/^Task [AB]$/.test(plainText)) owner = plainText;
    if (plainText === "Repeated text")
      out[owner] = text
        .toDelta()
        .filter((d) => d.attributes?.["comment-shared"])
        .map((d) => d.insert);
  }
  return out;
};
const engines = {
  legacy: (p) => {
    const q = page(target);
    try {
      return replaceWithBlocks(session, docId, p.doc, q.doc);
    } finally {
      q.doc.destroy();
    }
  },
  replace: (p) => replaceMarkdown(session, docId, p.doc, target),
  edit: (p) => editContent(session, docId, p.doc, [{ old_str: source, new_str: target }]),
};
for (const [name, run] of Object.entries(engines)) {
  const p = page(source);
  const copies = children(p.note).filter((id) => p.blocks.get(id).get("prop:text")?.toString() === "Repeated text");
  p.blocks.get(copies[0]).get("prop:text").format(9, 4, { "comment-shared": true });
  p.blocks.get(copies[1]).get("prop:text").format(0, 8, { "comment-shared": true });
  let warnings = [];
  try {
    warnings = run(p);
  } catch {
    // A refusal is a safe outcome; the page must then be unchanged, which the assertion below covers.
  }
  const after = selections(p);
  const swapped = after["Task A"]?.join() === "Repeated" || after["Task B"]?.join() === "text";
  assert.ok(!swapped, `${name}: the comment selections moved between sections: ${JSON.stringify(after)}`);
  const kept = after["Task A"]?.join() === "text" && after["Task B"]?.join() === "Repeated";
  assert.ok(kept || warnings.some((w) => w.code === "native_state_dropped"), `${name}: a selection was lost without a warning`);
  p.doc.destroy();
}
console.log("PASS selection-swap: comments selecting different text in duplicate paragraphs never swap sections");
