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
import { completePendingFiles, exportWarnings, repairVideos } from "../../dist/contract/attachments.js";
import { columnGroupKey, columnIndexKey, continuationKey, layoutPendingKey, pendingFile } from "../../dist/contract/keys.js";
import { findNote, isLayoutNote, isTextNote, pageEndNote, textNotes } from "../../dist/affine/contractSession.js";
import { nativeBlockState } from "../../dist/contract/nativeState.js";
import { layoutColumns } from "../../dist/contract/columns.js";
import { editContent } from "../../dist/contract/reconcile.js";
import { children } from "../../dist/affine/contractSession.js";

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
      if (s.failSave?.(id)) throw new Error(`socket closed while saving ${id}`);
      saves.push(id);
    },
    // Drops unsaved changes to a doc, as a reload from the server would.
    reload(id, state) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      docs.set(id, { doc, blocks: doc.getMap("blocks") });
      return docs.get(id);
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

  // Board views: AFFiNE 0.27.4 needs groupProperties, and group_by carries hide_empty and sort.
  const board = ok(
    await call("affine_create_view", {
      database_id: created.database_id,
      data_source_id: created.data_source_id,
      name: "Board",
      type: "board",
      group_by: { property: "Area", hide_empty: false, sort: "descending" },
    }),
  );
  const boardView = () => views().find((v) => v.id === s.ref(board.view_id).viewId);
  assert.deepEqual(boardView().groupProperties, []);
  assert.deepEqual(boardView().groupBy, { type: "groupBy", columnId: ids.Area, name: "select", sort: { desc: true }, hideEmpty: false });
  const fetched = ok(await call("affine_fetch_view", { view_id: board.view_id }));
  assert.deepEqual(fetched.group_by, { property: ids.Area, hide_empty: false, sort: "descending" });
  const plainBoard = ok(await call("affine_create_view", { database_id: created.database_id, data_source_id: created.data_source_id, name: "Plain board", type: "board", group_by: "Area" }));
  const plainView = views().find((v) => v.id === s.ref(plainBoard.view_id).viewId);
  assert.equal(plainView.groupBy.hideEmpty, true);
  assert.deepEqual(plainView.groupBy.sort, { desc: false });
  assert.deepEqual(views().find((v) => v.name === "Default view").groupProperties, []);
  for (const group_by of [{ property: "Area", hide_empty: "no" }, { property: "Area", sort: "up" }, { property: "Nope" }, ["Area"]])
    refused(await call("affine_create_view", { database_id: created.database_id, data_source_id: created.data_source_id, name: "Bad", type: "board", group_by }));
  // A board an older version wrote without groupProperties is repaired by any update_view.
  const rawBoard = block.get("prop:views").toArray().find((v) => v.get("id") === s.ref(plainBoard.view_id).viewId);
  rawBoard.delete("groupProperties");
  ok(await call("affine_update_view", { view_id: plainBoard.view_id, name: "Plain board" }));
  assert.deepEqual(rawBoard.get("groupProperties").toJSON(), []);
  ok(await call("affine_update_view", { view_id: plainBoard.view_id, group_by: { property: ids.Area, hide_empty: false } }));
  assert.equal(rawBoard.get("groupBy").get("hideEmpty"), false);
  console.log("PASS notion-fidelity: board views write groupProperties, hideEmpty and sort; old boards repaired by update_view");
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

// AEK-415 round 2: title promotion saves row pages before the host, so a retry after a failed host
// save reuses the pages the first run made instead of making duplicates.
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  const unlinked = await legacy.row("Draft feature", "opt-door"),
    empty = await legacy.row("", "opt-idea"),
    pilot = await legacy.row("Sales analytics", "opt-idea", "\u200b");
  const hostState = Y.encodeStateAsUpdate((await s.load(legacy.docId)).doc),
    before = s.pages().length;
  s.failSave = (id) => id === legacy.docId;
  await assert.rejects(
    call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }),
    /socket closed/,
  );
  const made = s.pages().length - before;
  assert.equal(made, 2, "the first run made pages for the two unlinked rows");
  s.failSave = undefined;
  const host = s.reload(legacy.docId, hostState);
  const repaired = ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }));
  assert.equal(s.pages().length - before, made, "the retry made no new pages");
  const docOf = (rowId) => host.blocks.get(rowId).get("prop:contractDocId");
  const rowPages = (rowId) => s.pages().filter((p) => p.get("contractRowId") === rowId && !p.get("trash"));
  for (const row of [unlinked, empty, pilot]) {
    assert.equal(rowPages(row.rowId).length, 1, row.rowId);
    assert.equal(docOf(row.rowId), rowPages(row.rowId)[0].get("id"));
  }
  assert.equal(docOf(pilot.rowId), pilot.linked);
  assert.equal(s.entry(docOf(unlinked.rowId)).get("title"), "Draft feature");
  assert.equal(s.entry(docOf(empty.rowId)).get("title"), "Untitled");
  assert.deepEqual(repaired.warnings.map((w) => w.code), ["row_title_defaulted"]);
  console.log("PASS notion-fidelity: title promotion retried after a failed host save reuses its row pages");
}

// AEK-415 pilot shape: zero-width LinkedPage row text and doc titles, no database title, and the
// stand-in "title" view entry the AFFiNE UI adds while no column is the title. One call repairs it all.
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  const rows = [await legacy.row("Sales analytics", "opt-idea", "\u200b"), await legacy.row("Door scanner", "opt-door", "\u200b")];
  for (const { rowId, linked } of rows) {
    const text = legacy.blocks.get(rowId).get("prop:text");
    text.delete(0, text.length);
    text.applyDelta([{ insert: "\u200b", attributes: { reference: { type: "LinkedPage", pageId: linked } } }]);
  }
  legacy.db.delete("prop:title");
  const view = legacy.db.get("prop:views").get(0),
    header = new Y.Map(),
    standIn = new Y.Map();
  header.set("titleColumn", null);
  header.set("iconColumn", null);
  view.set("header", header);
  view.get("columns").get(1).set("width", 333);
  view.get("columns").get(1).set("hide", true);
  const real = view.get("columns").toJSON();
  for (const [k, v] of Object.entries({ id: "title", width: 260, hide: false })) standIn.set(k, v);
  view.get("columns").push([standIn]);
  const repair = {
    data_source_id: legacy.id,
    title: "Product Bible: VibeGate features",
    update_properties: {
      Name: { type: "title" },
      Stage: { options: [{ id: "opt-idea", name: "Idea", color: "orange" }, { id: "opt-door", name: "Door & offline", color: "brown" }] },
    },
  };
  const repaired = ok(await call("affine_update_data_source", repair));
  assert.deepEqual(repaired.warnings.map((w) => w.code), ["color_fallback"], "zero-width titles count as blank: no row_title_kept");
  assert.equal(legacy.db.get("prop:title").toString(), "Product Bible: VibeGate features");
  assert.deepEqual(view.get("columns").toJSON(), real, "the stand-in entry is gone and the real entries keep order, width and visibility");
  assert.equal(view.get("header").get("titleColumn"), "name-col");
  assert.deepEqual(columnsOf(legacy.db).find((c) => c.id === "stage-col").data.options.map((o) => [o.id, o.color]), [["opt-idea", tag("orange")], ["opt-door", tag("gray")]]);
  for (const [i, { rowId, linked }] of rows.entries()) {
    const name = ["Sales analytics", "Door scanner"][i];
    assert.equal(legacy.blocks.get(rowId).get("prop:contractDocId"), linked);
    assert.deepEqual(linkOf(legacy.blocks.get(rowId)), [{ insert: "\u200b", attributes: { reference: { type: "LinkedPage", pageId: linked } } }]);
    assert.equal(s.entry(linked).get("title"), name);
    assert.equal((await s.load(linked)).blocks.get(`root-${linked}`).get("prop:title").toString(), name);
    assert.equal(legacy.db.get("prop:cells").get(rowId).get("name-col").get("value").toString(), name);
  }
  assert.deepEqual(legacy.db.get("sys:children").toArray(), rows.map((r) => r.rowId));
  // The same call again writes nothing at all.
  let writes = 0;
  legacy.db.doc.on("update", () => writes++);
  const pages = s.pages().length;
  const again = ok(await call("affine_update_data_source", repair));
  assert.deepEqual(again.warnings.map((w) => w.code), ["color_fallback"]);
  assert.equal(writes, 0, "a second repair writes no update to the host doc");
  assert.equal(s.pages().length, pages);
  console.log("PASS notion-fidelity: pilot shape repairs in one call (zero-width titles blank, database title, stand-in title entry dropped) and a rerun writes nothing");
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

// AEK-415 round 2: a quote, code block or paragraph inside a list item is a native child of the item.
{
  const render = (markdown) => markdownOf(pageSession, page(markdown).doc, pageDocId).markdown;
  const quotes = [1, 2, 3].map((n) => `${n}. Pain point ${n}\n\n   > "Review ${n}." Source: [review ${n}](https://example.com/r${n})`).join("\n");
  assert.equal(render(quotes), quotes);
  assert.equal(render(quotes.replace(/\n\n {3}>/g, "\n\t>")), quotes);
  const { blocks } = page(quotes);
  const lists = [...blocks.values()].filter((b) => b.get("sys:flavour") === "affine:list");
  assert.equal(lists.length, 3);
  for (const [index, list] of lists.entries()) {
    const [child, ...rest] = list.get("sys:children").toArray().map((id) => blocks.get(id));
    assert.equal(rest.length, 0);
    assert.equal(child.get("prop:type"), "quote");
    assert.ok(child.get("prop:text").toDelta().some((d) => d.attributes?.link === `https://example.com/r${index + 1}`));
  }
  const mixed = "- Run\n\n  ```sh\n  npm test\n  ```\n\n  Then read the output.\n- Next";
  assert.equal(render(mixed), mixed);
  // An edit inside the nested quote changes only that quote.
  const target = page(quotes);
  replaceMarkdown(pageSession, pageDocId, target.doc, quotes.replace('"Review 2."', '"Review two."'));
  assert.equal(markdownOf(pageSession, target.doc, pageDocId).markdown, quotes.replace('"Review 2."', '"Review two."'));
  console.log("PASS notion-fidelity: quotes, code and paragraphs inside list items are native children and round-trip");
}

// AEK-415 round 2: video attachments play inline, keep their caption and can be repaired in place.
{
  const render = (doc) => markdownOf(pageSession, doc, pageDocId).markdown;
  const blobs = { vid: { type: "video/mp4", size: 68755 }, doc: { type: "application/pdf", size: 900 }, huge: { type: "video/mp4", size: 0x80000001 } };
  const lookup = async (key) => blobs[key] ?? null;
  const caption = 'Demo "A" <b> & more';
  const markdown = `Intro\n\n<file src="file://vid" caption="${caption.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}">clip.mp4</file>\n\n<file src="file://doc">spec.pdf</file>\n\n<file src="file://huge">huge.mp4</file>`;
  const { doc, blocks } = page(markdown);
  const files = () => [...blocks.values()].filter((b) => b.get("sys:flavour") === "affine:attachment");
  assert.ok(files().every((b) => b.get("prop:" + pendingFile) === true));
  await completePendingFiles(blocks, lookup);
  const [video, pdf, huge] = files();
  assert.deepEqual([video.get("prop:type"), video.get("prop:size"), video.get("prop:embed"), video.get("prop:caption")], ["video/mp4", 68755, true, caption]);
  assert.deepEqual([pdf.get("prop:type"), pdf.get("prop:size"), pdf.has("prop:embed")], ["application/pdf", 900, false]);
  assert.equal(huge.has("prop:embed"), false);
  assert.ok(files().every((b) => !b.has("prop:" + pendingFile)));
  assert.equal(render(doc), markdown);
  assert.deepEqual(nativeBlockState(video), []);
  assert.deepEqual(exportWarnings(blocks).map((w) => w.code), ["ui_export_drops_attachments"]);
  // An edit elsewhere keeps the video block, its embed flag and its caption.
  replaceMarkdown(pageSession, pageDocId, doc, markdown.replace("Intro", "Intro edited"));
  assert.equal(files()[0], video);
  assert.equal(video.get("prop:embed"), true);
  assert.equal(render(doc), markdown.replace("Intro", "Intro edited"));

  // Repair: a migrated card with octet-stream type, size 0 and its caption in the next paragraph.
  const migrated = page(`<file src="file://vid">clip.mp4</file>\n\nCaption as a paragraph\n\n<file src="file://doc">spec.pdf</file>\n\nNot a caption`);
  for (const b of migrated.blocks.values()) b.delete("prop:" + pendingFile);
  const [card] = [...migrated.blocks.values()].filter((b) => b.get("sys:flavour") === "affine:attachment");
  const cardId = card.get("sys:id"),
    source = card.get("prop:sourceId");
  const fixed = await repairVideos(migrated.blocks, lookup, undefined, true);
  assert.deepEqual(fixed.repaired, [{ block_id: cardId, type: "video/mp4", size: 68755, embed: true, caption: "Caption as a paragraph" }]);
  assert.deepEqual(fixed.warnings, []);
  assert.equal(migrated.blocks.get(cardId), card);
  assert.equal(card.get("prop:sourceId"), source);
  assert.equal(render(migrated.doc), `<file src="file://vid" caption="Caption as a paragraph">clip.mp4</file>\n\n<file src="file://doc">spec.pdf</file>\n\nNot a caption`);
  const again = await repairVideos(migrated.blocks, lookup, undefined, true);
  assert.equal(again.repaired[0].caption, "Caption as a paragraph");
  assert.equal(render(migrated.doc), `<file src="file://vid" caption="Caption as a paragraph">clip.mp4</file>\n\n<file src="file://doc">spec.pdf</file>\n\nNot a caption`);
  const pdfId = [...migrated.blocks.values()].find((b) => b.get("prop:sourceId") === "doc").get("sys:id");
  assert.deepEqual((await repairVideos(migrated.blocks, lookup, [pdfId], true)).warnings.map((w) => w.code), ["not_a_video"]);
  const noMove = page(`<file src="file://vid">clip.mp4</file>\n\nStays a paragraph`);
  await repairVideos(noMove.blocks, lookup, undefined, false);
  assert.ok(render(noMove.doc).endsWith("\n\nStays a paragraph"));
  console.log("PASS notion-fidelity: video attachments get blob type and size, play inline, keep captions; repair_media fixes migrated cards in place");
}

// AEK-415 round 2: column groups split the text note so page mode reads in source order, and the notes
// are stacked without overlap for edgeless.
{
  const group = (n, tag) => `<columns>${Array.from({ length: n }, (_, i) => `<column>\n\n${tag} ${i + 1}\n\n</column>`).join("")}</columns>`;
  const markdown = `Before\n\n${group(3, "Three")}\n\nMiddle\n\n${group(6, "Six")}\n\nAfter`;
  const { doc, blocks } = page(markdown);
  const read = () => markdownOf(pageSession, doc, pageDocId).markdown;
  const root = blocks.get("root");
  const pageNotes = () => children(root).map((id) => blocks.get(id)).filter((b) => b.get("sys:flavour") === "affine:note");
  const shape = () =>
    pageNotes().map((note) =>
      note.get("prop:contractColumnGroup")
        ? `col${note.get("prop:contractColumnIndex") + 1}`
        : children(note).map((id) => blocks.get(id).get("prop:text")?.toString() || (blocks.get(id).get("prop:contractColumnAnchor") ? "@" : "?")).join("|"),
    );
  const warnings = layoutColumns(blocks);
  assert.deepEqual(warnings.map((w) => w.code), ["columns_stacked_in_page_mode", "columns_stacked_in_page_mode"]);
  assert.match(warnings[0].message, /Column group 1 has 3 columns \("Three 1", "Three 2", "Three 3"\).*page mode/);
  assert.match(warnings[1].message, /Column group 2 has 6 columns/);
  assert.deepEqual(shape(), ["Before|@", "col1", "col2", "col3", "Middle|@", "col1", "col2", "col3", "col4", "col5", "col6", "After"]);
  assert.equal(read(), markdown);
  const boxes = () => pageNotes().map((note) => JSON.parse(note.get("prop:xywh")));
  const overlap = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  boxes().forEach((a, i) => boxes().slice(i + 1).forEach((b) => assert.ok(!overlap(a, b), JSON.stringify([a, b]))));
  const six = pageNotes().filter((n) => children(n).length && blocks.get(children(n)[0]).get("prop:text")?.toString().startsWith("Six"));
  assert.equal(new Set(six.map((n) => JSON.parse(n.get("prop:xywh"))[1])).size, 1, "a group's columns share one row");
  assert.deepEqual(pageNotes().map((n) => n.get("prop:index")), [...pageNotes().map((n) => n.get("prop:index"))].sort());
  // Idempotent: a second pass changes nothing and warns about nothing.
  const state = JSON.stringify(doc.getMap("blocks").toJSON());
  assert.deepEqual(layoutColumns(blocks), []);
  assert.equal(JSON.stringify(doc.getMap("blocks").toJSON()), state);
  // Edits across the split notes: text in each note, a column, and a new paragraph after a group.
  assert.deepEqual(replaceMarkdown(pageSession, pageDocId, doc, read().replace("Middle", "Middle edited").replace("Six 4", "Six four")), []);
  assert.equal(read(), markdown.replace("Middle", "Middle edited").replace("Six 4", "Six four"));
  editContent(pageSession, pageDocId, doc, [{ old_str: "</columns>\n\nMiddle edited", new_str: "</columns>\n\nInserted\n\nMiddle edited" }]);
  assert.equal(read(), markdown.replace("Middle", "Inserted\n\nMiddle edited").replace("Six 4", "Six four"));
  assert.deepEqual(shape().slice(4, 5), ["Inserted|Middle edited|@"]);
  // A new group typed into the middle of the last text splits that note in place.
  const added = read().replace("\n\nAfter", `\n\nAfter\n\n${group(2, "Two")}\n\nTail`);
  const addWarnings = replaceMarkdown(pageSession, pageDocId, doc, added);
  assert.deepEqual(addWarnings.map((w) => w.code), ["columns_stacked_in_page_mode"]);
  assert.match(addWarnings[0].message, /Column group 3 has 2 columns/);
  assert.equal(read(), added);
  assert.deepEqual(shape().slice(-4), ["After|@", "col1", "col2", "Tail"]);
  // Removing a group merges its continuation back, so the text is one note again.
  const removed = read().replace(/\n\n<columns>(?:(?!<\/columns>)[\s\S])*Six[\s\S]*?<\/columns>/, "");
  replaceMarkdown(pageSession, pageDocId, doc, removed, true);
  assert.equal(read(), removed);
  assert.ok(shape().includes("Inserted|Middle edited|After|@"), JSON.stringify(shape()));
  console.log("PASS notion-fidelity: column groups split the text note, stack without overlap, survive edits, add and remove groups");
}

// AEK-415 round 3, audit 2: caption repair keeps a paragraph whose native block state a caption cannot hold.
{
  const lookup = async (key) => (key === "vid" ? { type: "video/mp4", size: 68755 } : null);
  const migrated = page(`<file src="file://vid">clip.mp4</file>\n\nCaption with comments`);
  for (const b of migrated.blocks.values()) b.delete("prop:" + pendingFile);
  const card = [...migrated.blocks.values()].find((b) => b.get("sys:flavour") === "affine:attachment");
  const paragraph = [...migrated.blocks.values()].find((b) => b.get("prop:text")?.toString() === "Caption with comments");
  const comments = new Y.Map();
  paragraph.set("prop:comments", comments);
  comments.set("comment-1", true);
  paragraph.set("prop:textAlign", "center");
  const fixed = await repairVideos(migrated.blocks, lookup, undefined, true);
  assert.deepEqual(fixed.repaired.map((r) => [r.block_id, r.embed, r.caption]), [[card.get("sys:id"), true, ""]]);
  assert.deepEqual(fixed.warnings.map((w) => w.code), ["native_state_preserved"]);
  for (const part of [paragraph.get("sys:id"), card.get("sys:id"), "prop:comments", "prop:textAlign"])
    assert.ok(fixed.warnings[0].message.includes(part), part);
  assert.equal(migrated.blocks.get(paragraph.get("sys:id")), paragraph);
  assert.deepEqual([paragraph.get("prop:comments").toJSON(), paragraph.get("prop:textAlign")], [{ "comment-1": true }, "center"]);
  assert.ok(children(migrated.note).includes(paragraph.get("sys:id")));
  console.log("PASS notion-fidelity: caption repair keeps a paragraph with comments or alignment and says why");
}

// AEK-415 round 3, audit 3: updating a board on the same property keeps hidden groups and manual card
// order; moving the grouping to another property starts them empty.
{
  const s = workspace(),
    call = tools(s),
    host = await s.create("Board host");
  ensureNote(host.loaded.blocks);
  const created = ok(
    await call("affine_create_database", {
      parent: { page_id: host.id },
      title: "Board",
      is_inline: true,
      properties: { Name: { type: "title" }, Stage: { type: "select", options: [{ name: "Open" }, { name: "Done" }] }, Area: { type: "select", options: [{ name: "Door" }] } },
    }),
  );
  const board = ok(await call("affine_create_view", { database_id: created.database_id, data_source_id: created.data_source_id, name: "Board", type: "board", group_by: "Stage" }));
  const view = (await s.database(created.database_id)).block.get("prop:views").toArray().find((v) => v.get("id") === s.ref(board.view_id).viewId);
  const open = created.properties.Stage.options[0].id,
    done = created.properties.Stage.options[1].id,
    entry = new Y.Map(),
    groups = new Y.Array();
  entry.set("key", open);
  entry.set("hide", true);
  entry.set("manuallyCardSort", Y.Array.from(["row-1"]));
  groups.push([entry]);
  view.set("groupProperties", groups);
  ok(await call("affine_update_view", { view_id: board.view_id, group_by: { property: "Stage", hide_empty: false, sort: "descending" } }));
  assert.deepEqual(view.get("groupProperties").toJSON(), [
    { key: "Ungroups", hide: false, manuallyCardSort: [] },
    { key: open, hide: true, manuallyCardSort: ["row-1"] },
    { key: done, hide: false, manuallyCardSort: [] },
  ]);
  assert.deepEqual(view.get("groupBy").toJSON(), { type: "groupBy", columnId: created.properties.Stage.id, name: "select", sort: { desc: true }, hideEmpty: false });
  ok(await call("affine_update_view", { view_id: board.view_id, name: "Renamed board" }));
  assert.equal(view.get("groupProperties").length, 3);
  ok(await call("affine_update_view", { view_id: board.view_id, group_by: "Area" }));
  assert.deepEqual(view.get("groupProperties").toJSON(), []);
  assert.equal(ok(await call("affine_fetch_view", { view_id: board.view_id })).group_by.property, created.properties.Area.id);
  console.log("PASS notion-fidelity: same-property group_by updates keep hidden groups and card order; regrouping resets them");
}

// AEK-415 round 3, review 11: a view an earlier version wrote keeps no stale contractGroupBy after update_view.
{
  const s = workspace(),
    call = tools(s),
    host = await s.create("Old view host");
  ensureNote(host.loaded.blocks);
  const created = ok(
    await call("affine_create_database", { parent: { page_id: host.id }, title: "Old", is_inline: true, properties: { Name: { type: "title" }, Stage: { type: "select" } } }),
  );
  const block = (await s.database(created.database_id)).block;
  const [view] = block.get("prop:views").toArray();
  view.set("contractGroupBy", "Stage");
  const viewId = s.format({ kind: "view", docId: s.ref(created.database_id).docId, blockId: s.ref(created.database_id).blockId, viewId: view.get("id") }).id;
  ok(await call("affine_update_view", { view_id: viewId, name: "Renamed" }));
  assert.equal(view.has("contractGroupBy"), false);
  assert.equal(view.get("name"), "Renamed");
  console.log("PASS notion-fidelity: update_view removes the contractGroupBy prop older versions wrote");
}

// AEK-415 round 3, audit 4: an additive update keeps the "title" stand-in of a database with no title;
// only promotion drops it.
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  await legacy.row("Sales analytics", "opt-idea");
  const view = legacy.db.get("prop:views").get(0),
    standIn = new Y.Map();
  for (const [k, v] of Object.entries({ id: "title", width: 413, hide: true })) standIn.set(k, v);
  view.get("columns").push([standIn]);
  const before = view.get("columns").toJSON();
  const added = ok(await call("affine_update_data_source", { data_source_id: legacy.id, add_properties: { Notes: { type: "rich_text" } } }));
  assert.deepEqual(added.warnings, []);
  const notes = { id: added.properties.Notes.id, width: 200, hide: false };
  assert.deepEqual(view.get("columns").toJSON(), [...before, notes]);
  ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Stage: { options: [{ id: "opt-idea", name: "Idea", color: "red" }] } } }));
  assert.deepEqual(view.get("columns").toJSON(), [...before, notes]);
  ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }));
  assert.deepEqual(view.get("columns").toJSON(), [...before.filter((c) => c.id !== "title"), notes]);
  console.log("PASS notion-fidelity: the native title stand-in survives additive updates and goes only on promotion");
}

// AEK-415 round 3, review 6: one text-note predicate in page order; append goes to the page end, and a
// page that ends in a column group gets the new text after the group.
{
  const doc = new Y.Doc(),
    blocks = doc.getMap("blocks"),
    root = newBlock("affine:page", {}, "root");
  blocks.set("root", root);
  const note = (id, props = {}) => newBlock("affine:note", { displayMode: "both", ...props }, id);
  // Y.Map iteration order puts the column and edgeless notes before the text notes.
  attach(blocks, root, note("column", { [columnGroupKey]: "g", [columnIndexKey]: 0 }));
  attach(blocks, root, note("edgeless", { displayMode: "edgeless" }), 0);
  attach(blocks, root, note("before"), 1);
  attach(blocks, root, note("after", { [continuationKey]: "g" }));
  assert.deepEqual(children(root), ["edgeless", "before", "column", "after"]);
  assert.deepEqual(textNotes(blocks).map((n) => n.get("sys:id")), ["before", "after"]);
  assert.equal(findNote(blocks).get("sys:id"), "before");
  assert.equal(ensureNote(blocks).get("sys:id"), "before");
  assert.equal(pageEndNote(blocks).get("sys:id"), "after");
  assert.deepEqual(children(root).filter((id) => isLayoutNote(blocks.get(id))), ["column", "after"]);
  assert.deepEqual(children(root).filter((id) => isTextNote(blocks.get(id))), ["before", "after"]);

  const columnPage = page("Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>");
  layoutColumns(columnPage.blocks);
  attach(columnPage.blocks, pageEndNote(columnPage.blocks), newBlock("affine:paragraph", { type: "text", text: textValue("Tail") }));
  layoutColumns(columnPage.blocks);
  const order = children(columnPage.blocks.get("root")).map((id) => columnPage.blocks.get(id)).map((n) =>
    n.get("prop:" + columnGroupKey) ? "col" : children(n).map((id) => columnPage.blocks.get(id).get("prop:text")?.toString() || "@").join("|"),
  );
  assert.deepEqual(order, ["Before|@", "col", "col", "Tail"]);
  assert.match(markdownOf(pageSession, columnPage.doc, pageDocId).markdown, /<\/columns>\n\nTail$/);
  console.log("PASS notion-fidelity: text notes in page order for find, ensure and page-end; appended text follows a closing column group");
}

// AEK-415 round 3, review 7: a new column group is marked pending until layout places it; moving a
// placed column to y = 0 is not a new group.
{
  const { blocks } = page("Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter");
  const columnNotes = () => [...blocks.values()].filter((b) => b.get("prop:" + columnGroupKey));
  assert.ok(columnNotes().every((n) => n.get("prop:" + layoutPendingKey) === true));
  assert.ok(columnNotes().every((n) => !nativeBlockState(n).some((s) => s.includes(layoutPendingKey))));
  assert.deepEqual(layoutColumns(blocks).map((w) => w.code), ["columns_stacked_in_page_mode"]);
  assert.ok(columnNotes().every((n) => !n.has("prop:" + layoutPendingKey)));
  const [left] = columnNotes();
  left.set("prop:xywh", JSON.stringify([0, 0, 400, 100]));
  assert.deepEqual(layoutColumns(blocks), []);
  assert.notEqual(JSON.parse(left.get("prop:xywh"))[1], 0);
  console.log("PASS notion-fidelity: column layout tracks new groups with a bookkeeping flag, not y = 0");
}

// AEK-415 round 3, review 9: one row_title_defaulted per empty row, naming the title the page really has.
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  const blank = await legacy.row("", "opt-idea"),
    renamed = await legacy.row("", "opt-door");
  const promote = { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } };
  const hostState = Y.encodeStateAsUpdate((await s.load(legacy.docId)).doc);
  s.failSave = (id) => id === legacy.docId;
  await assert.rejects(call("affine_update_data_source", promote), /socket closed/);
  s.failSave = undefined;
  // Between the runs, one adopted page lost its title and the user renamed the other.
  const pageOf = (rowId) => s.pages().find((p) => p.get("contractRowId") === rowId);
  pageOf(blank.rowId).set("title", "");
  pageOf(renamed.rowId).set("title", "Renamed by user");
  s.reload(legacy.docId, hostState);
  const defaulted = ok(await call("affine_update_data_source", promote)).warnings.filter((w) => w.code === "row_title_defaulted");
  assert.equal(defaulted.length, 2, JSON.stringify(defaulted));
  assert.ok(defaulted.find((w) => w.message.includes(blank.rowId)).message.includes('titled "Untitled"'));
  assert.ok(defaulted.find((w) => w.message.includes(renamed.rowId)).message.includes('titled "Renamed by user"'));
  assert.deepEqual([pageOf(blank.rowId).get("title"), pageOf(renamed.rowId).get("title")], ["Untitled", "Renamed by user"]);
  console.log("PASS notion-fidelity: an empty row name warns once, with the page's actual title");
}

// AEK-415 round 3, review 10: a file whose blob cannot be read on save says it will not play inline.
{
  const { blocks } = page(`<file src="file://gone">clip.mp4</file>`);
  const file = [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:attachment");
  const warnings = await completePendingFiles(blocks, async () => null);
  assert.deepEqual(warnings.map((w) => w.code), ["file_not_found"]);
  for (const part of [file.get("sys:id"), "clip.mp4", "will not play inline"]) assert.ok(warnings[0].message.includes(part), part);
  assert.ok(!file.has("prop:" + pendingFile) && !file.has("prop:embed"));
  assert.deepEqual(await completePendingFiles(page(`<file src="file://vid">clip.mp4</file>`).blocks, async () => ({ type: "video/mp4", size: 9 })), []);
  // The contract tools add warnings from saves to the result.
  const s = workspace(),
    call = tools(s),
    host = await s.create("Host");
  ensureNote(host.loaded.blocks);
  s.warnings = [warnings[0]];
  const created = ok(await call("affine_create_database", { parent: { page_id: host.id }, title: "T", is_inline: true, properties: { Name: { type: "title" } } }));
  assert.deepEqual(created.warnings.map((w) => w.code), ["file_not_found"]);
  console.log("PASS notion-fidelity: unreadable blobs on save return file_not_found, and tools report save warnings");
}

// AEK-415 round 3, audit 1 (contract path): a heading inside a list item is a native child and round-trips.
{
  const render = (markdown) => markdownOf(pageSession, page(markdown).doc, pageDocId).markdown;
  for (const markdown of ["- Parent\n\n  ## Child heading\n\n  After\n- Next", "1. One\n\n   ### Three\n2. Two"]) assert.equal(render(markdown), markdown);
  const { blocks } = page("- Parent\n\n  ## Child heading");
  const item = [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:list");
  assert.deepEqual(children(item).map((id) => [blocks.get(id).get("prop:type"), blocks.get(id).get("prop:text").toString()]), [["h2", "Child heading"]]);
  console.log("PASS notion-fidelity: headings inside list items are native children through the contract tools");
}

// AEK-415 round 4, audit 2 finding 4: update_view keeps the title stand-in, in its place, until promotion.
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  await legacy.row("Sales analytics", "opt-idea");
  const view = legacy.db.get("prop:views").get(0),
    standIn = new Y.Map();
  for (const [k, v] of Object.entries({ id: "title", width: 413, hide: true })) standIn.set(k, v);
  view.get("columns").insert(1, [standIn]);
  const viewId = s.format({ kind: "view", docId: legacy.docId, blockId: "legacy-db", viewId: "legacy-view" }).id;
  ok(await call("affine_update_view", { view_id: viewId, properties: [{ property_id: "Stage", visible: false }] }));
  assert.deepEqual(view.get("columns").toJSON(), [
    { id: "stage-col", width: 200, hide: true },
    { id: "title", width: 413, hide: true },
    { id: "name-col", width: 200, hide: false },
  ]);
  ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }));
  ok(await call("affine_update_view", { view_id: viewId, properties: [{ property_id: "Stage", visible: true }] }));
  assert.deepEqual(view.get("columns").toJSON().map((c) => c.id), ["stage-col", "name-col"], "promotion alone removes it");
  console.log("PASS notion-fidelity: update_view keeps the native title stand-in of a database with no title");
}

// AEK-415 round 4, audit 2 finding 2: promotion keeps row-text formatting and comments on the link,
// or names what it could not keep.
{
  const s = workspace(),
    call = tools(s),
    legacy = await legacyDatabase(s);
  const whole = await legacy.row("Migration name", "opt-idea"),
    mixed = await legacy.row("Mixed name", "opt-idea");
  legacy.blocks.get(whole.rowId).get("prop:text").insert(0, "Migration name", { underline: true, background: "yellow", "comment-audit": true });
  const text = legacy.blocks.get(mixed.rowId).get("prop:text");
  text.insert(0, "Mixed ");
  text.insert(6, "name", { underline: true });
  const promoted = ok(await call("affine_update_data_source", { data_source_id: legacy.id, update_properties: { Name: { type: "title" } } }));
  const [link] = legacy.blocks.get(whole.rowId).get("prop:text").toDelta();
  assert.deepEqual(link.attributes, {
    underline: true,
    background: "yellow",
    "comment-audit": true,
    reference: { type: "LinkedPage", pageId: legacy.blocks.get(whole.rowId).get("prop:contractDocId") },
  });
  const dropped = promoted.warnings.filter((w) => w.code === "native_state_dropped");
  assert.equal(dropped.length, 1, JSON.stringify(promoted.warnings));
  assert.match(dropped[0].message, new RegExp(`^Row ${mixed.rowId} text lost text attribute underline when it became the link`));
  console.log("PASS notion-fidelity: title promotion carries row-text annotations to the link or warns native_state_dropped");
}

// AEK-415 round 4, audit 2 finding 3: removing a column group keeps a continuation note that has its own comments.
{
  const { doc, blocks } = page("Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter");
  layoutColumns(blocks);
  const note = [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:note" && b.get("prop:" + continuationKey)),
    noteId = note.get("sys:id"),
    after = children(note);
  note.set("prop:comments", { review: "Retain this note comment" });
  const markdown = markdownOf(pageSession, doc, pageDocId).markdown;
  const warnings = replaceMarkdown(pageSession, pageDocId, doc, markdown.replace(/<columns>[\s\S]*<\/columns>\n\n/, ""));
  assert.equal(blocks.get(noteId)?.get("prop:comments")?.review, "Retain this note comment");
  assert.equal(blocks.get(noteId).get("prop:" + continuationKey), undefined, "it is an ordinary text note now");
  assert.deepEqual(children(blocks.get(noteId)), after);
  assert.deepEqual(warnings.filter((w) => w.code === "native_state_preserved").map((w) => w.message), [
    `Note "${noteId}" stays a separate text note after its column group was removed, because it carries property prop:comments.`,
  ]);
  assert.equal(markdownOf(pageSession, doc, pageDocId).markdown, "Before\n\nAfter");
  // Without its own state the continuation still merges into the note before it.
  const plain = page("Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter");
  layoutColumns(plain.blocks);
  replaceMarkdown(pageSession, pageDocId, plain.doc, markdownOf(pageSession, plain.doc, pageDocId).markdown.replace(/<columns>[\s\S]*<\/columns>\n\n/, ""));
  assert.equal(children(plain.blocks.get("root")).filter((id) => plain.blocks.get(id).get("sys:flavour") === "affine:note").length, 1);
  console.log("PASS notion-fidelity: column removal keeps continuation-note comments");
}
