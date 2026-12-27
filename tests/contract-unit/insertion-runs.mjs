// Insertions alone keep an annotated duplicate's place when its section's old blocks fit the new ones one way
// only. Appending text after it proceeds and the background stays in its section; appending another copy of its
// text leaves two places, so the write refuses or reports instead of guessing.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { editContent, replaceMarkdown, replaceWithBlocks } from "../../dist/contract/reconcile.js";
import { docId, page, session } from "./fixture.mjs";

const source = ["A", "B"].map((name) => `## Task ${name}\n\nContext\n\nRepeated text`).join("\n\n");
const write = {
  legacy: (p, target) => {
    const q = page(target);
    try {
      return replaceWithBlocks(session, docId, p.doc, q.doc);
    } finally {
      q.doc.destroy();
    }
  },
  replace: (p, target) => replaceMarkdown(session, docId, p.doc, target),
  edit: (p, target) => editContent(session, docId, p.doc, [{ old_str: source, new_str: target }]),
};
const highlighted = (p) => {
  let owner;
  const out = [];
  for (const id of children(p.note)) {
    const b = p.blocks.get(id);
    if (/^Task [AB]$/.test(b.get("prop:text")?.toString())) owner = b.get("prop:text").toString();
    if (b.get("prop:background")) out.push(owner);
  }
  return out;
};
for (const [mode, run] of Object.entries(write)) {
  const p = page(source);
  const copies = children(p.note).filter((id) => p.blocks.get(id).get("prop:text")?.toString() === "Repeated text");
  p.blocks.get(copies[1]).set("prop:background", "red");
  const target = source + "\n\nA newly migrated item.";
  assert.deepEqual(run(p, target), [], `${mode}: an append after an annotated duplicate warned`);
  assert.equal(markdownOf(session, p.doc, docId).markdown, target);
  assert.deepEqual(highlighted(p), ["Task B"], `${mode}: the background left its section`);
  assert.ok(p.blocks.has(copies[1]), `${mode}: the annotated block lost its ID`);
  p.doc.destroy();
}
for (const [mode, run] of Object.entries(write)) {
  const p = page(source);
  const copies = children(p.note).filter((id) => p.blocks.get(id).get("prop:text")?.toString() === "Repeated text");
  p.blocks.get(copies[1]).set("prop:background", "red");
  let warnings = [];
  try {
    warnings = run(p, source + "\n\nRepeated text");
  } catch {
    // A refusal leaves the page unchanged, so the highlight stays in Task B.
  }
  const reported = warnings.some((w) => w.code === "native_state_dropped");
  const shown = children(p.note).filter((id) => p.blocks.get(id).get("prop:background")).length;
  assert.ok(reported || (highlighted(p).join() === "Task B" && shown === 1 && p.blocks.has(copies[1])), `${mode}: the highlight moved to a guessed copy`);
  p.doc.destroy();
}
console.log("PASS insertion-runs: insertions keep an annotated duplicate's place only where it is the one fit");
