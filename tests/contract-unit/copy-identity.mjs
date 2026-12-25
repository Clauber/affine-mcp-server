// Duplicate blocks are interchangeable only when nothing but their IDs tells them apart. Copies that differ in
// media state never swap sections silently, and copies whose equal inline state was stored in a different
// attribute order still count as identical, so harmless edits around them proceed.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { children } from "../../dist/affine/contractSession.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { editContent, replaceMarkdown, replaceWithBlocks } from "../../dist/contract/reconcile.js";
import { docId, page, session } from "./fixture.mjs";

const write = {
  legacy: (p, source, target) => {
    const q = page(target);
    try {
      return replaceWithBlocks(session, docId, p.doc, q.doc);
    } finally {
      q.doc.destroy();
    }
  },
  replace: (p, source, target) => replaceMarkdown(session, docId, p.doc, target),
  edit: (p, source, target) => editContent(session, docId, p.doc, [{ old_str: source, new_str: target }]),
};
// Each listed block's section heading, keyed by block ID.
const owners = (p, ids) => {
  let owner;
  const out = {};
  for (const id of children(p.note)) {
    const text = p.blocks.get(id).get("prop:text")?.toString();
    if (/^Task [AB]$/.test(text)) owner = text;
    if (ids.includes(id)) out[id] = owner;
  }
  return out;
};

const file = '<file src="file://same-blob">clip.mp4</file>';
for (const background of [true, false])
  for (const [mode, run] of Object.entries(write)) {
    const section = (name) => `## Task ${name}\n\nContext\n\n${file}`;
    const p = page(["A", "B"].map(section).join("\n\n"));
    const source = markdownOf(session, p.doc, docId).markdown,
      target = ["B", "A"].map(section).join("\n\n");
    const files = children(p.note).filter((id) => p.blocks.get(id).get("sys:flavour") === "affine:attachment");
    files.forEach((id, i) => {
      const block = p.blocks.get(id);
      if (background) block.set("prop:background", "red");
      block.set("prop:type", "video/mp4");
      block.set("prop:size", 1565);
      block.set("prop:embed", i === 0);
    });
    let warnings = [];
    try {
      warnings = run(p, source, target);
    } catch {
      // A refusal leaves the page unchanged, which the assertions below accept.
    }
    const embedIn = (task) =>
      children(p.note)
        .filter((id) => owners(p, [id])[id] === task && p.blocks.get(id).get("sys:flavour") === "affine:attachment")
        .map((id) => p.blocks.get(id).get("prop:embed"));
    const label = `${mode}${background ? " with equal backgrounds" : ""}`;
    assert.ok(
      !(embedIn("Task A").join() === "false" && embedIn("Task B").join() === "true"),
      `${label}: the inline player moved from Task A to Task B`,
    );
    const kept = embedIn("Task A").join() === "true" && embedIn("Task B").join() === "false";
    assert.ok(kept || warnings.some((w) => w.code === "native_state_dropped"), `${label}: playback state was lost without a warning`);
    p.doc.destroy();
  }
console.log("PASS copy-identity: duplicate attachments with different playback never swap sections silently");

for (const [mode, run] of Object.entries(write)) {
  const section = (name) => `## Task ${name}\n\nContext\n\nRepeated text`;
  const p = page(["A", "B"].map(section).join("\n\n"));
  const copies = children(p.note).filter((id) => p.blocks.get(id).get("prop:text")?.toString() === "Repeated text");
  copies.forEach((id, i) => {
    const text = p.blocks.get(id).get("prop:text");
    for (const attributes of i ? [{ "comment-shared": true }, { bold: true }] : [{ bold: true }, { "comment-shared": true }])
      text.format(0, 8, attributes);
  });
  const deltas = () => copies.map((id) => p.blocks.get(id).get("prop:text").toDelta());
  const before = deltas();
  assert.deepEqual(before[0], before[1]);
  assert.notEqual(JSON.stringify(before[0]), JSON.stringify(before[1]), "the fixture must store the keys in different orders");
  const source = markdownOf(session, p.doc, docId).markdown,
    target = source + "\n\nA newly migrated item.";
  const warnings = run(p, source, target);
  assert.deepEqual(warnings, [], `${mode}: an append beside equivalent copies warned`);
  assert.equal(markdownOf(session, p.doc, docId).markdown, target);
  assert.deepEqual(owners(p, copies), { [copies[0]]: "Task A", [copies[1]]: "Task B" });
  assert.deepEqual(deltas(), before, `${mode}: the copies' inline state changed`);
  p.doc.destroy();
}
console.log("PASS copy-identity: equal inline state stored in a different key order does not refuse an append");

// Formatting inside a nested property, such as rich text kept in a map, tells copies apart like top-level text does.
for (const [mode, run] of Object.entries(write)) {
  const section = (name) => `## Task ${name}\n\nContext\n\nRepeated text`;
  const p = page(["A", "B"].map(section).join("\n\n"));
  const source = markdownOf(session, p.doc, docId).markdown,
    target = ["B", "A"].map(section).join("\n\n");
  const copies = children(p.note).filter((id) => p.blocks.get(id).get("prop:text")?.toString() === "Repeated text");
  copies.forEach((id, i) => {
    const block = p.blocks.get(id),
      text = new Y.Text("Annotation");
    block.set("prop:background", "red");
    block.set("prop:extra", new Y.Map([["text", text]]));
    text.format(i ? 0 : 4, 3, { "comment-extra": true });
  });
  const rangeIn = (task) =>
    children(p.note)
      .filter((id) => owners(p, [id])[id] === task && p.blocks.get(id).get("prop:extra"))
      .map((id) => JSON.stringify(p.blocks.get(id).get("prop:extra").get("text").toDelta()))
      .join();
  const before = { a: rangeIn("Task A"), b: rangeIn("Task B") };
  let warnings = [];
  try {
    warnings = run(p, source, target);
  } catch {
    // A refusal leaves the page unchanged, which the assertions below accept.
  }
  assert.ok(!(rangeIn("Task A") === before.b && rangeIn("Task B") === before.a), `${mode}: the nested annotation swapped sections`);
  const kept = rangeIn("Task A") === before.a && rangeIn("Task B") === before.b;
  assert.ok(kept || warnings.some((w) => w.code === "native_state_dropped"), `${mode}: the nested annotation was lost without a warning`);
  p.doc.destroy();
}
console.log("PASS copy-identity: copies whose nested rich text differs never swap sections silently");
