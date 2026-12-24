// AEK-415 units: Notion option colors, view column order, title promotion repair and Markdown fidelity.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { affineOptionColor, notionOptionColor } from "../../dist/contract/colors.js";
import { columnFromInput, columnsOf, schemaOf } from "../../dist/contract/schema.js";
import { optionsFor } from "../../dist/contract/properties.js";
import { orderViewColumns } from "../../dist/contract/views.js";
import { registerDatabaseTools } from "../../dist/tools/contract/databases.js";
import { ContractSession, newBlock, attach, ensureNote, textValue } from "../../dist/affine/contractSession.js";
import { ContractError } from "../../dist/contract/errors.js";
import { parseContractRef, formatContractRef } from "../../dist/contract/ids.js";
import { markdownOf, unsupportedMarkdownWarnings } from "../../dist/contract/markdown.js";
import { insertAfterSelection, replaceMarkdown } from "../../dist/contract/reconcile.js";
import { page, session as pageSession, docId as pageDocId } from "./fixture.mjs";

const ws = "59ac60e0-8e14-4eac-90e5-52d146f2afe5";
const tag = (name) => `var(--affine-tag-${name})`;
const invalidError = (e) => e.code === "validation_error";

// Spec 1: one color table for writes and reads.
{
  const expected = { default: "white", gray: "gray", brown: "gray", orange: "orange", yellow: "yellow", green: "green", blue: "blue", purple: "purple", pink: "pink", red: "red" };
  for (const [notion, affine] of Object.entries(expected)) {
    const mapped = affineOptionColor(notion);
    assert.equal(mapped.color, tag(affine), notion);
    assert.equal(mapped.fallback, notion === "brown" ? "gray" : undefined, notion);
    assert.equal(notionOptionColor(mapped.color), notion === "brown" ? "gray" : notion);
  }
  assert.deepEqual(affineOptionColor(tag("teal")), { color: tag("teal") });
  assert.equal(notionOptionColor(tag("teal")), tag("teal"));
  assert.equal(notionOptionColor(undefined), "default");
  for (const bad of ["chartreuse", "Blue", "", 3, null, "var(--affine-tag-)"])
    assert.throws(() => affineOptionColor(bad), invalidError, String(bad));

  const warnings = [];
  const area = columnFromInput(
    "Area",
    { type: "select", options: [{ name: "Door & offline", color: "brown" }, { name: "Team", color: "default" }, { name: "Idea" }, { name: "Live", color: tag("teal") }] },
    undefined,
    warnings,
  );
  assert.deepEqual(area.data.options.map((o) => o.color), [tag("gray"), tag("white"), tag("white"), tag("teal")]);
  assert.deepEqual(optionsFor(area).map((o) => o.color), ["gray", "default", "default", tag("teal")]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "color_fallback");
  for (const part of ["Area", "Door & offline", "brown", "gray"]) assert.ok(warnings[0].message.includes(part), part);
  assert.throws(
    () => columnFromInput("Stage", { type: "select", options: [{ name: "Idea", color: "chartreuse" }] }),
    invalidError,
  );
  // Updates keep option IDs by id or name, map new colors and keep stored colors when none is given.
  const [door, team, idea, live] = area.data.options;
  const updated = columnFromInput(
    "Area",
    { options: [{ id: door.id, name: "Door & offline", color: "orange" }, { name: "Team", color: "red" }, { name: "Idea" }, "Live"] },
    area,
  );
  assert.deepEqual(updated.data.options.map((o) => o.id), [door.id, team.id, idea.id, live.id]);
  assert.deepEqual(updated.data.options.map((o) => o.color), [tag("orange"), tag("red"), tag("white"), tag("teal")]);
  // A legacy stored color with no Notion name survives an update that gives no color.
  const legacy = { ...area, data: { options: [{ id: "x", value: "Rotated", color: tag("teal") }] } };
  assert.equal(columnFromInput("Area", { options: [{ id: "x", name: "Rotated" }] }, legacy).data.options[0].color, tag("teal"));
  console.log("PASS notion-fidelity: Notion color table, brown fallback warning, read-back, ID-keeping updates");
}

// Spec 2: view column order from a properties list.
{
  const columns = [
    columnFromInput("Name", { type: "title" }),
    columnFromInput("Area", { type: "select" }),
    columnFromInput("Notes", { type: "rich_text" }),
    columnFromInput("Media", { type: "rich_text" }),
  ];
  const [name, area, notes, media] = columns;
  assert.deepEqual(orderViewColumns(columns).map((c) => c.id), columns.map((c) => c.id));
  const ordered = orderViewColumns(columns, [{ property_id: "Media", visible: false }, { property_id: area.id }]);
  assert.deepEqual(ordered.map((c) => [c.id, c.hide]), [[media.id, true], [area.id, false], [name.id, false], [notes.id, false]]);
  const current = [{ id: notes.id, width: 412, hide: true, extra: 1 }, { id: name.id, width: 300, hide: false }];
  assert.deepEqual(orderViewColumns(columns, [{ property_id: notes.id, visible: true }], current)[0], { id: notes.id, width: 412, hide: false, extra: 1 });
  assert.equal(orderViewColumns(columns, [], current).find((c) => c.id === notes.id).hide, true);
  assert.throws(() => orderViewColumns(columns, [{ property_id: name.id, visible: false }]), invalidError);
  assert.throws(() => orderViewColumns(columns, [{ property_id: "No such property" }]), invalidError);
  assert.throws(() => orderViewColumns(columns, [{ property_id: area.id }, { property_id: "Area" }]), invalidError);
  const onlyTitle = orderViewColumns(columns, [area, notes, media].map((c) => ({ property_id: c.id, visible: false })));
  assert.deepEqual(onlyTitle.filter((c) => !c.hide).map((c) => c.id), [name.id]);
  console.log("PASS notion-fidelity: view column order, visibility, title not hideable, unknown and duplicate rejected");
}

// An in-memory workspace standing in for ContractSession: metadata entries plus loaded docs.
function workspace() {
  const metaDoc = new Y.Doc(),
    meta = metaDoc.getMap("meta"),
    list = new Y.Array(),
    docs = new Map(),
    saves = [];
  meta.set("pages", list);
  const s = {
    workspaceId: ws,
    meta,
    saves,
    writeAttempts: 0,
    ref: (id) => parseContractRef(id, ws),
    format: (ref) => formatContractRef(ref, ws, "https://affine.example.com"),
    pageRef: (id) => s.ref(id),
    pages: () => list.toArray(),
    entry(id) {
      const entry = list.toArray().find((p) => p.get("id") === id);
      if (!entry) throw new ContractError("object_not_found", `Page "${id}" not found.`);
      return entry;
    },
    async load(id) {
      s.entry(id);
      return docs.get(id);
    },
    async database(input) {
      const ref = s.ref(input),
        loaded = docs.get(ref.docId);
      return { ref, loaded, block: loaded.blocks.get(ref.blockId) };
    },
    async create(title, id = randomUUID()) {
      const doc = new Y.Doc(),
        blocks = doc.getMap("blocks"),
        root = newBlock("affine:page", { title: textValue(title) }, `root-${id}`);
      blocks.set(`root-${id}`, root);
      const entry = new Y.Map();
      list.push([entry]);
      entry.set("id", id);
      entry.set("title", title);
      docs.set(id, { doc, blocks });
      return { id, loaded: docs.get(id) };
    },
    async save(id) {
      saves.push(id);
    },
    close() {},
  };
  return s;
}
function tools(s) {
  const handlers = {};
  registerDatabaseTools({
    server: { registerTool: (name, _config, handler) => (handlers[name] = handler) },
    workspaceId: ws,
    uploads: { resolve: (v) => v },
  });
  const call = async (name, args) => {
    const previous = ContractSession.open;
    ContractSession.open = async () => s;
    try {
      const r = await handlers[name](args);
      return { isError: r.isError === true, payload: r.structuredContent ?? JSON.parse(r.content[0].text) };
    } finally {
      ContractSession.open = previous;
    }
  };
  return call;
}
const ok = (r) => {
  assert.equal(r.isError, false, JSON.stringify(r.payload));
  return r.payload;
};
const refused = (r) => {
  assert.equal(r.isError, true, JSON.stringify(r.payload));
  assert.equal(r.payload.code, "validation_error");
};

// Spec 1-3 through the tools: create_database, create_view, update_view.
{
  const s = workspace(),
    call = tools(s),
    host = await s.create("Host");
  ensureNote(host.loaded.blocks);
  const created = ok(
    await call("affine_create_database", {
      parent: { page_id: host.id },
      title: "Features",
      is_inline: true,
      properties: {
        Name: { type: "title" },
        Area: { type: "select", options: [{ name: "Door & offline", color: "brown" }, { name: "Events", color: "green" }] },
        Notes: { type: "rich_text" },
        Media: { type: "rich_text" },
      },
    }),
  );
  assert.deepEqual(Object.keys(created.properties), ["Name", "Area", "Notes", "Media"]);
  assert.deepEqual(created.properties.Area.options.map((o) => o.color), ["gray", "green"]);
  assert.deepEqual(created.warnings.map((w) => w.code), ["color_fallback"]);
  const block = (await s.database(created.database_id)).block,
    ids = Object.fromEntries(Object.entries(created.properties).map(([n, p]) => [n, p.id]));
  const views = () => block.get("prop:views").toArray().map((v) => v.toJSON());
  assert.equal(views()[0].name, "Default view");
  assert.equal(views()[0].header.titleColumn, ids.Name);
  assert.deepEqual(views()[0].columns.map((c) => c.id), Object.values(ids));
  refused(
    await call("affine_create_database", {
      parent: { page_id: host.id },
      title: "Bad",
      is_inline: true,
      properties: { Name: { type: "title" }, Stage: { type: "select", options: [{ name: "Idea", color: "chartreuse" }] } },
    }),
  );
  const named = ok(
    await call("affine_create_database", {
      parent: { page_id: host.id },
      title: "Named",
      is_inline: true,
      properties: { Name: { type: "title" }, Notes: { type: "rich_text" } },
      initial_view: { name: "Pipeline", type: "table", properties: [{ property_id: "Notes", visible: false }] },
    }),
  );
  const namedView = (await s.database(named.database_id)).block.get("prop:views").get(0).toJSON();
  assert.equal(namedView.name, "Pipeline");
  assert.deepEqual(namedView.columns.map((c) => [c.id, c.hide]), [[named.properties.Notes.id, true], [named.properties.Name.id, false]]);

  const view = ok(
    await call("affine_create_view", {
      database_id: created.database_id,
      data_source_id: created.data_source_id,
      name: "Reordered",
      type: "table",
      properties: [{ property_id: ids.Notes }, { property_id: ids.Name }, { property_id: ids.Area, visible: false }],
    }),
  );
  const reordered = () => views().find((v) => v.name === "Reordered" || v.name === "Renamed");
  assert.deepEqual(reordered().columns.map((c) => [c.id, c.hide]), [[ids.Notes, false], [ids.Name, false], [ids.Area, true], [ids.Media, false]]);
  assert.equal(reordered().header.titleColumn, ids.Name);
  const before = JSON.stringify(reordered());
  refused(await call("affine_update_view", { view_id: view.view_id, properties: [{ property_id: ids.Name, visible: false }] }));
  refused(await call("affine_update_view", { view_id: view.view_id, name: "X", properties: [{ property_id: "No such property" }] }));
  assert.equal(JSON.stringify(reordered()), before);
  ok(await call("affine_update_view", { view_id: view.view_id, name: "Renamed", properties: [{ property_id: ids.Media, visible: false }, { property_id: ids.Area }] }));
  assert.equal(reordered().name, "Renamed");
  assert.deepEqual(reordered().columns.map((c) => [c.id, c.hide]), [[ids.Media, true], [ids.Area, false], [ids.Name, false], [ids.Notes, false]]);
  ok(await call("affine_update_view", { view_id: view.view_id, properties: [ids.Area, ids.Notes, ids.Media].map((id) => ({ property_id: id, visible: false })) }));
  assert.deepEqual(reordered().columns.filter((c) => !c.hide).map((c) => c.id), [ids.Name]);
  console.log("PASS notion-fidelity: create_database colors, order, Default view and header; create_view and update_view order and visibility");
}

// Spec 4: a database the old tools built (rich-text Name, no title, Table View, rotated colors).
async function legacyDatabase(s) {
  const host = await s.create("Legacy host"),
    blocks = host.loaded.blocks,
    note = ensureNote(blocks);
  const columns = [
    { id: "name-col", name: "Name", type: "rich-text", data: {} },
    { id: "stage-col", name: "Stage", type: "select", data: { options: [{ id: "opt-idea", value: "Idea", color: tag("blue") }, { id: "opt-door", value: "Door & offline", color: tag("green") }] } },
  ];
  const view = { id: "legacy-view", name: "Table View", mode: "table", columns: columns.map((c) => ({ id: c.id, width: 200, hide: false })), header: { titleColumn: null, iconColumn: "type" } };
  const db = newBlock("affine:database", { title: textValue("Legacy"), columns, cells: {}, views: [view] }, "legacy-db");
  attach(blocks, note, db);
  const cells = db.get("prop:cells");
  const row = async (name, stage, link) => {
    const rowBlock = newBlock("affine:paragraph", { type: "text", text: textValue("") });
    const rowId = attach(blocks, db, rowBlock);
    let linked = null;
    if (link !== undefined) {
      linked = (await s.create(link)).id;
      rowBlock.get("prop:text").applyDelta([{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: linked } } }]);
    }
    const rowCells = new Y.Map();
    cells.set(rowId, rowCells);
    const nameCell = new Y.Map();
    rowCells.set("name-col", nameCell);
    nameCell.set("columnId", "name-col");
    nameCell.set("value", textValue(name));
    const stageCell = new Y.Map();
    rowCells.set("stage-col", stageCell);
    stageCell.set("columnId", "stage-col");
    stageCell.set("value", stage);
    return { rowId, linked };
  };
  return { id: `${host.id}:legacy-db`, docId: host.id, db, blocks, row };
}
const linkOf = (block) => block.get("prop:text").toDelta();
const snapshot = (db) => JSON.stringify(db.toJSON());
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  const pilot = await legacy.row("Sales analytics", "opt-idea", "\u200b"),
    unlinked = await legacy.row("Draft feature", "opt-door"),
    empty = await legacy.row("", "opt-idea"),
    differs = await legacy.row("Kept name", "opt-door", "Doc title differs");
  // Colors repair on a database that still has no title column.
  const colors = ok(
    await call("affine_update_data_source", {
      data_source_id: legacy.id,
      update_properties: { Stage: { options: [{ id: "opt-idea", name: "Idea", color: "orange" }, { name: "Door & offline", color: "brown" }] } },
    }),
  );
  assert.deepEqual(colors.properties.Stage.options.map((o) => [o.id, o.color]), [["opt-idea", "orange"], ["opt-door", "gray"]]);
  assert.ok(colors.warnings.some((w) => w.code === "color_fallback" && w.message.includes("Door & offline")));
  assert.deepEqual(columnsOf(legacy.db).find((c) => c.id === "stage-col").data.options.map((o) => o.color), [tag("orange"), tag("gray")]);
  // Guards: only rich_text, only without a title, no other type change; refused calls change nothing.
  const guarded = snapshot(legacy.db);
  refused(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Stage: { type: "title" } } }));
  refused(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "number" } } }));
  refused(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" }, Stage: { type: "title" } } }));
  assert.equal(snapshot(legacy.db), guarded);

  const repaired = ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }));
  assert.equal(repaired.data_source_id, legacy.id);
  assert.deepEqual(Object.entries(repaired.properties).map(([n, p]) => [n, p.id, p.type]), [["Name", "name-col", "title"], ["Stage", "stage-col", "select"]]);
  assert.deepEqual(repaired.properties.Stage.options.map((o) => o.id), ["opt-idea", "opt-door"]);
  assert.equal(legacy.db.get("prop:views").get(0).toJSON().header.titleColumn, "name-col");
  const rows = legacy.db.get("sys:children").toArray();
  assert.deepEqual(rows, [pilot.rowId, unlinked.rowId, empty.rowId, differs.rowId]);
  const docOf = (rowId) => legacy.blocks.get(rowId).get("prop:contractDocId");
  assert.equal(docOf(pilot.rowId), pilot.linked);
  assert.equal(docOf(differs.rowId), differs.linked);
  for (const rowId of rows) {
    const id = docOf(rowId);
    assert.deepEqual(linkOf(legacy.blocks.get(rowId)), [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: id } } }]);
    assert.deepEqual(s.entry(id).get("contractParent"), { data_source_id: legacy.id });
    assert.equal(s.entry(id).get("contractRowId"), rowId);
  }
  const titleOf = async (id) => [s.entry(id).get("title"), (await s.load(id)).blocks.get(`root-${id}`).get("prop:title").toString()];
  assert.deepEqual(await titleOf(pilot.linked), ["Sales analytics", "Sales analytics"]);
  assert.deepEqual(await titleOf(docOf(unlinked.rowId)), ["Draft feature", "Draft feature"]);
  assert.deepEqual(await titleOf(docOf(empty.rowId)), ["Untitled", "Untitled"]);
  assert.deepEqual(await titleOf(differs.linked), ["Doc title differs", "Doc title differs"]);
  assert.deepEqual(repaired.warnings.map((w) => w.code).sort(), ["row_title_defaulted", "row_title_kept"]);
  assert.ok(repaired.warnings.find((w) => w.code === "row_title_defaulted").message.includes(empty.rowId));
  assert.ok(repaired.warnings.find((w) => w.code === "row_title_kept").message.includes(differs.rowId));
  // Cell values stay where they were; the Name cell still holds the old text.
  assert.equal(legacy.db.get("prop:cells").get(unlinked.rowId).get("stage-col").get("value"), "opt-door");
  assert.equal(legacy.db.get("prop:cells").get(pilot.rowId).get("name-col").get("value").toString(), "Sales analytics");
  // The same call again changes nothing and warns about nothing.
  const once = snapshot(legacy.db),
    pages = s.pages().length;
  const again = ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }));
  assert.deepEqual(again.warnings, []);
  assert.equal(snapshot(legacy.db), once);
  assert.equal(s.pages().length, pages);
  refused(await call("affine_update_data_source", { data_source_id: legacy.id, add_properties: { Extra: { type: "title" } } }));
  console.log("PASS notion-fidelity: legacy repair promotes Name in place, keeps IDs, links rows to titled pages, warns, is idempotent; colors repair without a title");
}

// Spec 6: nested lists keep three levels and HTML blocks become html code blocks with one warning.
{
  const render = (markdown) => markdownOf(pageSession, page(markdown).doc, pageDocId).markdown;
  const nested = "- Level one\n  - Level two\n    - Level three";
  for (const input of [nested, "- Level one\n    - Level two\n        - Level three", "- Level one\n\t- Level two\n\t\t- Level three"])
    assert.equal(render(input), nested);
  for (const input of ["1. a\n   1. b\n      1. c", "- [ ] a\n  - [x] b\n    - [ ] c"]) assert.equal(render(input), input);
  const { blocks } = page(nested);
  const depth = (id, d = 0) => Math.max(d, ...blocks.get(id).get("sys:children").toArray().map((c) => depth(c, d + 1)));
  const first = [...blocks.values()].find((b) => b.get("prop:text")?.toString() === "Level one");
  assert.equal(depth(first.get("sys:id")), 2);

  const html = '<div class="note">Hello <b>world</b></div>';
  const kept = render(`Intro.\n\n${html}\n\nTail.`);
  assert.equal(kept, `Intro.\n\n\`\`\`html\n${html}\n\`\`\`\n\nTail.`);
  assert.equal(render(kept), kept);
  const [warning, ...rest] = unsupportedMarkdownWarnings(`Intro.\n\n${html}\n\nTail.`);
  assert.equal(rest.length, 0);
  assert.equal(warning.code, "unsupported_markdown");
  assert.ok(warning.message.includes("HTML block") && warning.message.includes(html));
  assert.equal(render("Para\n<div>x</div>"), "Para\n\n```html\n<div>x</div>\n```");
  assert.equal(render("<pre>\na\n\nb\n</pre>\nafter"), "```html\n<pre>\na\n\nb\n</pre>\n```\n\nafter");
  assert.equal(render("```js\nconst a = `<div>`;\n```"), "```js\nconst a = `<div>`;\n```");
  for (const none of ["<b>bold</b> text", "```\n<div>\n```", "\\<div>x\\</div>", "<details><summary>S</summary>\n\nBody\n\n</details>", "<!-- note -->", kept])
    assert.deepEqual(unsupportedMarkdownWarnings(none), [], none);
  assert.equal(render("<b>bold</b> text"), "\\<b\\>bold\\</b\\> text");
  // Page edits warn once and still apply.
  const target = page("Intro.");
  const replaced = replaceMarkdown(pageSession, pageDocId, target.doc, `Intro.\n\n${html}\n\nTail.`);
  assert.deepEqual(replaced.map((w) => w.code), ["unsupported_markdown"]);
  assert.equal(markdownOf(pageSession, target.doc, pageDocId).markdown, kept);
  const inserted = insertAfterSelection(pageSession, pageDocId, target.doc, "Tail.", `\n\n${html}`);
  assert.deepEqual(inserted.map((w) => w.code), ["unsupported_markdown"]);
  assert.equal(markdownOf(pageSession, target.doc, pageDocId).markdown, `${kept}\n\n\`\`\`html\n${html}\n\`\`\``);
  console.log("PASS notion-fidelity: three-level lists round-trip; HTML blocks kept as html code with one unsupported_markdown warning");
}
