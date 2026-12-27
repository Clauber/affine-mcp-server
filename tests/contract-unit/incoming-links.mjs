// A block another page links to keeps its identity like a block this page links to: reordering duplicate
// sections never moves a linked ID under the other section silently. The lookup runs only once a plan
// placed a block by guess, and when it cannot read the other pages every guessed block counts as linked.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { editContent, replaceMarkdown, replaceWithBlocks } from "../../dist/contract/reconcile.js";
import { docId, page, session } from "./fixture.mjs";

const section = (name) => `## Task ${name}\n\nContext\n\nRepeated text`;
const source = ["A", "B"].map(section).join("\n\n"),
  target = ["B", "A"].map(section).join("\n\n");
const write = {
  legacy: (s, p) => {
    const q = page(target);
    try {
      return replaceWithBlocks(s, docId, p.doc, q.doc);
    } finally {
      q.doc.destroy();
    }
  },
  replace: (s, p) => replaceMarkdown(s, docId, p.doc, target),
  edit: (s, p) => editContent(s, docId, p.doc, [{ old_str: source, new_str: target }]),
};
const fixture = (background) => {
  const p = page(source);
  const copies = children(p.note).filter((id) => p.blocks.get(id).get("prop:text")?.toString() === "Repeated text");
  if (background) for (const id of copies) p.blocks.get(id).set("prop:background", "red");
  return { p, copies };
};
// Every linked ID still under the section it was in, or the write refused or reported it.
const check = (label, p, copies, outcome) => {
  let owner;
  const placed = {};
  for (const id of children(p.note)) {
    const text = p.blocks.get(id).get("prop:text")?.toString();
    if (/^Task [AB]$/.test(text)) owner = text;
    if (copies.includes(id)) placed[id] = owner;
  }
  const kept = placed[copies[0]] === "Task A" && placed[copies[1]] === "Task B";
  const reported = outcome.warnings?.some((w) => w.code === "native_state_dropped");
  assert.ok(kept || reported, `${label}: a linked block moved sections silently: ${JSON.stringify(placed)}`);
  if (outcome.error) assert.equal(markdownOf(session, p.doc, docId).markdown, source, `${label}: a refusal changed the page`);
};
const attempt = async (run) => {
  try {
    return { warnings: await run() };
  } catch (error) {
    return { error };
  }
};

for (const background of [true, false])
  for (const [mode, run] of Object.entries(write)) {
    const { p, copies } = fixture(background);
    const known = { ...session, linkedFrom: new Map([[docId, { ids: new Set(copies), complete: true }]]) };
    check(`${mode}${background ? " with equal backgrounds" : ""}`, p, copies, await attempt(() => run(known, p)));
    p.doc.destroy();
  }
console.log("PASS incoming-links: blocks other pages link to never swap sections silently");

const { IncomingLinksNeeded, withIncomingLinks } = await import("../../dist/contract/backlinks.js");
for (const [mode, run] of Object.entries(write)) {
  const { p, copies } = fixture(true);
  const unread = { ...session, linkedFrom: new Map() };
  assert.throws(() => run(unread, p), IncomingLinksNeeded, `${mode}: a guessed placement went ahead without the links`);
  assert.equal(markdownOf(session, p.doc, docId).markdown, source, `${mode}: the first plan changed the page`);
  let reads = 0;
  const looked = { ...session };
  const outcome = await attempt(() => withIncomingLinks(looked, docId, async () => (reads++, new Set(copies)), () => run(looked, p)));
  assert.equal(reads, 1);
  check(`${mode} after the lookup`, p, copies, outcome);
  p.doc.destroy();
}
for (const [mode, run] of Object.entries(write)) {
  const { p, copies } = fixture(true);
  const failed = { ...session };
  const outcome = await attempt(() => withIncomingLinks(failed, docId, async () => null, () => run(failed, p)));
  check(`${mode} with unreadable links`, p, copies, outcome);
  assert.ok(failed.linkedFrom.get(docId).complete === false);
  const message = outcome.error?.message ?? JSON.stringify(outcome.warnings);
  assert.match(message, /could not be read/, `${mode}: the unread links were not named`);
  p.doc.destroy();
}
// Ordinary edits, and appends after duplicate sections, place nothing by guess, so they never read other pages.
for (const [markdown, old_str] of [["Alpha\n\nBeta", "Beta"], [source, "Repeated text\n\n## Task B\n\nContext\n\nRepeated text"]]) {
  const p = page(markdown);
  const probe = { ...session };
  const warnings = await withIncomingLinks(probe, docId, async () => assert.fail("read the other pages"), () =>
    editContent(probe, docId, p.doc, [{ old_str, new_str: old_str + "\n\nGamma" }]),
  );
  assert.deepEqual(warnings, []);
  assert.equal(markdownOf(session, p.doc, docId).markdown, markdown + "\n\nGamma");
  assert.equal(probe.linkedFrom.has(docId), false);
  p.doc.destroy();
}
console.log("PASS incoming-links: the lookup runs only for guessed placements, once, and fails safe");
