import assert from "node:assert/strict";
import { textOperations } from "../../dist/contract/textDiff.js";
import { editContent, insertAfterSelection, replaceMarkdown } from "../../dist/contract/reconcile.js";
import * as Y from "yjs";
import { attach, children, newBlock, ensureNote } from "../../dist/affine/contractSession.js";
import { insertContractBlocks, markdownOf, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { parseContractRef, formatContractRef } from "../../dist/contract/ids.js";
import { ws, docId, session, page } from "./fixture.mjs";

function reviewFiveRegressions() {
  const gap = page("Top\n\nAlpha\n\nBravo\n\nCharlie"),
    gapIds = children(gap.note);
  gap.blocks.get(gapIds[3]).set("prop:textAlign", "center");
  editContent(session, docId, gap.doc, [
    { old_str: "Top", new_str: "Top\n\nNew para" },
    { old_str: "Charlie", new_str: "Charlie edited" },
  ]);
  const after = children(gap.note);
  assert.deepEqual(
    after.filter((id) => gapIds.includes(id)),
    gapIds,
  );
  assert.equal(gap.blocks.get(after[1]).get("prop:text").toString(), "New para");
  assert.equal(gap.blocks.get(gapIds[3]).get("prop:text").toString(), "Charlie edited");
  assert.equal(gap.blocks.get(gapIds[3]).get("prop:textAlign"), "center");
  gap.doc.destroy();

  const single = page("Top\n\na\n\nb"),
    singleId = children(single.note)[2];
  editContent(session, docId, single.doc, [{ old_str: "a\n\nb", new_str: "a\n\nNew paragraph\n\nb edited" }]);
  assert.equal(single.blocks.get(singleId).get("prop:text").toString(), "b edited");
  single.doc.destroy();

  const sections = page("## Notes\n\na\n\n## Notes\n\nb\n\n## Notes\n\nc");
  const sectionIds = children(sections.note);
  editContent(session, docId, sections.doc, [{ old_str: "## Notes\n\na\n\n", new_str: "" }]);
  assert.deepEqual(children(sections.note), sectionIds.slice(2));
  sections.doc.destroy();

  const duplicates = page("Intro.\n\nSame line.\n\nMiddle.\n\nSame line.\n\nEnd.");
  const duplicateIds = children(duplicates.note);
  editContent(session, docId, duplicates.doc, [{ old_str: "Intro.\n\nSame line.", new_str: "Intro." }]);
  assert.deepEqual(children(duplicates.note), [duplicateIds[0], ...duplicateIds.slice(2)]);
  duplicates.doc.destroy();

  const unicode = page("Start 😀 tail"),
    unicodeText = unicode.blocks.get(children(unicode.note)[0]).get("prop:text");
  editContent(session, docId, unicode.doc, [{ old_str: "😀", new_str: "😃🚀" }]);
  assert.equal(unicodeText.toString(), "Start 😃🚀 tail");
  editContent(session, docId, unicode.doc, [{ old_str: "😃🚀", new_str: "**😃**" }]);
  assert.equal(markdownOf(session, unicode.doc, docId).markdown, "Start **😃** tail");
  unicode.doc.destroy();

  const concurrent = page("Alpha para"),
    text = concurrent.blocks.get(children(concurrent.note)[0]).get("prop:text");
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(concurrent.doc));
  replica.getMap("blocks").get(children(concurrent.note)[0]).get("prop:text").insert(5, " UI");
  editContent(session, docId, concurrent.doc, [{ old_str: "para", new_str: "edited" }]);
  assert.equal(concurrent.blocks.get(children(concurrent.note)[0]).get("prop:text"), text);
  const a = Y.encodeStateAsUpdate(concurrent.doc),
    b = Y.encodeStateAsUpdate(replica);
  Y.applyUpdate(concurrent.doc, b);
  Y.applyUpdate(replica, a);
  assert.equal(text.toString(), "Alpha UI edited");
  assert.equal(replica.getMap("blocks").get(children(concurrent.note)[0]).get("prop:text").toString(), text.toString());
  concurrent.doc.destroy();
  replica.destroy();

  for (const attributes of [
    { "comment-c1": true },
    { "comment-c2": false },
    { underline: true },
    { color: "var(--affine-text-highlight-foreground-red)" },
  ]) {
    const native = page("Alpha beta gamma"),
      id = children(native.note)[0];
    const value = native.blocks.get(id).get("prop:text");
    value.format(6, 4, attributes);
    editContent(session, docId, native.doc, [
      { old_str: "Alpha", new_str: "Alpha2" },
      { old_str: "gamma", new_str: "GAMMA" },
    ]);
    assert.equal(value.toString(), "Alpha2 beta GAMMA");
    assert.deepEqual(value.toDelta().find((delta) => delta.insert === "beta").attributes, attributes);
    editContent(session, docId, native.doc, [{ old_str: "beta", new_str: "**beta**" }]);
    assert.deepEqual(value.toDelta().find((delta) => delta.insert === "beta").attributes, {
      ...attributes,
      bold: true,
    });
    const warnings = editContent(session, docId, native.doc, [{ old_str: "**beta**", new_str: "BETA" }]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "native_state_dropped");
    assert.ok(warnings[0].message.includes(id));
    assert.equal(value.toString(), "Alpha2 BETA GAMMA");
    native.doc.destroy();
  }

  const spaces = page("Alpha"),
    spaced = spaces.blocks.get(children(spaces.note)[0]).get("prop:text");
  spaced.insert(0, "  ");
  spaced.insert(spaced.length, "  ");
  editContent(session, docId, spaces.doc, [{ old_str: "Alpha", new_str: "Alpha2" }]);
  assert.equal(spaced.toString(), "  Alpha2  ");
  spaces.doc.destroy();

  const callout = page('<callout icon="💡" color="grey">inside</callout>\n\nTail');
  const nativeCallout = [...callout.blocks.values()].find((block) => block.get("sys:flavour") === "affine:callout");
  const icon = { type: "affine-icon", name: "Star", color: "blue" };
  nativeCallout.set("prop:icon", icon);
  const calloutMarkdown = markdownOf(session, callout.doc, docId).markdown;
  assert.match(calloutMarkdown, /icon-json=/);
  const rebuiltCallout = page(calloutMarkdown);
  assert.deepEqual(
    [...rebuiltCallout.blocks.values()]
      .find((block) => block.get("sys:flavour") === "affine:callout")
      .get("prop:icon")
      .toJSON(),
    icon,
  );
  editContent(session, docId, callout.doc, [{ old_str: "inside", new_str: "inside 2" }]);
  assert.deepEqual(nativeCallout.get("prop:icon"), icon);
  callout.doc.destroy();
  rebuiltCallout.doc.destroy();

  const literalMention = page("Placeholder\n\nOther.");
  const mentionText = literalMention.blocks.get(children(literalMention.note)[0]).get("prop:text");
  mentionText.delete(0, mentionText.length);
  mentionText.insert(0, '<mention-page url="http://localhost:3412/workspace/x/y">z</mention-page>');
  const mentionDeltas = mentionText.toDelta();
  const mentionMarkdown = markdownOf(session, literalMention.doc, docId).markdown;
  editContent(session, docId, literalMention.doc, [{ old_str: "Other.", new_str: "Other edited." }]);
  assert.deepEqual(mentionText.toDelta(), mentionDeltas, "An unrelated edit must not add auto-link attributes.");
  const mentionOwn = mentionMarkdown.split("\n\n")[0];
  assert.deepEqual(
    editContent(session, docId, literalMention.doc, [{ old_str: mentionOwn, new_str: mentionOwn + " edited" }]),
    [],
  );
  literalMention.doc.destroy();

  for (const tag of ["details", "callout", "columns", "column", "file", "database", "mention-page"]) {
    for (const source of ["Use <" + tag + "> literally.", "\\<" + tag + ">", "`<" + tag + ">`"]) {
      const literal = page(source + "\n\nOther.");
      assert.equal(children(literal.note).length, 2);
      const canonical = markdownOf(session, literal.doc, docId).markdown;
      const rebuilt = page(canonical);
      assert.equal(markdownOf(session, rebuilt.doc, docId).markdown, canonical);
      editContent(session, docId, literal.doc, [{ old_str: "Other.", new_str: "Other edited." }]);
      assert.match(markdownOf(session, literal.doc, docId).markdown, /Other edited/);
      literal.doc.destroy();
      rebuilt.doc.destroy();
    }
  }
  for (const source of ["`![IMG_1234](file://blob)`", "\\![IMG_1234](file://blob)"]) {
    const literalImage = page(source + "\n\nOther.");
    assert.equal(literalImage.blocks.get(children(literalImage.note)[0]).get("sys:flavour"), "affine:paragraph");
    const canonical = markdownOf(session, literalImage.doc, docId).markdown;
    const rebuilt = page(canonical);
    assert.equal(markdownOf(session, rebuilt.doc, docId).markdown, canonical);
    editContent(session, docId, literalImage.doc, [{ old_str: "Other.", new_str: "Other edited." }]);
    literalImage.doc.destroy();
    rebuilt.doc.destroy();
  }
  for (const [source, caption, destination] of [
    ["![IMG_1234](file://blob)", "IMG_1234", "blob"],
    ["![A\\]B](<file://blob(name)>)", "A]B", "blob(name)"],
    ["![a [b]](file://blob)", "a [b]", "blob"],
    ["![x](file://blob\\(name\\))", "x", "blob(name)"],
  ]) {
    const media = page(source + "\n\nOther.");
    const image = media.blocks.get(children(media.note)[0]);
    assert.equal(image.get("prop:caption"), caption);
    assert.equal(image.get("prop:sourceId"), destination);
    const canonical = markdownOf(session, media.doc, docId).markdown;
    const rebuilt = page(canonical);
    assert.equal(markdownOf(session, rebuilt.doc, docId).markdown, canonical);
    if (caption === "IMG_1234") assert.match(canonical, /!\[IMG_1234\]/);
    editContent(session, docId, media.doc, [{ old_str: "Other.", new_str: "Other edited." }]);
    assert.equal(image.get("prop:caption"), caption);
    media.doc.destroy();
    rebuilt.doc.destroy();
  }

  const opaque = page("Intro\n\nTail");
  const tail = children(opaque.note)[1];
  attach(opaque.blocks, opaque.note, newBlock("affine:latex", { latex: "x^2" }), 1);
  attach(opaque.blocks, opaque.note, newBlock("affine:latex", { latex: "x^2" }), 2);
  const opaqueIds = children(opaque.note),
    opaqueMarkdown = markdownOf(session, opaque.doc, docId).markdown;
  replaceMarkdown(session, docId, opaque.doc, opaqueMarkdown.replace("Tail", "Tail edited"));
  assert.deepEqual(children(opaque.note), opaqueIds);
  assert.equal(opaque.blocks.get(tail).get("prop:text").toString(), "Tail edited");
  const opaqueToken = markdownOf(session, opaque.doc, docId).spans.get(opaqueIds[1]).markdown;
  replaceMarkdown(
    session,
    docId,
    opaque.doc,
    markdownOf(session, opaque.doc, docId).markdown.replace(opaqueToken + "\n\n" + opaqueToken, () => opaqueToken),
    true,
  );
  assert.deepEqual(children(opaque.note), [opaqueIds[0], opaqueIds[1], opaqueIds[3]]);
  opaque.doc.destroy();

  const collapsed = page("1. first\n   - child\n2. second\n\n- [x] done\n  - subtask");
  for (const block of collapsed.blocks.values())
    if (block.get("sys:flavour") === "affine:list") block.set("prop:collapsed", true);
  const collapsedMarkdown = markdownOf(session, collapsed.doc, docId).markdown;
  assert.match(collapsedMarkdown, /^1\. first/);
  assert.match(collapsedMarkdown, /- \[x\] done/);
  assert.doesNotMatch(collapsedMarkdown, /<details>/);
  editContent(session, docId, collapsed.doc, [{ old_str: "child", new_str: "child edited" }]);
  collapsed.doc.destroy();

  const blanks = page("A\n\nB");
  const blank = attach(
    blanks.blocks,
    blanks.note,
    newBlock("affine:paragraph", { type: "text", text: new Y.Text() }),
    1,
  );
  replaceMarkdown(session, docId, blanks.doc, "Only this");
  assert.equal(children(blanks.note).length, 1);
  assert.ok(!blanks.blocks.has(blank));
  blanks.doc.destroy();

  const hidden = page("Visible");
  const hiddenNote = newBlock("affine:note", { displayMode: "edgeless" });
  attach(hidden.blocks, hidden.blocks.get("root"), hiddenNote);
  insertContractBlocks(session, hidden.blocks, hiddenNote, parseContractMarkdown("Canvas only", session));
  assert.equal(markdownOf(session, hidden.doc, docId).markdown, "Visible");
  editContent(session, docId, hidden.doc, [{ old_str: "Visible", new_str: "Visible edited" }]);
  assert.equal(hidden.blocks.get(children(hiddenNote)[0]).get("prop:text").toString(), "Canvas only");
  hidden.doc.destroy();
}

function myersRegressions() {
  let seed = 412;
  const random = (bound) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % bound;
  };
  const alphabet = ["a", "b", "c", "😀"];
  const sample = () => Array.from({ length: random(40) }, () => alphabet[random(alphabet.length)]);
  for (let run = 0; run < 500; run++) {
    const old = sample(),
      next = sample();
    const doc = new Y.Doc(),
      text = doc.getText("text"),
      desiredDoc = new Y.Doc(),
      desired = desiredDoc.getText("text");
    text.insert(0, old.join(""));
    desired.insert(0, next.join(""));
    let offset = 0;
    for (let i = 0; i < old.length; i++) {
      text.format(offset, old[i].length, { nativeIndex: i });
      offset += old[i].length;
    }
    const lengths = Array.from({ length: old.length + 1 }, () => new Uint16Array(next.length + 1));
    for (let i = old.length - 1; i >= 0; i--)
      for (let j = next.length - 1; j >= 0; j--)
        lengths[i][j] = old[i] === next[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    const { operations } = textOperations(text, desired);
    doc.transact(() => {
      for (const operation of operations) operation();
    });
    assert.equal(text.toString(), next.join(""));
    const retained = text
      .toDelta()
      .filter((delta) => delta.attributes?.nativeIndex !== undefined)
      .reduce((n, delta) => n + Array.from(delta.insert).length, 0);
    assert.equal(retained, lengths[0][0], `Myers must retain a longest common subsequence, run ${run}`);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(doc));
    assert.deepEqual(replica.getText("text").toDelta(), text.toDelta());
    replica.destroy();
    doc.destroy();
    desiredDoc.destroy();
  }
  console.log("PASS 500 seeded Unicode Myers cases: text, minimal deletions, native attributes, and Yjs serialization");
}

myersRegressions();

function reviewSixRegressions() {
  for (const attributes of [
    { "comment-open": true },
    { "comment-resolved": false },
    { underline: true },
    { color: "var(--affine-text-highlight-red)" },
  ]) {
    for (const replacement of ["Brand new page", "Keep\n\nTail", ""]) {
      const native = page("Keep\n\nDoomed text\n\nTail");
      const id = children(native.note)[1];
      native.blocks.get(id).get("prop:text").format(0, 6, attributes);
      const warnings = replaceMarkdown(session, docId, native.doc, replacement);
      if (Object.keys(attributes).some((key) => key.startsWith("comment")))
        assert.ok(warnings.some((warning) => warning.code === "native_state_dropped" && warning.message.includes(id)));
      assert.equal(markdownOf(session, native.doc, docId).markdown, replacement);
      native.doc.destroy();
    }
  }

  for (const attributes of [{ "comment-space": false }, { underline: true }, { color: "red" }]) {
    const native = page("Keep\n\nDoomed text\n\nTail");
    const id = children(native.note)[1];
    native.blocks.get(id).get("prop:text").insert(0, " ", attributes);
    const warnings = editContent(session, docId, native.doc, [{ old_str: "\n\nDoomed text", new_str: "" }]);
    if (Object.keys(attributes).some((key) => key.startsWith("comment")))
      assert.ok(warnings.some((warning) => warning.code === "native_state_dropped" && warning.message.includes(id)));
    assert.equal(markdownOf(session, native.doc, docId).markdown, "Keep\n\nTail");
    native.doc.destroy();
  }

  for (const edge of ["leading", "trailing", "both"]) {
    for (const action of ["delete", "clear", "clear-page"]) {
      const new_str = action === "clear-page" ? "" : "Keep\n\nTail";
      const native = page("Keep\n\nDoomed text\n\nTail");
      const text = native.blocks.get(children(native.note)[1]).get("prop:text");
      if (edge !== "trailing") text.insert(0, "  ");
      if (edge !== "leading") text.insert(text.length, "  ");
      editContent(session, docId, native.doc, [
        {
          old_str:
            action === "delete"
              ? "\n\nDoomed text"
              : action === "clear"
                ? "Doomed text"
                : "Keep\n\nDoomed text\n\nTail",
          new_str: "",
        },
      ]);
      assert.equal(markdownOf(session, native.doc, docId).markdown, new_str);
      native.doc.destroy();
    }
  }
  for (const initial of ["- Empty toggle\n\nTail", "<details><summary>Empty toggle</summary>\n\n</details>\n\nTail"]) {
    const native = page(initial);
    const id = children(native.note)[0];
    native.blocks.get(id).set("prop:collapsed", true);
    editContent(session, docId, native.doc, [{ old_str: "- Empty toggle\n\n", new_str: "" }]);
    assert.equal(markdownOf(session, native.doc, docId).markdown, "Tail");
    assert.ok(!native.blocks.has(id));
    native.doc.destroy();
  }

  {
    const native = page("<details><summary>Parent</summary>\n\nChild text\n\n</details>\n\nTail");
    const parentId = children(native.note)[0];
    const childId = children(native.blocks.get(parentId))[0];
    const selection = markdownOf(session, native.doc, docId).spans.get(parentId).markdown;
    editContent(session, docId, native.doc, [{ old_str: selection + "\n\n", new_str: "" }]);
    assert.equal(markdownOf(session, native.doc, docId).markdown, "Tail");
    assert.ok(!native.blocks.has(parentId));
    assert.ok(!native.blocks.has(childId));
    native.doc.destroy();
  }
  let wrongOrder = 0;
  for (let i = 0; i < 200; i++) {
    const native = page("Alpha middle omega");
    const id = children(native.note)[0];
    const replica = new Y.Doc();
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(native.doc));
    replica.getMap("blocks").get(id).get("prop:text").insert(12, "Q");
    editContent(session, docId, native.doc, [{ old_str: "middle", new_str: "MIDDLE" }]);
    const local = Y.encodeStateAsUpdate(native.doc);
    Y.applyUpdate(native.doc, Y.encodeStateAsUpdate(replica));
    Y.applyUpdate(replica, local);
    const value = native.blocks.get(id).get("prop:text").toString();
    if (value !== "Alpha MIDDLEQ omega") wrongOrder++;
    assert.equal(replica.getMap("blocks").get(id).get("prop:text").toString(), value);
    native.doc.destroy();
    replica.destroy();
  }
  assert.equal(wrongOrder, 0, `Concurrent boundary typing ordered incorrectly in ${wrongOrder}/200 runs`);
  console.log("PASS concurrent boundary typing: 0/200 wrong");

  const backticks = page('One ` tick.\n\n<callout icon="💡" color="blue">Note.</callout>\n\nTwo ` tick.');
  const calloutIds = children(backticks.note);
  assert.deepEqual(
    calloutIds.map((id) => backticks.blocks.get(id).get("sys:flavour")),
    ["affine:paragraph", "affine:callout", "affine:paragraph"],
  );
  editContent(session, docId, backticks.doc, [{ old_str: "Two", new_str: "Second" }]);
  assert.deepEqual(children(backticks.note), calloutIds);
  backticks.doc.destroy();

  {
    const hidden = page("Canvas only");
    hidden.note.set("prop:displayMode", "edgeless");
    const canvas = hidden.note.toJSON();
    assert.equal(markdownOf(session, hidden.doc, docId).markdown, "");
    replaceMarkdown(session, docId, hidden.doc, "Visible summary");
    assert.equal(markdownOf(session, hidden.doc, docId).markdown, "Visible summary");
    assert.notEqual(ensureNote(hidden.blocks), hidden.note);
    assert.deepEqual(hidden.note.toJSON(), canvas);
    hidden.doc.destroy();
  }

  for (const count of [1600, 2400]) {
    const native = page(
      Array.from({ length: count }, (_, i) => `Old paragraph ${i} about topic ${i * 7}`).join("\n\n"),
    );
    const ids = children(native.note);
    const desired = Array.from({ length: count }, (_, i) => `Fresh text ${i} covering area ${i * 3}`).join("\n\n");
    const started = performance.now();
    replaceMarkdown(session, docId, native.doc, desired);
    const elapsed = performance.now() - started;
    assert.ok(
      elapsed < (count === 1600 ? 4000 : 7000),
      `${count}-block full replacement took ${elapsed.toFixed(1)} ms`,
    );
    assert.equal(markdownOf(session, native.doc, docId).markdown, desired);
    assert.deepEqual(children(native.note), ids);
    console.log(`PASS ${count}-block full replacement: ${elapsed.toFixed(1)} ms`);
    native.doc.destroy();
  }
  const all = page(Array.from({ length: 2400 }, (_, i) => `Item ${i} status open`).join("\n\n"));
  const ids = children(all.note);
  const started = performance.now();
  editContent(session, docId, all.doc, [
    { old_str: "status open", new_str: "status closed", replace_all_matches: true },
  ]);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 7000, `2,400-block replace_all_matches took ${elapsed.toFixed(1)} ms`);
  assert.equal(
    markdownOf(session, all.doc, docId).markdown,
    Array.from({ length: 2400 }, (_, i) => `Item ${i} status closed`).join("\n\n"),
  );
  assert.deepEqual(children(all.note), ids);
  console.log(`PASS 2,400-block replace_all_matches: ${elapsed.toFixed(1)} ms`);
  all.doc.destroy();
}
reviewSixRegressions();
reviewFiveRegressions();

// Rewriting a 100,000-character paragraph must not allocate a quadratic alignment table (about 40 GB without the gate).
{
  const long = page("a".repeat(100_000));
  const externalBefore = process.memoryUsage().arrayBuffers;
  editContent(session, docId, long.doc, [{ old_str: "a".repeat(100_000), new_str: "b".repeat(100_000) }]);
  const grown = process.memoryUsage().arrayBuffers - externalBefore;
  assert.ok(grown < 256 * 1024 * 1024, `alignment allocated ${grown} external bytes`);
  assert.equal(long.blocks.get(children(long.note)[0]).get("prop:text").toString(), "b".repeat(100_000));
  long.doc.destroy();
}
console.log(
  "PASS review-five regressions: ordered IDs, concurrent Y.Text, native inline state, literal tags, media, opaque spans and UI-only state",
);
const initial =
  "# Title\n\n- [ ] task one\n\nSee [Docs](https://example.com/docs) here\n\n**Status: draft**\n\nAlpha\n\nUntouched";
const { doc, blocks, note } = page(initial),
  originalIds = children(note);
for (const [old_str, new_str] of [
  ["- [ ] task one", "- [x] task one"],
  ["# Title", "## Title"],
  ["Docs", "Guides"],
  ["draft", "final"],
  ["Alpha", "Alpha\n\nAdded"],
])
  assert.deepEqual(editContent(session, docId, doc, [{ old_str, new_str }]), []);
const result = markdownOf(session, doc, docId).markdown;
assert.ok(result.includes("## Title"));
assert.ok(result.includes("- [x] task one"));
assert.ok(result.includes("[Guides](https://example.com/docs)"));
assert.ok(result.includes("**Status: final**"));
const ids = children(note);
assert.deepEqual(
  ids.filter((id) => originalIds.includes(id)),
  originalIds,
);
assert.equal(ids.length, originalIds.length + 1);
assert.equal(blocks.get(originalIds[0]).get("prop:type"), "h2");
assert.equal(blocks.get(originalIds[1]).get("prop:checked"), true);
const list = page("- alpha\n- beta\n- gamma");
editContent(session, docId, list.doc, [{ old_str: "- alpha\n- beta", new_str: "- alpha\n- BETA" }]);
assert.equal(markdownOf(session, list.doc, docId).markdown, "- alpha\n- BETA\n- gamma");
const listIds = children(list.note);
editContent(session, docId, list.doc, [{ old_str: "BETA", new_str: "BETA", replace_all_matches: true }]);
assert.deepEqual(children(list.note), listIds);
const protectedPage = page("Before\n\nAfter");
attach(protectedPage.blocks, protectedPage.note, newBlock("affine:embed-linked-doc", { pageId: docId }, "card"));
attach(protectedPage.blocks, protectedPage.note, newBlock("affine:latex", { latex: "x^2" }, "math"));
const card = protectedPage.blocks.get("card").toJSON(),
  math = protectedPage.blocks.get("math").toJSON();
editContent(session, docId, protectedPage.doc, [{ old_str: "Before", new_str: "Before **bold**" }]);
assert.deepEqual(protectedPage.blocks.get("card").toJSON(), card);
assert.deepEqual(protectedPage.blocks.get("math").toJSON(), math);
assert.deepEqual(children(protectedPage.note).slice(-2), ["card", "math"]);
let snapshot = Y.encodeStateAsUpdate(protectedPage.doc);
const all = markdownOf(session, protectedPage.doc, docId).markdown;
for (const update of [
  { old_str: all, new_str: "Erase" },
  { old_str: "x^2", new_str: "y^2" },
]) {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, snapshot);
  const warnings = editContent(session, docId, copy, [update]);
  assert.ok(warnings.some((w) => w.code === "native_state_dropped"));
  assert.ok(markdownOf(session, copy, docId).markdown.includes(update.new_str));
  copy.destroy();
}
assert.deepEqual(Y.encodeStateAsUpdate(protectedPage.doc), snapshot);
insertAfterSelection(session, docId, protectedPage.doc, "After", "\n\nInserted");
assert.ok(markdownOf(session, protectedPage.doc, docId).markdown.includes("After\n\nInserted"));
assert.deepEqual(protectedPage.blocks.get("card").toJSON(), card);
assert.deepEqual(protectedPage.blocks.get("math").toJSON(), math);
const nested = page("- parent\n  - child\n\nTail"),
  parentId = children(nested.note)[0];
editContent(session, docId, nested.doc, [{ old_str: "child", new_str: "kid" }]);
assert.equal(children(nested.note)[0], parentId);
assert.ok(markdownOf(session, nested.doc, docId).markdown.includes("  - kid"));
const columns = page("Main");
insertAfterSelection(
  session,
  docId,
  columns.doc,
  "Main",
  "\n\n<columns><column>Left</column><column>Right</column></columns>",
);
assert.ok(markdownOf(session, columns.doc, docId).markdown.includes("<column>Left</column><column>Right</column>"));
editContent(session, docId, columns.doc, [{ old_str: "Main", new_str: "Changed" }]);
assert.ok(markdownOf(session, columns.doc, docId).markdown.includes("<column>Left</column><column>Right</column>"));
const reordered = new Y.Doc(),
  reorderedBlocks = reordered.getMap("blocks");
for (const [id, block] of [...columns.blocks].reverse()) reorderedBlocks.set(id, block.clone());
assert.equal(ensureNote(reorderedBlocks).get("sys:id"), columns.note.get("sys:id"));
reordered.destroy();
columns.doc.destroy();
const table = page("| Name | Value |\n| --- | --- |\n| old | one |");
const tableId = children(table.note)[0];
editContent(session, docId, table.doc, [{ old_str: "old", new_str: "new" }]);
assert.equal(children(table.note)[0], tableId);
assert.ok(markdownOf(session, table.doc, docId).markdown.includes("| new | one |"));
table.doc.destroy();
const formatting = page("**bold**");
editContent(session, docId, formatting.doc, [{ old_str: "**", new_str: "__", replace_all_matches: true }]);
assert.equal(markdownOf(session, formatting.doc, docId).markdown, "**bold**");
formatting.doc.destroy();
const atomic = page("one one");
snapshot = Y.encodeStateAsUpdate(atomic.doc);
assert.throws(() => editContent(session, docId, atomic.doc, [{ old_str: "one", new_str: "two" }]), /matched 2/);
assert.deepEqual(Y.encodeStateAsUpdate(atomic.doc), snapshot);
assert.deepEqual(
  editContent(session, docId, atomic.doc, [{ old_str: "missing", new_str: "x" }]).map((w) => w.code),
  ["no_match"],
);
assert.deepEqual(Y.encodeStateAsUpdate(atomic.doc), snapshot);
editContent(session, docId, atomic.doc, [{ old_str: "one", new_str: "two", replace_all_matches: true }]);
assert.equal(markdownOf(session, atomic.doc, docId).markdown, "two two");
// Native defaults written by AFFiNE 0.27.4 on first UI open.
const ui = page("Alpha para\n\nBeta para\n\n- item one\n- item two\n\n```\nlet x = 1\n```");
const uiIds = children(ui.note);
for (const id of uiIds) {
  const block = ui.blocks.get(id),
    type = block.get("sys:flavour");
  if (type === "affine:paragraph") block.set("prop:collapsed", false);
  if (type === "affine:list") block.set("prop:order", null);
  if (type === "affine:code") block.set("prop:caption", "");
  for (const [key, value] of Object.entries({
    "meta:updatedAt": 1797664960447,
    "meta:updatedBy": "edd92059-eae9-48d4-a926-46d5cc661e4c",
    "meta:createdAt": 1797664960447,
    "meta:createdBy": "edd92059-eae9-48d4-a926-46d5cc661e4c",
    textAlign: "center",
    comments: ["comment"],
    contractAuditMarker: "keep",
  }))
    block.set("prop:" + key, value);
}
const uiBefore = uiIds.map((id) => ui.blocks.get(id).toJSON());
for (const [old_str, new_str] of [
  ["Alpha para", "Alpha edited"],
  ["item two", "item 2"],
  ["let x = 1", "let x = 2"],
])
  assert.deepEqual(editContent(session, docId, ui.doc, [{ old_str, new_str }]), []);
assert.deepEqual(children(ui.note), uiIds);
uiIds.forEach((id, i) => {
  const after = ui.blocks.get(id).toJSON();
  for (const [key, value] of Object.entries(uiBefore[i]))
    if (key !== "prop:text") assert.deepEqual(after[key], value, key + " must survive a Markdown edit");
});
const blankNative = page("Alpha\n\nBeta");
const blankId = attach(
  blankNative.blocks,
  blankNative.note,
  newBlock("affine:paragraph", { type: "text", text: new Y.Text() }),
);
editContent(session, docId, blankNative.doc, [{ old_str: "Alpha", new_str: "Alpha changed" }]);
assert.ok(blankNative.blocks.has(blankId));
assert.equal(markdownOf(session, blankNative.doc, docId).markdown, "Alpha changed\n\nBeta");
blankNative.doc.destroy();
const multipleNotes = page("Alpha");
const secondNote = newBlock("affine:note");
attach(multipleNotes.blocks, multipleNotes.blocks.get("root"), secondNote);
insertContractBlocks(session, multipleNotes.blocks, secondNote, parseContractMarkdown("Beta", session));
const secondNoteChildren = children(secondNote);
editContent(session, docId, multipleNotes.doc, [{ old_str: "Alpha", new_str: "Alpha\n\nNew" }]);
assert.equal(markdownOf(session, multipleNotes.doc, docId).markdown, "Alpha\n\nNew\n\nBeta");
assert.deepEqual(children(secondNote), secondNoteChildren);
assert.equal(children(multipleNotes.note).length, 2);
multipleNotes.doc.destroy();
const underscore = page("PLACEHOLDER_SUMMARY and `a\\_b`");
assert.equal(markdownOf(session, underscore.doc, docId).markdown, "PLACEHOLDER_SUMMARY and `a\\_b`");
editContent(session, docId, underscore.doc, [{ old_str: "PLACEHOLDER_SUMMARY", new_str: "Summary" }]);
assert.equal(markdownOf(session, underscore.doc, docId).markdown, "Summary and `a\\_b`");
underscore.doc.destroy();
const nestedNative = page("1. alpha\n2. beta\n3. gamma\n\nTail");
const nestedNativeIds = children(nestedNative.note),
  nativeParent = nestedNative.blocks.get(nestedNativeIds[2]);
attach(nestedNative.blocks, nativeParent, newBlock("affine:latex", { latex: "x^2" }, "nested-math"));
editContent(session, docId, nestedNative.doc, [{ old_str: "Tail", new_str: "Tail changed" }]);
editContent(session, docId, nestedNative.doc, [{ old_str: "1. alpha", new_str: "1. alpha\n2. added" }]);
assert.deepEqual(children(nativeParent), ["nested-math"]);
assert.deepEqual(
  children(nestedNative.note).filter((id) => nestedNativeIds.includes(id)),
  nestedNativeIds,
);
nestedNative.doc.destroy();
const codeIndent = page("```js\n  before\n```");
editContent(session, docId, codeIndent.doc, [{ old_str: "  before", new_str: "    before" }]);
assert.equal(codeIndent.blocks.get(children(codeIndent.note)[0]).get("prop:text").toString(), "    before");
codeIndent.doc.destroy();

const numbered = page("1. alpha\n2. beta\n3. gamma"),
  numberedIds = children(numbered.note);
editContent(session, docId, numbered.doc, [
  { old_str: "1. alpha\n2. beta", new_str: "1. alpha\n2. inserted\n3. beta" },
]);
assert.deepEqual(
  children(numbered.note).filter((id) => numberedIds.includes(id)),
  numberedIds,
);
assert.deepEqual(
  children(numbered.note).map((id) => numbered.blocks.get(id).get("prop:text").toString()),
  ["alpha", "inserted", "beta", "gamma"],
);
assert.equal(markdownOf(session, numbered.doc, docId).markdown, "1. alpha\n2. inserted\n3. beta\n4. gamma");
const siblings = page("- parent\n  - child a\n  - child b\n  - child c");
const parent = siblings.blocks.get(children(siblings.note)[0]),
  siblingIds = children(parent);
editContent(session, docId, siblings.doc, [{ old_str: "child b", new_str: "child B" }]);
assert.deepEqual(children(parent), siblingIds);
editContent(session, docId, siblings.doc, [{ old_str: "parent", new_str: "PARENT" }]);
assert.deepEqual(children(parent), siblingIds);

const tabColumns = page(
  "Intro.\n\n<columns>\n\t<column>\n\t\tLeft text.\n\t</column>\n\t<column>\n\t\tRight text.\n\t</column>\n</columns>\n\nOutro.",
);
const columnNotes = [...tabColumns.blocks.values()].filter((b) => b.get("prop:contractColumnGroup"));
const columnIds = columnNotes.map((b) => children(b));
// The fixture has the unsplit layout of older versions, so the first edit lays the group out once.
for (const [old_str, new_str, codes] of [
  ["Outro.", "Outro changed.", ["columns_stacked_in_page_mode"]],
  ["Left text.", "Left changed.", []],
])
  assert.deepEqual(editContent(session, docId, tabColumns.doc, [{ old_str, new_str }]).map((w) => w.code), codes);
assert.deepEqual(
  columnNotes.map((b) => children(b)),
  columnIds,
);
assert.ok(markdownOf(session, tabColumns.doc, docId).markdown.includes("Left changed."));
const canonicalColumns = markdownOf(session, tabColumns.doc, docId).markdown;
replaceMarkdown(session, docId, tabColumns.doc, canonicalColumns);
assert.equal(markdownOf(session, tabColumns.doc, docId).markdown, canonicalColumns);

const fences = page('````\n```js\nx\n````\n\n<callout icon="💡" color="grey">note</callout>\n\nend');
assert.deepEqual(
  children(fences.note).map((id) => fences.blocks.get(id).get("sys:flavour")),
  ["affine:code", "affine:callout", "affine:paragraph"],
);
const canonicalFence = markdownOf(session, fences.doc, docId).markdown;
assert.ok(canonicalFence.startsWith("````\n```js\nx\n````"));
replaceMarkdown(session, docId, fences.doc, canonicalFence);
assert.equal(markdownOf(session, fences.doc, docId).markdown, canonicalFence);
assert.equal(fences.blocks.get(children(fences.note)[0]).get("prop:language"), null);

const mention = page("Intro"),
  link = newBlock("affine:paragraph", { type: "text", contractParentLink: docId });
const linkId = attach(mention.blocks, mention.note, link);
const linkedText = new Y.Text();
link.set("prop:text", linkedText);
linkedText.applyDelta([{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: docId } } }]);
const line = markdownOf(session, mention.doc, docId).markdown.split("\n\n").at(-1);
editContent(session, docId, mention.doc, [{ old_str: line, new_str: "My own notes.\n\n" + line + " (owner: me)" }]);
assert.equal(mention.blocks.get(linkId).get("prop:contractParentLink"), undefined);
assert.ok(markdownOf(session, mention.doc, docId).markdown.includes("My own notes."));

const inlineDb = page("Before\n\nAfter"),
  nativeDb = newBlock("affine:database", { title: new Y.Text("Tasks") });
const dbId = attach(inlineDb.blocks, inlineDb.note, nativeDb);
replaceMarkdown(session, docId, inlineDb.doc, `Before\n\n<database url="${docId}:${dbId}">Tasks</database>\n\nAfter`);
editContent(session, docId, inlineDb.doc, [{ old_str: "After", new_str: "After changed" }]);
assert.equal(inlineDb.blocks.get(dbId), nativeDb);
const beforeDbFailure = Y.encodeStateAsUpdate(inlineDb.doc);
assert.throws(
  () =>
    replaceMarkdown(
      session,
      docId,
      inlineDb.doc,
      markdownOf(session, inlineDb.doc, docId).markdown.replace(">Tasks</database>", ">Other</database>"),
    ),
  /cannot be changed/,
);
assert.deepEqual(Y.encodeStateAsUpdate(inlineDb.doc), beforeDbFailure);
assert.throws(
  () => editContent(session, docId, inlineDb.doc, [{ old_str: ">Tasks</database>", new_str: ">Other</database>" }]),
  (error) => error.code === "validation_error",
);
assert.deepEqual(Y.encodeStateAsUpdate(inlineDb.doc), beforeDbFailure);

// Only the engine is timed. Setup and the real MCP/socket round trip are separate checks.
const large = page(Array.from({ length: 2400 }, (_, i) => `Paragraph number ${i} with some words`).join("\n\n"));
const largeIds = children(large.note);
const started = performance.now();
editContent(session, docId, large.doc, [
  { old_str: "Paragraph number 1200 with", new_str: "Paragraph number twelve hundred with" },
]);
const elapsed = performance.now() - started;
assert.ok(elapsed < 1000, `One-word edit on 2,400 paragraphs took ${elapsed.toFixed(1)} ms`);
assert.deepEqual(children(large.note), largeIds);
assert.ok(markdownOf(session, large.doc, docId).markdown.includes("Paragraph number twelve hundred with"));
console.log(`PASS 2,400-paragraph edit engine: ${elapsed.toFixed(1)} ms`);
for (const d of [
  doc,
  list.doc,
  protectedPage.doc,
  nested.doc,
  atomic.doc,
  ui.doc,
  numbered.doc,
  siblings.doc,
  tabColumns.doc,
  fences.doc,
  mention.doc,
  inlineDb.doc,
  large.doc,
])
  d.destroy();
console.log(
  "PASS Markdown reconciliation regressions: semantic edits, block IDs, exact fetch selections, protected content and atomic validation",
);
