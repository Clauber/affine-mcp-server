// Regressions from the e10f8b1..2cdb5bc branch audits (review rounds seven and eight).
import assert from "node:assert/strict";
import { textOperations } from "../../dist/contract/textDiff.js";
import { editContent, insertAfterSelection, replaceMarkdown } from "../../dist/contract/reconcile.js";
import * as Y from "yjs";
import { attach, children, newBlock, ensureNote } from "../../dist/affine/contractSession.js";
import { insertContractBlocks, markdownOf, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { parseContractRef, formatContractRef } from "../../dist/contract/ids.js";
import { ws, docId, session, page } from "./fixture.mjs";

function reviewTwelveRegressions() {
  const read = (p, s = session) => markdownOf(s, p.doc, docId).markdown;
  const nested = page("- Parent\n  1. child\n  2. sibling");
  const nestedBefore = read(nested);
  const nestedAfter = nestedBefore.replace("\n  1. child\n  2. sibling", "\n\n  5. child\n  6. sibling");
  assert.deepEqual(editContent(session, docId, nested.doc, [{ old_str: nestedBefore, new_str: nestedAfter }]), []);
  assert.equal(read(nested), nestedAfter);
  assert.deepEqual(editContent(session, docId, nested.doc, [{ old_str: "Parent", new_str: "Parent edited" }]), []);
  assert.equal(read(nested), nestedAfter.replace("Parent", "Parent edited"));
  nested.doc.destroy();
  // AFFiNE 0.27.4 shows a stored order as-is and numbers a null one from the previous numbered sibling.
  const uiNumbers = (p) => children(p.note).map((id) => p.blocks.get(id)).filter((b) => b.get("prop:type") === "numbered")
    .reduce((numbers, b) => [...numbers, b.get("prop:order") ?? (numbers.at(-1) ?? 0) + 1], []);
  const fetchNumbers = (p) => [...read(p).matchAll(/^([0-9]+)\. /gm)].map((m) => Number(m[1]));
  for (const mode of ["delete", "swap", "unrelated", "first", "deleteMiddle5", "insertTop5", "restart3"]) {
    const p = page("1. alpha\n2. beta\n3. gamma\n\nTail");
    children(p.note).slice(0, 3).forEach((id, i) => p.blocks.get(id).set("prop:order", i + 1));
    if (mode === "unrelated" || mode === "first" || mode.endsWith("5"))
      children(p.note).slice(0, 3).forEach((id, i) => p.blocks.get(id).set("prop:order", i + 5));
    const before = read(p);
    const desired = mode === "delete" ? "1. beta\n2. gamma\n\nTail"
      : mode === "swap" ? "1. beta\n2. alpha\n3. gamma\n\nTail"
      : mode === "deleteMiddle5" ? "5. alpha\n6. gamma\n\nTail"
      : mode === "insertTop5" ? "5. new\n6. alpha\n7. beta\n8. gamma\n\nTail"
      : mode === "restart3" ? "3. alpha\n4. beta\n5. gamma\n\nTail"
      : mode === "first" ? before.replace("alpha", "alpha edited") : before.replace("Tail", "Tail edited");
    assert.deepEqual(editContent(session, docId, p.doc, [{ old_str: before, new_str: desired }]), []);
    assert.equal(read(p), desired);
    const first = p.blocks.get(children(p.note)[0]);
    assert.equal(first.get("prop:order") ?? 1, Number(read(p).match(/^([0-9]+)\./)[1]));
    if (mode === "delete" || mode === "swap") assert.equal(first.get("prop:order"), null);
    if (mode === "unrelated" || mode === "first") assert.equal(first.get("prop:order"), 5);
    assert.deepEqual(uiNumbers(p), fetchNumbers(p), mode);
    p.doc.destroy();
  }
  for (const summary of ["1. Agenda", "# Notes", "- item", "> quoted"]) {
    const p = page(`<details><summary>${summary}</summary>\nBody\n</details>\n\nTail`);
    assert.equal(p.blocks.get(children(p.note)[0]).get("prop:text").toString(), summary);
    assert.deepEqual(editContent(session, docId, p.doc, [{ old_str: "Tail", new_str: "Tail edited" }]), []);
    assert.equal(p.blocks.get(children(p.note)[0]).get("prop:text").toString(), summary);
    p.doc.destroy();
  }
  for (const source of ["\`\`\`html\n<!-- Unsupported browsers: IE11 -->\n\`\`\`", "\`<!-- unsupported browsers -->\`", "\\<!-- unsupported browsers -->"]) {
    const p = page(source + "\n\nTypo");
    assert.deepEqual(editContent(session, docId, p.doc, [{ old_str: "Typo", new_str: "Fixed" }]), []);
    assert(read(p).includes("Unsupported browsers") || read(p).includes("unsupported browsers"));
    p.doc.destroy();
  }
  for (const token of ["<!-- unsupported: blockId=missing -->", "contract-preserve-12345678-1234-1234-1234-123456789abc"]) {
    assert.throws(() => parseContractMarkdown(token, session), /native tokens/);
  }
  assert.equal(parseContractMarkdown("contract-preserve-notes are plain text", session).length, 1);
  const childId = "c41d0000-1111-4222-8333-444455556666";
  const meta = new Y.Doc();
  const entry = meta.getMap("entry");
  entry.set("id", childId);
  const s = { ...session, pages: () => [entry] };
  for (const title of ["Plan | Q3", "[Draft]", "*bold*", "_italic_", "`code`", "<tag>", "<!-- unsupported", "line\n\n<details><summary>Injected</summary>\nbody\n</details>"]) {
    entry.set("title", title);
    for (const table of [false, true]) {
      const mention = `<mention-page url="${s.format({ kind: "page", docId: childId }).url}">initial</mention-page>`;
      const p = page(table ? `| H | Other |\n| --- | --- |\n| ${mention} | cell |\n\nTypo` : mention + "\n\nTypo");
      const textBlock = [...p.blocks.values()].find((b) => b.get("sys:flavour") === (table ? "affine:table" : "affine:paragraph"));
      for (const key of [...textBlock.keys()]) {
        const value = textBlock.get(key);
        if (value instanceof Y.Text) {
          const delta = value.toDelta().find((d) => d.attributes?.reference);
          if (delta) value.format(0, value.length, { reference: { type: "LinkedPage", pageId: childId } });
        }
      }
      const before = read(p, s);
      assert.deepEqual(editContent(s, docId, p.doc, [{ old_str: before, new_str: before.replace("Typo", "Fixed") }]), []);
      assert.equal(read(p, s), before.replace("Typo", "Fixed"));
      const parsed = parseContractMarkdown(read(p, s), s);
      const deltas = table ? parsed[0].tableCellDeltas.flat(2) : parsed[0].deltas;
      assert.equal(deltas.find((d) => d.attributes?.reference)?.attributes.reference.contractLabel, title);
      assert.equal(children(p.note).length, 2);
      if (table) assert.equal(parsed[0].columns, 2);
      p.doc.destroy();
    }
  }
  meta.destroy();
  const duplicate = page("Intro");
  for (let i = 0; i < 2; i++) attach(duplicate.blocks, duplicate.note, newBlock("affine:latex", { latex: "x" }));
  const before = read(duplicate);
  assert.deepEqual(editContent(session, docId, duplicate.doc, [{ old_str: before, new_str: before.replace("Intro", "Edited") }]), []);
  assert.equal(read(duplicate), before.replace("Intro", "Edited"));
  assert.equal([...duplicate.blocks.values()].filter((b) => b.get("sys:flavour") === "affine:latex").length, 2);
  duplicate.doc.destroy();
  const glued = page("Intro");
  const card = newBlock("affine:embed-linked-doc", { pageId: childId });
  attach(glued.blocks, glued.note, card);
  const cardToken = markdownOf(session, glued.doc, docId).spans.get(card.get("sys:id")).markdown;
  const unchanged = Y.encodeStateAsUpdate(glued.doc);
  assert.throws(() => editContent(session, docId, glued.doc, [{ old_str: read(glued), new_str: "Intro" + cardToken + "Tail" }]), /native tokens/);
  assert.deepEqual(Y.encodeStateAsUpdate(glued.doc), unchanged);
  glued.doc.destroy();
  console.log("PASS review12 numbered starts, mention escaping, structural tokens and inline summaries");
}
reviewTwelveRegressions();

function reviewSevenRegressions() {
  const read = (native) => markdownOf(session, native.doc, docId).markdown;
  const comment = (native, id, offset = 0, length = 4) =>
    native.blocks.get(id).get("prop:text").format(offset, length, { "comment-review7": true });
  const commented = (native, id) =>
    native.blocks
      .get(id)
      .get("prop:text")
      .toDelta()
      .filter((delta) => delta.attributes?.["comment-review7"])
      .map((delta) => delta.insert)
      .join("");

  for (const destructive of [false, true]) {
    const native = page("Alpha client goals for Q1\n\nObsolete note to drop\n\nBeta pricing notes from call\n\nTail");
    const ids = children(native.note);
    comment(native, ids[2]);
    const desired = "Alpha client goals for Q2\n\nBeta pricing notes from the call\n\nTail";
    if (destructive) replaceMarkdown(session, docId, native.doc, desired, true);
    else
      editContent(session, docId, native.doc, [
        {
          old_str: "Alpha client goals for Q1\n\nObsolete note to drop\n\nBeta pricing notes from call",
          new_str: "Alpha client goals for Q2\n\nBeta pricing notes from the call",
        },
      ]);
    assert.equal(read(native), desired);
    assert.deepEqual(children(native.note), [ids[0], ids[2], ids[3]]);
    assert.equal(commented(native, ids[2]), "Beta");
    native.doc.destroy();
  }
  {
    const src = [
      "Intro paragraph about the old plan",
      "Alpha client goals for Q1",
      "Beta pricing notes from call",
      "Gamma timeline and owners",
    ];
    const native = page(src.join("\n\n")),
      ids = children(native.note);
    comment(native, ids[2]);
    editContent(session, docId, native.doc, [
      {
        old_str: src.join("\n\n"),
        new_str: src
          .slice(1)
          .map((s) => s + " v2")
          .join("\n\n"),
      },
    ]);
    assert.deepEqual(children(native.note), ids.slice(1));
    assert.equal(commented(native, ids[2]), "Beta");
    native.doc.destroy();
  }
  {
    const src = Array.from({ length: 130 }, (_, i) => `Topic ${i} notes on client item ${i * 13}`);
    const native = page(src.join("\n\n")),
      ids = children(native.note);
    comment(native, ids[65]);
    const desired = ["Brand new summary up top", ...src.map((s) => s + " v2")].join("\n\n");
    replaceMarkdown(session, docId, native.doc, desired);
    assert.equal(read(native), desired);
    assert.deepEqual(children(native.note).slice(1), ids);
    assert.equal(commented(native, ids[65]), "Topi");
    native.doc.destroy();
  }
  {
    const src = Array.from({ length: 2100 }, (_, i) => `Entry ${i} logged`);
    const native = page(src.join("\n\n")),
      ids = children(native.note);
    comment(native, ids[2090]);
    editContent(session, docId, native.doc, [
      { old_str: src[0], new_str: src[0] + " (top edit)" },
      { old_str: src[1050], new_str: "Inserted note\n\n" + src[1050] },
      { old_str: src[2099], new_str: src[2099] + " (bottom edit)" },
    ]);
    const after = children(native.note);
    assert.deepEqual(after.slice(0, 1050).concat(after.slice(1051)), ids);
    assert.equal(commented(native, ids[2090]), "Entr");
    native.doc.destroy();
  }
  for (const count of [2105, 10000]) {
    const src = Array.from({ length: count }, (_, i) => `Entry ${i} logged`);
    const native = page("Client notes\n\n---\n\nIntro\n\n---\n\n" + src.join("\n\n"));
    attach(
      native.blocks,
      native.note,
      newBlock("affine:bookmark", { url: "https://example.com", title: "Example" }),
      count >> 1,
    );
    const ids = children(native.note),
      bookmark = native.blocks.get(ids[count >> 1]);
    const snapshot = bookmark.toJSON();
    comment(native, ids.at(-2));
    const started = performance.now();
    editContent(session, docId, native.doc, [{ old_str: src[count - 2], new_str: src[count - 2] + " edited" }]);
    const elapsed = performance.now() - started;
    // 1.3-1.6 s alone on harness; 3 s leaves room for a loaded shared host and still catches a quadratic regression.
    assert.ok(elapsed < 3000, `${count}-block one-word edit took ${elapsed.toFixed(1)} ms`);
    assert.deepEqual(children(native.note), ids);
    assert.deepEqual(bookmark.toJSON(), snapshot);
    assert.equal(commented(native, ids.at(-2)), "Entr");
    assert.match(read(native), new RegExp(`Entry ${count - 2} logged edited`));
    console.log(`PASS ${count}-block one-word edit with opaque content: ${elapsed.toFixed(1)} ms`);
    native.doc.destroy();
  }
  {
    const body = "word ".repeat(500).trim();
    const native = page("START " + body + " FINISH\n\nTail"),
      ids = children(native.note);
    comment(native, ids[0], 1000);
    const saved = commented(native, ids[0]);
    editContent(session, docId, native.doc, [
      { old_str: "START", new_str: "BEGIN" },
      { old_str: "FINISH", new_str: "END" },
    ]);
    assert.deepEqual(children(native.note), ids);
    assert.equal(read(native), "BEGIN " + body + " END\n\nTail");
    assert.equal(commented(native, ids[0]), saved);
    native.doc.destroy();
  }
  {
    const native = page("Canvas only");
    native.note.set("prop:displayMode", "edgeless");
    const original = native.note.toJSON();
    let updates = 0;
    native.doc.on("update", () => updates++);
    replaceMarkdown(session, docId, native.doc, "Visible summary");
    assert.equal(updates, 1, "The note and its content must be committed in one transaction");
    const visible = ensureNote(native.blocks);
    assert.equal(visible.get("prop:displayMode"), "doc");
    assert.equal(visible.get("prop:xywh"), "[0,0,800,600]");
    assert.equal(visible.get("prop:index"), "a0");
    assert.equal(visible.get("prop:background"), "var(--affine-background-primary-color)");
    assert.deepEqual(native.note.toJSON(), original);
    native.doc.destroy();
  }
  {
    const body = (i) => "Qs" + i + " " + "lorem ipsum dolor sit amet ".repeat(72) + " Qe";
    const src = Array.from({ length: 200 }, (_, i) => body(i)).join("\n\n");
    const native = page(src),
      ids = children(native.note);
    const started = performance.now();
    editContent(session, docId, native.doc, [{ old_str: "Q", new_str: "Z", replace_all_matches: true }]);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5000, `200 long paragraphs took ${elapsed.toFixed(1)} ms`);
    assert.equal(read(native), src.replaceAll("Q", "Z"));
    assert.deepEqual(children(native.note), ids);
    console.log(`PASS 200 long-paragraph replace_all: ${elapsed.toFixed(1)} ms`);
    native.doc.destroy();
  }
  {
    const count = 10000;
    const native = page(
      Array.from({ length: count }, (_, i) => `Old paragraph ${i} about topic ${i * 7}`).join("\n\n"),
    );
    const ids = children(native.note);
    const concurrent = new Y.Doc();
    Y.applyUpdate(concurrent, Y.encodeStateAsUpdate(native.doc));
    const neighborText = concurrent.getMap("blocks").get(ids.at(-1)).get("prop:text");
    neighborText.insert(neighborText.length, " UI tail");
    const desired = Array.from({ length: count }, (_, i) => `Fresh text ${i} covering area ${i * 3}`).join("\n\n");
    const started = performance.now();
    replaceMarkdown(session, docId, native.doc, desired);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 45000, `10,000-block full replacement took ${elapsed.toFixed(1)} ms`);
    assert.equal(read(native), desired);
    assert.deepEqual(children(native.note), ids);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, Y.encodeStateAsUpdate(native.doc));
    assert.equal(markdownOf(session, restored, docId).markdown, desired);
    const update = Y.encodeStateAsUpdate(native.doc);
    Y.applyUpdate(native.doc, Y.encodeStateAsUpdate(concurrent));
    Y.applyUpdate(concurrent, update);
    assert.equal(read(native), desired + " UI tail");
    assert.equal(markdownOf(session, concurrent, docId).markdown, read(native));
    assert.deepEqual(children(concurrent.getMap("blocks").get("note")), ids);
    console.log(`PASS 10,000-block full replacement, serialization and concurrent merge: ${elapsed.toFixed(1)} ms`);
    restored.destroy();
    concurrent.destroy();
    native.doc.destroy();
  }
}

function reviewEightRegressions() {
  const read = (p) => markdownOf(session, p.doc, docId).markdown;
  const protectedWrite = (p, id, expectedText, desired, destructive, viaUpdate = false) => {
    const snapshot = Y.encodeStateAsUpdate(p.doc);
    const beforeBlock = p.blocks.get(id);
    const align = beforeBlock.get("prop:textAlign");
    const comments = beforeBlock.get("prop:comments");
    let warnings;
    try {
      warnings = viaUpdate
        ? editContent(session, docId, p.doc, [{ old_str: read(p), new_str: desired }])
        : replaceMarkdown(session, docId, p.doc, desired, destructive);
    } catch (error) {
      assert.equal(destructive, false);
      assert.equal(error.code, "validation_error");
      assert.ok(error.message.includes(id), error.message);
      assert.deepEqual(Y.encodeStateAsUpdate(p.doc), snapshot, "A refusal must change nothing");
      return "refused";
    }
    assert.equal(read(p), desired);
    const block = p.blocks.get(id);
    const preserved =
      block?.get("prop:text")?.toString() === expectedText &&
      block.get("prop:textAlign") === align &&
      block.get("prop:comments") === comments &&
      block
        .get("prop:text")
        .toDelta()
        .some((delta) => delta.attributes?.["comment-review8"]);
    if (!preserved) {
      assert.ok(
        warnings.some((w) => w.code === "native_state_dropped" && w.message.includes(id)),
        "Every affected block must have a native_state_dropped warning",
      );
      return "warned";
    }
    return "preserved";
  };

  const mark = (p, id, offset = 0, length = 3) =>
    p.blocks.get(id).get("prop:text").format(offset, length, { "comment-review8": true });
  for (const k of [100, 70]) {
    for (const destructive of [false, true]) {
      const src = Array.from({ length: 200 }, (_, i) => `T${i} notes on client item ${i * 13} for the quarterly plan`);
      const p = page(src.join("\n\n")),
        ids = children(p.note);
      mark(p, ids[10]);
      const desired = [
        ...Array.from({ length: k }, (_, i) => `N${i} brand new summary line ${i} for the quarterly plan`),
        ...src.map((s) => s + " v2"),
      ].join("\n\n");
      const outcome = protectedWrite(p, ids[10], src[10] + " v2", desired, destructive);
      if (outcome === "preserved") assert.deepEqual(children(p.note).slice(k), ids);
      console.log(`PASS review-eight shifted band k=${k} destructive=${destructive}: ${outcome}`);
      p.doc.destroy();
    }
  }
  for (const destructive of [false, true]) {
    const src = Array.from({ length: 10 }, (_, i) => `T${i} status for account ${i} renewal`);
    const p = page(src.join("\n\n")),
      ids = children(p.note);
    mark(p, ids[3], 0, 2);
    const desired = [
      ...src.map((s) => s + " v2"),
      ...Array.from({ length: 1700 }, (_, i) => `A${i} transcript line for account ${i % 50} renewal`),
    ].join("\n\n");
    const outcome = protectedWrite(p, ids[3], src[3] + " v2", desired, destructive);
    if (outcome === "preserved") assert.deepEqual(children(p.note).slice(0, 10), ids);
    console.log(`PASS review-eight bigAppend destructive=${destructive}: ${outcome}`);
    p.doc.destroy();
  }
  for (const [from, to] of [
    ["Budget approved by finance", "Pending legal review"],
    ["TBD", "Done"],
  ]) {
    const p = page(["Head", from, "Foot"].join("\n\n")),
      ids = children(p.note);
    const block = p.blocks.get(ids[1]);
    block.set("prop:textAlign", "center");
    block.set("prop:comments", { c9: true });
    editContent(session, docId, p.doc, [{ old_str: from, new_str: to }]);
    assert.deepEqual(children(p.note), ids);
    assert.equal(block.get("prop:textAlign"), "center");
    assert.deepEqual(block.get("prop:comments"), { c9: true });
    assert.equal(block.get("prop:text").toString(), to);
    p.doc.destroy();
  }
  for (const destructive of [false, true]) {
    const p = page("Summary unique\n\nTBD\n\nTBD\n\nTBD\n\nTail"),
      ids = children(p.note);
    mark(p, ids[1]);
    const outcome = protectedWrite(p, ids[1], "TBD", "TBD\n\nTBD\n\nTBD\n\nSummary unique\n\nTail", destructive);
    console.log(`PASS review-eight patienceMove destructive=${destructive}: ${outcome}`);
    p.doc.destroy();
  }
  for (const destructive of [false, true]) {
    const edits = 5001;
    const words = Array.from({ length: 2 * edits + 400 }, (_, i) => `w${i}`);
    const body = words.join(" ");
    const p = page(body + "\n\nTail"),
      id = children(p.note)[0];
    mark(p, id, body.indexOf(` w${edits} `) + 1, 4);
    const next = words.map((word, i) => (i % 2 === 0 && i !== edits ? word + "xy" : word)).join(" ");
    const outcome = protectedWrite(p, id, next, next + "\n\nTail", destructive, !destructive);
    console.log(`PASS review-eight textBound destructive=${destructive}: ${outcome}`);
    p.doc.destroy();
  }
  {
    const p = page("First native\n\nSecond native\n\nTail"),
      ids = children(p.note);
    p.blocks.get(ids[0]).set("prop:textAlign", "right");
    p.blocks.get(ids[1]).set("prop:comments", { c9: true });
    const warnings = replaceMarkdown(session, docId, p.doc, "Tail");
    assert.equal(warnings.filter((w) => w.code === "native_state_dropped").length, 2);
    assert.ok(warnings.some((w) => w.message.includes(ids[0]) && w.message.includes("prop:textAlign")));
    assert.ok(warnings.some((w) => w.message.includes(ids[1]) && w.message.includes("prop:comments")));
    assert.equal(read(p), "Tail");
    p.doc.destroy();
  }
  {
    const p = page("| A | B |\n| --- | --- |\n| one | two |\n| drop | last |");
    const id = children(p.note)[0],
      block = p.blocks.get(id);
    const [key, text] = [...block.entries()].find(
      ([, value]) => value instanceof Y.Text && value.toString() === "drop",
    );
    text.format(0, 4, { "comment-review8": true });
    const desired = "| A | B |\n| --- | --- |\n| one | two |";
    const warnings = replaceMarkdown(session, docId, p.doc, desired);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "native_state_dropped");
    assert.ok(warnings[0].message.includes(id) && warnings[0].message.includes("comment-review8"));
    assert.equal(read(p), desired);
    p.doc.destroy();
  }
  {
    const vocab =
      "the client asked about pricing renewal timeline budget owner meeting notes follow up quarter contract scope team review decision risk launch support plan agreed next steps call email send draft update".split(
        " ",
      );
    let seed = 7;
    const para = () => {
      let text = "";
      while (text.length < 2000) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        text += vocab[Math.floor((seed / 0x7fffffff) * vocab.length)] + " ";
      }
      return text.trim();
    };
    const p = page(Array.from({ length: 128 }, para).join("\n\n"));
    const desired = Array.from({ length: 128 }, para).join("\n\n");
    const started = performance.now();
    replaceMarkdown(session, docId, p.doc, desired);
    const elapsed = performance.now() - started;
    assert.equal(read(p), desired);
    assert.ok(elapsed < 3000, `128 x 2,000-character rewrite took ${elapsed.toFixed(1)} ms`);
    console.log(`PASS review-eight 128 x 2,000-character full rewrite: ${elapsed.toFixed(1)} ms`);
    p.doc.destroy();
  }
}

function reviewElevenRegressions() {
  const read = (p, s = session) => markdownOf(s, p.doc, docId).markdown;
  const childId = "c41d0000-1111-4222-8333-444455556666";
  const entryDoc = new Y.Doc();
  const entry = entryDoc.getMap("entry");
  entry.set("id", childId);
  entry.set("title", "[Draft] Q3 plan");
  entry.set("contractParent", { page_id: docId });
  const s = { ...session, pages: () => [entry] };
  const mention = `<mention-page url="${s.format({ kind: "page", docId: childId }).url}">\\[Draft\\] Q3 plan</mention-page>`;
  let cases = 0;
  const check = (name, run) => {
    run();
    cases++;
    console.log("PASS review11 " + name);
  };
  const atomic = (p, run, pattern) => {
    const before = Y.encodeStateAsUpdate(p.doc);
    assert.throws(run, pattern);
    assert.deepEqual(Y.encodeStateAsUpdate(p.doc), before);
  };
  check("copied protected card token retains its native block", () => {
    const p = page("Intro\n\nTail");
    const card = newBlock("affine:embed-linked-doc", { pageId: childId });
    attach(p.blocks, p.note, card);
    const id = card.get("sys:id");
    const before = read(p);
    assert.deepEqual(
      editContent(session, docId, p.doc, [
        {
          old_str: before,
          new_str: before.replace("Intro", "Intro edited").replace("Tail", "Tail edited"),
        },
      ]),
      [],
    );
    assert.equal(p.blocks.get(id), card);
    assert.equal(card.get("sys:flavour"), "affine:embed-linked-doc");
    assert(![...p.blocks.values()].some((b) => b.get("prop:text")?.toString().includes("unsupported")));
    const token = markdownOf(session, p.doc, docId).spans.get(id).markdown;
    atomic(
      p,
      () => editContent(session, docId, p.doc, [{ old_str: token.slice(0, -3), new_str: "changed" }]),
      new RegExp(id),
    );
    atomic(p, () => insertAfterSelection(session, docId, p.doc, token.slice(0, -3), "X"), new RegExp(id));
    atomic(p, () => replaceMarkdown(session, docId, p.doc, read(p) + "\n\n" + token), /Unsupported native tokens/);
    assert.throws(() => parseContractMarkdown(token, session), /Unsupported native tokens/);
    p.doc.destroy();
  });
  for (const mode of ["delete", "insert"])
    check("row ids and UI state follow content on " + mode, () => {
      const p = page("| H1 | H2 |\n| --- | --- |\n| a1 | b1 |\n| a2 | b2 |\n| a3 | b3 |");
      const table = [...p.blocks.values()].find((b) => b.get("sys:flavour") === "affine:table");
      const axes = (axis) =>
        [...table.keys()]
          .filter(
            (key) => key.startsWith("prop:" + axis + ".") && key.endsWith(axis === "rows" ? ".rowId" : ".columnId"),
          )
          .map((key) => table.get(key))
          .sort((a, b) =>
            String(table.get(`prop:${axis}.${a}.order`)).localeCompare(String(table.get(`prop:${axis}.${b}.order`))),
          );
      const rows = axes("rows"),
        cols = axes("columns");
      table.set(`prop:rows.${rows[2]}.backgroundColor`, "red");
      table.get(`prop:cells.${rows[2]}:${cols[0]}.text`).format(0, 2, { "comment-review11": true });
      const before = read(p);
      const desired =
        mode === "delete"
          ? before.replace("| a1 | b1 |\n", "")
          : before.replace("| a1 | b1 |", "| new | row |\n| a1 | b1 |");
      assert.deepEqual(replaceMarkdown(session, docId, p.doc, desired), []);
      assert(axes("rows").includes(rows[2]));
      assert.equal(table.get(`prop:rows.${rows[2]}.backgroundColor`), "red");
      const cell = table.get(`prop:cells.${rows[2]}:${cols[0]}.text`);
      assert.equal(cell.toString(), "a2");
      assert(cell.toDelta().some((delta) => delta.attributes?.["comment-review11"]));
      table.set(`prop:rows.${rows[2]}.backgroundColor`, "red");
      const warnings = replaceMarkdown(session, docId, p.doc, read(p).replace("| a2 | b2 |\n", ""));
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].code, "native_state_dropped");
      assert(warnings[0].message.includes("backgroundColor"));
      assert(!axes("rows").includes(rows[2]));
      p.doc.destroy();
    });
  check("column width follows its content", () => {
    const p = page("| H1 | H2 | H3 |\n| --- | --- | --- |\n| a | b | c |");
    const table = [...p.blocks.values()].find((b) => b.get("sys:flavour") === "affine:table");
    const ids = [...table.keys()]
      .filter((key) => key.endsWith(".columnId"))
      .map((key) => table.get(key))
      .sort((a, b) =>
        String(table.get(`prop:columns.${a}.order`)).localeCompare(String(table.get(`prop:columns.${b}.order`))),
      );
    table.set(`prop:columns.${ids[1]}.width`, 333);
    assert.deepEqual(replaceMarkdown(session, docId, p.doc, "| H2 | H3 |\n| --- | --- |\n| b | c |"), []);
    assert.equal(table.get(`prop:columns.${ids[1]}.width`), 333);
    assert(!table.has(`prop:columns.${ids[0]}.columnId`));
    const warnings = replaceMarkdown(session, docId, p.doc, "| H3 |\n| --- |\n| c |");
    assert.equal(warnings.length, 1);
    assert(warnings[0].message.includes("width"));
    p.doc.destroy();
  });
  check("image deletion plus divider is intended deletion", () => {
    const p = page("Intro\n\n![](https://example.com/image.png)\n\nTail");
    const image = [...p.blocks.values()].find((b) => b.get("sys:flavour") === "affine:image");
    image.set("prop:width", 300);
    const warnings = editContent(session, docId, p.doc, [{ old_str: read(p), new_str: "Intro\n\nTail\n\n---" }]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "native_state_dropped");
    assert(!p.blocks.has(image.get("sys:id")));
    p.doc.destroy();
  });
  check("database partial-token edits refuse atomically", () => {
    const p = page("Intro");
    const database = newBlock("affine:database", { title: new Y.Text("Inline table") });
    attach(p.blocks, p.note, database);
    const id = database.get("sys:id");
    atomic(
      p,
      () => editContent(session, docId, p.doc, [{ old_str: "Inline table", new_str: "Other table" }]),
      new RegExp(id),
    );
    p.doc.destroy();
  });
  check("UI numbered list order is represented by Markdown", () => {
    const p = page("1. First\n2. Second");
    children(p.note).forEach((id, i) => p.blocks.get(id).set("prop:order", i + 1));
    assert.deepEqual(replaceMarkdown(session, docId, p.doc, "1. Second\n2. First"), []);
    assert.equal(read(p), "1. Second\n2. First");
    p.doc.destroy();
  });
  check("trashed or reparented child links can be deleted", () => {
    for (const stale of ["trash", "parent"]) {
      const p = page(mention);
      p.blocks.get(children(p.note)[0]).set("prop:contractParentLink", childId);
      entry.set("trash", stale === "trash");
      entry.set("contractParent", { page_id: stale === "parent" ? "another-parent" : docId });
      assert.deepEqual(editContent(s, docId, p.doc, [{ old_str: read(p, s), new_str: "" }]), []);
      p.doc.destroy();
    }
    entry.set("trash", false);
    entry.set("contractParent", { page_id: docId });
  });
  check("child guards reject plain ids and plain links atomically", () => {
    const p = page(mention + "\n\nTail");
    for (const replacement of [`\`${childId}\``, `[Child](${s.format({ kind: "page", docId: childId }).url})`]) {
      atomic(
        p,
        () => editContent(s, docId, p.doc, [{ old_str: mention, new_str: replacement }]),
        /replace_content.*allow_deleting_content.*user_confirmed/,
      );
    }
    p.doc.destroy();
  });
  check("bracketed titles and current UI aliases render as mentions", () => {
    const p = page("Intro " + mention + "\n\nTail");
    assert.equal(read(p, s), "Intro " + mention + "\n\nTail");
    assert.deepEqual(editContent(s, docId, p.doc, [{ old_str: "Tail", new_str: "Tail edited" }]), []);
    assert(read(p, s).includes(mention));
    const text = p.blocks.get(children(p.note)[0]).get("prop:text");
    let at = 0;
    for (const delta of text.toDelta()) {
      if (delta.attributes?.reference)
        text.format(at, delta.insert.length, { reference: { ...delta.attributes.reference, title: "UI alias [new]" } });
      at += delta.insert.length;
    }
    assert(read(p, s).includes(">UI alias \\[new\\]</mention-page>"));
    p.doc.destroy();
  });
  check("collapsed toggle summary mentions survive unrelated edits", () => {
    const p = page(`<details><summary>${mention}</summary>\nBody\n</details>\n\nTail`);
    assert(read(p, s).includes(mention));
    assert.deepEqual(editContent(s, docId, p.doc, [{ old_str: "Tail", new_str: "Tail edited" }]), []);
    assert(read(p, s).includes(mention));
    atomic(p, () => replaceMarkdown(s, docId, p.doc, read(p, s).replace(mention, "Gone")), /child page/);
    p.doc.destroy();
  });
  check("stale generated markers do not protect unrelated text", () => {
    const p = page("Ordinary content");
    p.blocks.get(children(p.note)[0]).set("prop:contractParentLink", childId);
    assert.deepEqual(editContent(s, docId, p.doc, [{ old_str: read(p, s), new_str: "" }]), []);
    p.doc.destroy();
  });
  check("edgeless mentions do not block page edits", () => {
    const p = page("Tail");
    const note = newBlock("affine:note", { displayMode: "edgeless" });
    attach(p.blocks, p.blocks.get("root"), note);
    insertContractBlocks(s, p.blocks, note, parseContractMarkdown(mention, s));
    assert.deepEqual(editContent(s, docId, p.doc, [{ old_str: "Tail", new_str: "Tail edited" }]), []);
    p.doc.destroy();
  });
  check("in-place media source swaps reset old metadata and warn", () => {
    const p = page("![](https://example.com/old.png)");
    const image = [...p.blocks.values()].find((b) => b.get("sys:flavour") === "affine:image");
    image.set("prop:width", 300);
    image.set("prop:height", 200);
    image.set("prop:size", 225);
    const warnings = replaceMarkdown(session, docId, p.doc, "![](https://example.com/new.png)");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "native_state_dropped");
    assert.notEqual(image.get("prop:width"), 300);
    assert.notEqual(image.get("prop:size"), 225);
    p.doc.destroy();
    const file = page('<file src="https://example.com/old.pdf">old.pdf</file>');
    const attachment = [...file.blocks.values()].find((b) => b.get("sys:flavour") === "affine:attachment");
    attachment.set("prop:size", 45);
    attachment.set("prop:type", "application/pdf");
    assert.deepEqual(
      replaceMarkdown(session, docId, file.doc, '<file src="https://example.com/new.png">new.png</file>'),
      [],
    );
    assert.notEqual(attachment.get("prop:size"), 45);
    assert.notEqual(attachment.get("prop:type"), "application/pdf");
    file.doc.destroy();
  });
  entryDoc.destroy();
  console.log(`review11 regressions: ${cases} passed`);
}

async function reviewElevenDuplicateRegression() {
  const { ContractSession } = await import("../../dist/affine/contractSession.js");
  const { registerPageTools } = await import("../../dist/tools/contract/pages.js");
  const copyId = "a11f0000-1111-4222-8333-444455556666";
  const childId = "c41d0000-1111-4222-8333-444455556666";
  const mention = `<mention-page url="${session.format({ kind: "page", docId: childId }).url}">Child</mention-page>`;
  const source = page(mention),
    copy = page("");
  source.blocks.get(children(source.note)[0]).set("prop:contractParentLink", childId);
  const metadataDoc = new Y.Doc();
  const sourceEntry = metadataDoc.getMap("source"),
    childEntry = metadataDoc.getMap("child"),
    copyEntry = metadataDoc.getMap("copy");
  sourceEntry.set("id", docId);
  sourceEntry.set("title", "Source");
  childEntry.set("id", childId);
  childEntry.set("contractParent", { page_id: docId });
  copyEntry.set("id", copyId);
  const entries = new Map([
    [docId, sourceEntry],
    [childId, childEntry],
    [copyId, copyEntry],
  ]);
  const fake = {
    ...session,
    workspaceId: ws,
    writeAttempts: 0,
    meta: metadataDoc.getMap("meta"),
    pageRef: (id) => session.ref(id),
    entry: (id) => entries.get(id),
    pages: () => [...entries.values()],
    load: async (id) => (id === copyId ? copy : source),
    create: async () => ({ id: copyId, loaded: copy }),
    save: async () => {},
    saveMeta: async () => {},
    close: () => {},
  };
  let work;
  const handlers = {};
  registerPageTools({
    workspaceId: ws,
    gql: { getConnectionAuth: async () => ({ endpoint: "https://affine.example.com" }) },
    uploads: { resolve: (reference) => reference },
    tasks: {
      start: (_workspace, run) => {
        work = Promise.resolve().then(run);
        return { task_id: "duplicate11" };
      },
    },
    server: {
      registerTool: (name, _config, handler) => {
        handlers[name] = handler;
      },
    },
  });
  const original = ContractSession.open;
  ContractSession.open = async () => fake;
  try {
    const result = await handlers.affine_duplicate_page({ page_id: docId });
    assert(!result.isError, JSON.stringify(result));
    await work;
    assert([...source.blocks.values()].some((block) => block.has("prop:contractParentLink")));
    assert(![...copy.blocks.values()].some((block) => block.has("prop:contractParentLink")));
    const markdown = markdownOf(fake, copy.doc, copyId).markdown;
    assert(markdown.includes("<mention-page"));
    assert.deepEqual(editContent(fake, copyId, copy.doc, [{ old_str: markdown, new_str: "" }]), []);
    console.log("PASS review11 duplicate_page drops copied child-link markers and permits their deletion");
  } finally {
    ContractSession.open = original;
    source.doc.destroy();
    copy.doc.destroy();
    metadataDoc.destroy();
  }
}
await reviewElevenDuplicateRegression();
reviewElevenRegressions();
reviewEightRegressions();

reviewSevenRegressions();
