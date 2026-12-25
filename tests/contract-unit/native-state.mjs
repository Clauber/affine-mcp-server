import assert from "node:assert/strict";
import * as Y from "yjs";
import { page, session, docId, ws } from "./fixture.mjs";
import { attach, children, newBlock, ContractSession } from "../../dist/affine/contractSession.js";
import { editContent, replaceMarkdown } from "../../dist/contract/reconcile.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { nativeBlockState } from "../../dist/contract/nativeState.js";
import { registerPageTools } from "../../dist/tools/contract/pages.js";

const read = (p) => markdownOf(session, p.doc, docId).markdown;
const uiOpen = (p) => {
  for (const block of p.blocks.values()) {
    const flavour = block.get("sys:flavour");
    if (flavour === "affine:paragraph") block.set("prop:collapsed", false);
    if (flavour === "affine:list") block.set("prop:order", null);
    if (flavour === "affine:code") block.set("prop:caption", "");
    if (!["affine:paragraph", "affine:list", "affine:code", "affine:table"].includes(flavour)) continue;
    block.set("prop:meta:createdAt", 1797705675279);
    block.set("prop:meta:createdBy", "edd92059-eae9-48d4-a926-46d5cc661e4c");
    block.set("prop:meta:updatedAt", 1797705675279);
    block.set("prop:meta:updatedBy", "edd92059-eae9-48d4-a926-46d5cc661e4c");
  }
};

const write = (p, desired, update) =>
  update
    ? editContent(session, docId, p.doc, [{ old_str: read(p), new_str: desired }])
    : replaceMarkdown(session, docId, p.doc, desired);

for (const update of [true, false]) {
  const initial = "Alpha para\n\nBeta para\n\n- item one\n- item two\n\nOmega para";
  for (const desired of [
    initial.replace("Beta para\n\n", ""),
    initial.replace("\n- item two", ""),
    initial.replace("\n\nOmega para", "\n- Omega para"),
  ]) {
    const p = page(initial);
    uiOpen(p);
    assert.deepEqual(write(p, desired, update), []);
    assert.equal(read(p), desired);
    p.doc.destroy();
  }
  for (const body of [
    "\u0060\u0060\u0060js\nlet x = 1\n\u0060\u0060\u0060",
    "![alt](https://example.com/a.png)",
    '<file src="https://example.com/a.pdf">a.pdf</file>',
    "<columns><column>Left</column><column>Right</column></columns>",
  ]) {
    const p = page("Intro\n\n" + body + "\n\nEnd");
    uiOpen(p);
    assert.deepEqual(write(p, "Intro\n\nEnd", update), []);
    assert.equal(read(p), "Intro\n\nEnd");
    p.doc.destroy();
  }
}
console.log("PASS native-state: 14 UI-opened deletion/conversion and contract-block deletion cases");

for (const extra of [{ title: "Custom alias" }, { params: { mode: "page", blockIds: ["blk-1"] } }]) {
  const p = page("Call @ on Monday");
  const text = p.blocks.get(children(p.note)[0]).get("prop:text");
  const reference = { type: "LinkedPage", pageId: docId, contractLabel: "Target", ...extra };
  text.delete(5, 1);
  text.insert(5, " ", { reference });
  const mention = read(p).match(/<mention-page[^>]*>[^<]*<\/mention-page>/)[0];
  editContent(session, docId, p.doc, [
    {
      old_str: read(p),
      new_str: "Email " + mention + " on Tuesday",
    },
  ]);
  assert.deepEqual(text.toDelta().find((delta) => delta.attributes?.reference)?.attributes.reference, reference);
  editContent(session, docId, p.doc, [
    { old_str: `>${extra.title ?? "Target"}</mention-page>`, new_str: ">Renamed</mention-page>" },
  ]);
  assert.deepEqual(text.toDelta().find((delta) => delta.attributes?.reference)?.attributes.reference, {
    ...reference,
    contractLabel: "Renamed",
    ...(Object.hasOwn(extra, "title") ? { title: "Renamed" } : {}),
  });
  const token = read(p).match(/<mention-page[^>]*>[^<]*<\/mention-page>/)[0];
  const warnings = editContent(session, docId, p.doc, [{ old_str: token, new_str: "someone" }]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "native_state_dropped");
  assert.ok(warnings[0].message.includes("reference"));
  assert.deepEqual(replaceMarkdown(session, docId, p.doc, ""), []);
  assert.equal(read(p), "");
  p.doc.destroy();
}
console.log("PASS native-state: mention title alias and block-link params survive edits on both sides");

for (const prefix of ["- ", "- [ ] "])
  for (const update of [true, false]) {
    const src = Array.from({ length: 200 }, (_, i) => "T" + i + " notes on client item " + i);
    const p = page(src.map((line) => prefix + line).join("\n"));
    const ids = children(p.note);
    const marked = p.blocks.get(ids[110]);
    marked.set("prop:comments", { "user-comment": true });
    marked.set("prop:textAlign", "center");
    const lines = src.map((line) => prefix + line + " v2");
    lines.splice(100, 0, ...Array.from({ length: 100 }, (_, i) => prefix + "N" + i + " brand new summary"));
    const desired = lines.join("\n");
    assert.deepEqual(write(p, desired, update), []);
    assert.deepEqual(children(p.note).slice(0, 100), ids.slice(0, 100));
    assert.deepEqual(children(p.note).slice(200), ids.slice(100));
    assert.equal(marked.get("prop:text").toString(), src[110] + " v2");
    assert.deepEqual(marked.get("prop:comments"), { "user-comment": true });
    assert.equal(marked.get("prop:textAlign"), "center");
    p.doc.destroy();
  }
console.log("PASS native-state: 200 bullet/todo IDs and comments survive 100 middle insertions in both commands");

for (const update of [true, false]) {
  const p = page("Keep\n\nAnnotated text\n\nTail");
  const id = children(p.note)[1];
  const block = p.blocks.get(id);
  block.set("prop:comments", { resolved: false });
  block.get("prop:text").format(0, 9, { "comment-resolved": false, underline: true });
  const warnings = write(p, "Keep\n\nTail", update);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "native_state_dropped");
  assert.ok(warnings[0].message.includes(id));
  assert.equal(read(p), "Keep\n\nTail");
  p.doc.destroy();
}
for (const prop of ["prop:comments", "prop:textAlign", "prop:customUiSetting"]) {
  const p = page("Keep\n\nAnnotated text\n\nTail");
  const id = children(p.note)[1];
  p.blocks.get(id).set(prop, prop.endsWith("comments") ? { c: true } : "center");
  const desired = "Keep\n\n- Annotated text\n\nTail";
  const snapshot = Y.encodeStateAsUpdate(p.doc);
  assert.throws(
    () => write(p, desired, true),
    (error) =>
      error.code === "validation_error" &&
      error.message.includes(id) &&
      error.message.includes(prop) &&
      error.message.includes("Edit around") &&
      !error.message.includes("Set allow_deleting_content"),
  );
  assert.deepEqual(Y.encodeStateAsUpdate(p.doc), snapshot);
  const warnings = replaceMarkdown(session, docId, p.doc, desired, true);
  assert.equal(warnings[0].code, "native_state_dropped");
  assert.equal(read(p), desired);
  p.doc.destroy();
}
console.log(
  "PASS native-state: intended comment deletion warns, state-losing recreation refuses atomically or warns with permission",
);

// The move handler uses the same public registration boundary as an MCP request.
const parent = page("Parent body");
const link = newBlock("affine:paragraph", { type: "text", text: new Y.Text(), contractParentLink: docId });
const linkId = attach(parent.blocks, parent.note, link);
link.get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: docId } });
link.set("prop:comments", { "user-comment": true });
const card = newBlock("affine:embed-linked-doc", { pageId: docId, caption: "User card" });
const cardId = attach(parent.blocks, parent.note, card);
const metadata = new Map([
  ["id", docId],
  ["contractParent", { page_id: "parent" }],
  ["contractParentLinkId", linkId],
]);
const handlers = {};
registerPageTools({
  workspaceId: ws,
  uploads: { resolve: (reference) => reference },
  server: {
    registerTool: (name, _config, handler) => {
      handlers[name] = handler;
    },
  },
});
const open = ContractSession.open;
ContractSession.open = async () => ({
  ...session,
  workspaceId: ws,
  writeAttempts: 0,
  pageRef: () => ({ kind: "page", docId }),
  entry: () => metadata,
  load: async () => parent,
  save: async () => {},
  saveMeta: async () => {},
  close: () => {},
});
try {
  const result = await handlers.affine_move_pages({ page_ids: [docId], new_parent: { workspace_id: ws } });
  assert.ok(!result.isError, JSON.stringify(result));
  const value = JSON.parse(result.content[0].text);
  assert.ok(value.warnings.some((warning) => warning.message.includes(linkId)));
  assert.ok(parent.blocks.has(linkId));
  assert.ok(parent.blocks.has(cardId));
  assert.deepEqual(link.get("prop:comments"), { "user-comment": true });
  assert.equal(nativeBlockState(link).length, 1);
} finally {
  ContractSession.open = open;
  parent.doc.destroy();
}
console.log("PASS native-state: move_pages keeps the user card and commented contract link and warns");

{
  const vocab =
    "the client asked about pricing renewal timeline budget owner meeting notes follow up quarter contract scope team review decision risk launch support plan agreed next steps call email send draft update".split(
      " ",
    );
  let seed = 7;
  const paragraph = () => {
    let text = "";
    while (text.length < 4000) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      text += vocab[Math.floor((seed / 0x7fffffff) * vocab.length)] + " ";
    }
    return text.trim();
  };
  const p = page(Array.from({ length: 128 }, paragraph).join("\n\n"));
  const desired = Array.from({ length: 128 }, paragraph).join("\n\n");
  const started = performance.now();
  replaceMarkdown(session, docId, p.doc, desired);
  const elapsed = performance.now() - started;
  assert.equal(read(p), desired);
  assert.ok(elapsed < 3000, `128 x 4,000-character replacement took ${elapsed.toFixed(1)} ms`);
  console.log(`PASS native-state: 128 x 4,000-character replacement took ${elapsed.toFixed(1)} ms`);
  p.doc.destroy();
}
{
  const cjk = (seed) =>
    Array.from({ length: 4000 }, (_, i) => String.fromCodePoint(0x4e00 + ((seed * 7919 + i * 104729) % 20000))).join(
      "",
    );
  const p = page(Array.from({ length: 128 }, (_, i) => cjk(i + 1)).join("\n\n"));
  const desired = Array.from({ length: 128 }, (_, i) => cjk(i + 1000)).join("\n\n");
  const started = performance.now();
  replaceMarkdown(session, docId, p.doc, desired);
  const elapsed = performance.now() - started;
  assert.equal(read(p), desired);
  assert.equal(children(p.note).length, 128);
  assert.ok(elapsed < 5000, `128 x 4,000-character CJK replacement took ${elapsed.toFixed(1)} ms`);
  console.log(`PASS native-state: 128 x 4,000-character CJK replacement took ${elapsed.toFixed(1)} ms`);
  p.doc.destroy();
}

let auditCases = 0;
const warned = (warnings, id, state) => {
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "native_state_dropped");
  assert.ok(warnings[0].message.includes(id), warnings[0].message);
  assert.ok(warnings[0].message.includes(state), warnings[0].message);
};
const blockAt = (p, index = 0) => p.blocks.get(children(p.note)[index]);
for (const [initial, desired, index, state] of [
  ["Approved\n\nApproved by legal.\n\nTail", "Approved by legal.\n\nTail", 0, "comment-audit"],
  ["- Follow up\n- Follow up\n- Other", "- Follow up\n- Other", 0, "comment-audit"],
  ["## Notes\n\nNote\n\nTail", "## Notes\n\nTail", 1, "textAlign"],
  ["Call client\n\n- Call client re: invoice\n\nTail", "- Call client re: invoice\n\nTail", 0, "comments"],
]) {
  const p = page(initial);
  for (const block of state === "comment-audit" ? [blockAt(p), blockAt(p, 1)] : [blockAt(p, index)]) {
    if (state === "textAlign") block.set("prop:textAlign", "center");
    else if (state === "comments") block.set("prop:comments", { c: true });
    else block.get("prop:text").format(0, block.get("prop:text").length, { "comment-audit": true });
  }
  const ids = children(p.note);
  const warnings = write(p, desired, true);
  assert.equal(read(p), desired);
  assert.equal(warnings.length, 1);
  const dropped = ids.find((id) => !p.blocks.has(id));
  warned(warnings, dropped, state);
  p.doc.destroy();
  auditCases++;
}
const otherDoc = "0b0f6f0e-1111-4222-8333-444455556666";
const mention = '<mention-page url="' + otherDoc + '">Other doc</mention-page>';
for (const [initial, desired, annotate, refuses] of [
  [
    "Call " + mention + " today",
    "- Call " + mention + " today",
    (b) => {
      const text = b.get("prop:text");
      let offset = 0;
      for (const d of text.toDelta()) {
        if (d.attributes?.reference)
          text.format(offset, 1, { reference: { ...d.attributes.reference, title: "Alias" } });
        offset += d.insert.length;
      }
    },
    true,
  ],
  ["Q3 | Q4", "| Quarter |\n| --- |\n| Q3 \\| Q4 |", (b) => b.get("prop:text").format(0, 2, { color: "red" }), false],
  ["line one\nline two", "- line one line two", (b) => b.set("prop:textAlign", "right"), true],
  [
    "Revenue grew 10% this quarter",
    "- Revenue grew 12% this quarter",
    (b) => b.get("prop:text").format(0, 7, { color: "red" }),
    false,
  ],
  [
    "SELECT * FROM users",
    "~~~sql\nSELECT * FROM users\n~~~",
    (b) => {
      b.get("prop:text").format(0, 6, { underline: true });
      b.set("prop:textAlign", "center");
    },
    true,
  ],
  ["A & B", "- A &amp; B", (b) => b.set("prop:textAlign", "center"), true],
]) {
  const p = page(initial + "\n\nTail");
  const block = blockAt(p),
    id = block.get("sys:id");
  annotate(block);
  const snapshot = Y.encodeStateAsUpdate(p.doc);
  if (refuses) {
    assert.throws(
      () => write(p, desired + "\n\nTail", true),
      (error) =>
        error.code === "validation_error" &&
        error.message.includes(id) &&
        error.message.includes("Edit around") &&
        !error.message.includes("Set allow_deleting_content"),
    );
    assert.deepEqual(Y.encodeStateAsUpdate(p.doc), snapshot);
    warned(replaceMarkdown(session, docId, p.doc, desired + "\n\nTail", true), id, "prop:");
  } else warned(write(p, desired + "\n\nTail", true), id, "color");
  p.doc.destroy();
  auditCases++;
}
// Two removed duplicates can consume only one new exact recreation.
{
  const p = page("Same\n\nSame\n\nTail");
  const ids = children(p.note).slice(0, 2);
  ids.forEach((id) => p.blocks.get(id).set("prop:textAlign", "center"));
  const snapshot = Y.encodeStateAsUpdate(p.doc);
  assert.throws(
    () => replaceMarkdown(session, docId, p.doc, "- Same\n\nTail"),
    (error) => error.code === "validation_error" && ids.filter((id) => error.message.includes(id)).length === 1,
  );
  assert.deepEqual(Y.encodeStateAsUpdate(p.doc), snapshot);
  const warnings = replaceMarkdown(session, docId, p.doc, "- Same\n\nTail", true);
  assert.equal(warnings.length, 2);
  ids.forEach((id) => assert.ok(warnings.some((w) => w.message.includes(id))));
  assert.equal(read(p), "- Same\n\nTail");
  p.doc.destroy();
  auditCases++;
}
for (const [initial, old, next, offset, length, attributes] of [
  ["Alpha Beta Gamma", "Beta ", "", 6, 4, { "comment-audit": true }],
  ["Alpha Beta Gamma", "Beta ", "", 6, 4, { underline: true }],
  ["Budget: 10k", "10k", "12k", 8, 3, { background: "yellow" }],
  ["TBD", "TBD", "Done", 0, 3, { "comment-audit": false }],
]) {
  const p = page(initial + "\n\nTail");
  const block = blockAt(p),
    id = block.get("sys:id"),
    text = block.get("prop:text");
  text.format(offset, length, attributes);
  warned(editContent(session, docId, p.doc, [{ old_str: old, new_str: next }]), id, Object.keys(attributes)[0]);
  assert.equal(children(p.note)[0], id);
  assert.equal(read(p), initial.replace(old, next) + "\n\nTail");
  p.doc.destroy();
  auditCases++;
}
for (const attributes of [{ "comment-audit": true }, { underline: true }]) {
  const p = page("| H1 | H2 |\n| --- | --- |\n| a1 | b1 |\n| a2 | b2 |");
  const table = blockAt(p),
    id = table.get("sys:id");
  const cell = [...table.values()].find((value) => value instanceof Y.Text && value.toString() === "a2");
  cell.format(0, 2, attributes);
  const snapshot = cell.toDelta();
  assert.deepEqual(editContent(session, docId, p.doc, [{ old_str: "| a1 | b1 |", new_str: "| a1 | x1 |" }]), []);
  assert.equal(children(p.note)[0], id);
  assert.deepEqual(cell.toDelta(), snapshot);
  assert.ok(read(p).includes("| a1 | x1 |"));
  p.doc.destroy();
  auditCases++;
}
for (const removed of ["row", "column"]) {
  const p = page("| A | B |\n| --- | --- |\n| one | two |\n| three | four |");
  const table = blockAt(p),
    id = table.get("sys:id");
  const keys = [...table.keys()];
  const rowIds = keys.filter((key) => /^prop:rows\..*\.rowId$/.test(key)).map((key) => table.get(key));
  const colIds = keys.filter((key) => /^prop:columns\..*\.columnId$/.test(key)).map((key) => table.get(key));
  const key =
    removed === "row" ? "prop:rows." + rowIds.at(-1) + ".backgroundColor" : "prop:columns." + colIds.at(-1) + ".width";
  table.set(key, removed === "row" ? "red" : 240);
  const desired = removed === "row" ? "| A | B |\n| --- | --- |\n| one | two |" : "| A |\n| --- |\n| one |\n| three |";
  warned(write(p, desired, true), id, key);
  assert.equal(read(p), desired);
  assert.equal(children(p.note)[0], id);
  assert.equal(table.has(key), false);
  p.doc.destroy();
  auditCases++;
}
{
  const p = page('![alt](file://blob1)\n\n<file src="file://blob2">a.pdf</file>\n\nTail');
  const image = blockAt(p),
    file = blockAt(p, 1);
  for (const [key, value] of Object.entries({
    width: 0,
    height: 0,
    size: 48211,
    index: "a0",
    xywh: "[0,0,0,0]",
    lockedBySelf: false,
    rotate: 0,
  }))
    image.set("prop:" + key, value);
  for (const [key, value] of Object.entries({
    size: 12345,
    type: "application/pdf",
    style: "horizontalThin",
    embed: false,
    index: "a0",
    xywh: "[0,0,0,0]",
    lockedBySelf: false,
    rotate: 0,
    footnoteIdentifier: null,
  }))
    file.set("prop:" + key, value);
  blockAt(p, 2).set("prop:comments", {});
  assert.deepEqual(nativeBlockState(image), []);
  assert.deepEqual(nativeBlockState(file), []);
  assert.deepEqual(nativeBlockState(blockAt(p, 2)), []);
  image.set("prop:width", 120);
  image.set("prop:height", 80);
  file.set("prop:caption", "UI caption");
  const desired = 'Tail\n\n<file src="file://blob2">a.pdf</file>\n\n![updated](file://blob1)';
  assert.deepEqual(write(p, desired, true), []);
  // The kept UI caption is the block's caption prop, which fetch now renders.
  assert.equal(read(p), desired.replace('<file src="file://blob2">', '<file src="file://blob2" caption="UI caption">'));
  assert.equal(blockAt(p, 1).get("prop:size"), 12345);
  assert.equal(blockAt(p, 1).get("prop:style"), "horizontalThin");
  assert.equal(blockAt(p, 1).get("prop:type"), "application/pdf");
  assert.equal(blockAt(p, 1).get("prop:caption"), "UI caption");
  assert.equal(blockAt(p, 2).get("prop:size"), 48211);
  assert.equal(blockAt(p, 2).get("prop:width"), 120);
  assert.equal(blockAt(p, 2).get("prop:height"), 80);
  assert.equal(blockAt(p, 2).get("prop:caption"), "updated");
  p.doc.destroy();
  auditCases++;
}
{
  const p = page("| Page | Note |\n| --- | --- |\n| " + mention + " | a |\n| x | b |");
  const before = read(p);
  assert.ok(before.includes(">Other doc</mention-page>"));
  assert.deepEqual(editContent(session, docId, p.doc, [{ old_str: "| x | b |", new_str: "| x | c |" }]), []);
  assert.ok(read(p).includes(">Other doc</mention-page>"));
  p.doc.destroy();
  auditCases++;
}
{
  const p = page("Parent body");
  const row = newBlock("affine:paragraph", { type: "text", text: new Y.Text("Row") });
  const rowId = attach(p.blocks, p.note, row);
  row.get("prop:text").format(0, 3, { underline: true });
  row.set("prop:textAlign", "right");
  const metadata = new Map([
    ["id", docId],
    ["contractParent", { data_source_id: "parent:db" }],
    ["contractRowId", rowId],
  ]);
  const cells = new Y.Map();
  p.doc.getMap("row-test").set("cells", cells);
  cells.set(rowId, { value: "retired" });
  const original = ContractSession.open;
  ContractSession.open = async () => ({
    ...session,
    workspaceId: ws,
    writeAttempts: 0,
    pageRef: () => ({ kind: "page", docId }),
    entry: () => metadata,
    load: async () => p,
    database: async () => ({ block: new Map([["prop:cells", cells]]) }),
    save: async () => {},
    saveMeta: async () => {},
    close: () => {},
    ref: (id) => (id === "parent:db" ? { kind: "block", docId: "parent", blockId: "db" } : session.ref(id)),
  });
  try {
    const result = await handlers.affine_move_pages({ page_ids: [docId], new_parent: { workspace_id: ws } });
    assert.ok(!result.isError, JSON.stringify(result));
    const value = JSON.parse(result.content[0].text);
    warned(value.warnings, rowId, "underline");
    assert.equal(p.blocks.has(rowId), false);
    assert.equal(cells.has(rowId), false);
  } finally {
    ContractSession.open = original;
    p.doc.destroy();
  }
  auditCases++;
}
{
  const p = page("Call " + mention + " today");
  const block = blockAt(p),
    id = block.get("sys:id"),
    text = block.get("prop:text");
  let offset = 0;
  for (const delta of text.toDelta()) {
    if (delta.attributes?.reference)
      text.format(offset, 1, {
        reference: { ...delta.attributes.reference, title: "Alias", params: { blockIds: ["target"] } },
      });
    offset += delta.insert.length;
  }
  const previous = read(p);
  const desired = previous.replace(otherDoc, docId);
  warned(write(p, desired, true), id, "reference");
  assert.equal(read(p), desired);
  assert.equal(text.toDelta().find((d) => d.attributes?.reference).attributes.reference.pageId, docId);
  p.doc.destroy();
  auditCases++;
}
{
  const p = page("| Page |\n| --- |\n| " + mention + " |");
  const table = blockAt(p);
  const cell = [...table.values()].find((v) => v instanceof Y.Text && v.toDelta().some((d) => d.attributes?.reference));
  cell.format(0, 1, { reference: { type: "LinkedPage", pageId: otherDoc } });
  session.pages = () => [
    new Map([
      ["id", otherDoc],
      ["title", "Native page title"],
    ]),
  ];
  try {
    assert.ok(read(p).includes(">Native page title</mention-page>"));
  } finally {
    delete session.pages;
    p.doc.destroy();
  }
  auditCases++;
}
for (const kind of ["database", "generated", "linked-child", "synced-child", "mention-child"]) {
  const p = page("Keep");
  session.pages = () => [
    new Map([
      ["id", otherDoc],
      ["contractParent", { page_id: docId }],
    ]),
  ];
  let block;
  if (kind === "database") block = newBlock("affine:database", { title: new Y.Text("Data") });
  else if (kind.endsWith("-child") && kind !== "mention-child")
    block = newBlock(kind === "linked-child" ? "affine:embed-linked-doc" : "affine:embed-synced-doc", {
      pageId: otherDoc,
    });
  else {
    block = newBlock("affine:paragraph", {
      type: "text",
      text: new Y.Text(),
      ...(kind === "generated" ? { contractParentLink: otherDoc } : {}),
    });
  }
  const id = attach(p.blocks, p.note, block);
  if (kind === "generated" || kind === "mention-child")
    block.get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: otherDoc } });
  const snapshot = Y.encodeStateAsUpdate(p.doc);
  try {
    for (const update of [true, false]) {
      assert.throws(
        () => write(p, "Keep", update),
        (error) => error.code === "validation_error",
      );
      assert.deepEqual(Y.encodeStateAsUpdate(p.doc), snapshot);
    }
    replaceMarkdown(session, docId, p.doc, "Keep", true);
    assert.equal(read(p), "Keep");
    assert.equal(p.blocks.has(id), false);
  } finally {
    delete session.pages;
    p.doc.destroy();
  }
  auditCases++;
}
console.log("PASS audit-nine deletion policy: " + auditCases + " cases");
