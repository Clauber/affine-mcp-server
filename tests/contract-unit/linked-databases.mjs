import assert from "node:assert/strict";
import * as Y from "yjs";
import { columnFromInput, columnsOf, yValue } from "../../dist/contract/schema.js";
import { encodeProperty, decodeProperty, propertyCodecs } from "../../dist/contract/properties.js";
import { setCell, readCell } from "../../dist/contract/database.js";
import { compileFilter, decodeNativeFilter, compileSorts, decodeNativeSorts } from "../../dist/contract/filters.js";
import { buildView, viewResult } from "../../dist/contract/views.js";
import {
  normalizeSourceId,
  recordSourceId,
  readSourceIdMap,
  resolveRelationTarget,
  repairDatabaseRelations,
  databaseSourceIdSummary,
} from "../../dist/contract/relations.js";
import { parseContractRef, formatContractRef } from "../../dist/contract/ids.js";
import { newBlock, attach, ensureNote, textValue } from "../../dist/affine/contractSession.js";
import { makeWorkspacePageEntry } from "../../dist/affine/metadata.js";

const ws = "59ac60e0-8e14-4eac-90e5-52d146f2afe5";

function fakeSession() {
  const metaDoc = new Y.Doc();
  const meta = metaDoc.getMap("meta");
  const pages = new Y.Array();
  meta.set("pages", pages);
  const loaded = new Map();
  const session = {
    workspaceId: ws,
    meta,
    loaded,
    ref: (id) => parseContractRef(id, ws),
    format: (ref) => formatContractRef(ref, ws, "https://affine.example.com"),
    pages: () => pages.toArray(),
    entry(docId) {
      const p = pages.toArray().find((x) => x.get("id") === docId);
      if (!p) throw new Error(`missing page ${docId}`);
      return p;
    },
    addPage(docId, title, doc) {
      const d = doc ?? new Y.Doc();
      const blocks = d.getMap("blocks");
      if (!blocks.size) {
        const page = newBlock("affine:page", { title: textValue(title) }, "page-" + docId);
        blocks.set("page-" + docId, page);
        attach(blocks, page, newBlock("affine:note", { displayMode: "doc" }, "note-" + docId));
      }
      loaded.set(docId, { doc: d, blocks });
      pages.push([makeWorkspacePageEntry(docId, title)]);
      return { doc: d, blocks };
    },
    async load(docId) {
      return loaded.get(docId);
    },
    async create(title) {
      const id = `created-${Math.random().toString(36).slice(2, 10)}`;
      return { id, loaded: session.addPage(id, title) };
    },
    async database(input) {
      const ref = session.ref(input);
      const l = loaded.get(ref.docId);
      return { ref, loaded: l, block: l.blocks.get(ref.blockId) };
    },
    async save() {},
    async saveMeta() {},
  };
  return { session, metaDoc };
}

// 1. normalizeSourceId
assert.equal(
  normalizeSourceId("43ef445b91ce813bb292e0e0be66a4c4"),
  "43ef445b-91ce-813b-b292-e0e0be66a4c4",
);
assert.equal(
  normalizeSourceId("https://app.notion.com/p/43ef445b91ce813bb292e0e0be66a4c4"),
  "43ef445b-91ce-813b-b292-e0e0be66a4c4",
);
assert.equal(
  normalizeSourceId("https://www.notion.so/Persona-Library-43ef445b91ce813bb292e0e0be66a4c4"),
  "43ef445b-91ce-813b-b292-e0e0be66a4c4",
);
assert.throws(() => normalizeSourceId("   "), (e) => e.code === "validation_error");

// 2. Relation creation warning, ordered links with ", " separator, missing target warning + ID-preserving repair
{
  const { session, metaDoc } = fakeSession();
  const hostId = "11111111-1111-4111-8111-111111111111";
  const evA = "22222222-2222-4222-8222-222222222222";
  const evB = "33333333-3333-4333-8333-333333333333";
  const evX = "44444444-4444-4444-8444-444444444444";
  const personaDoc = "55555555-5555-4555-8555-555555555555";
  const srcA = "aaaaaaaa111122223333444444444444";
  const srcB = "bbbbbbbb111122223333444444444444";
  const srcX = "cccccccc111122223333444444444444";
  const srcPersona = "dddddddd111122223333444444444444";

  const host = session.addPage(hostId, "Hub");
  session.addPage(evA, "Evidence A");
  session.addPage(evB, "Evidence B");
  session.addPage(personaDoc, "Persona 1");
  recordSourceId(session, srcA, evA);
  recordSourceId(session, srcB, evB);
  recordSourceId(session, srcPersona, personaDoc);

  const colWarnings = [];
  const titleCol = columnFromInput("Persona", { type: "title" }, undefined, colWarnings);
  const relCol = columnFromInput(
    "Research Evidence",
    { type: "relation", relation: { data_source_id: `${hostId}:ev-db` } },
    undefined,
    colWarnings,
  );
  assert.ok(colWarnings.some((w) => w.code === "relation_not_native"), "create relation column must warn relation_not_native");

  const dbBlock = newBlock("affine:database", {
    title: textValue("Persona Library"),
    columns: [titleCol, relCol],
    cells: {},
    views: [],
  }, "persona-db");
  attach(host.blocks, ensureNote(host.blocks), dbBlock);
  const row = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "row-1");
  row.set("prop:contractDocId", personaDoc);
  attach(host.blocks, dbBlock, row);

  const rowWarnings = [];
  const encoded = encodeProperty(
    [{ source_id: srcB }, { source_id: srcX }, { source_id: srcA }],
    relCol,
    {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: rowWarnings,
      isMigrationWrite: true,
    },
  );
  assert.ok(rowWarnings.some((w) => w.code === "relation_target_missing" && w.message.includes(normalizeSourceId(srcX))));
  assert.ok(rowWarnings.some((w) => w.code === "relation_not_native"));

  const cells = dbBlock.get("prop:cells");
  setCell(cells, "row-1", relCol, encoded);
  const rawCellText = cells.get("row-1").get(relCol.id).get("value");
  assert.deepEqual(
    rawCellText.toDelta(),
    [
      { insert: " ", attributes: { reference: { type: "LinkedPage", pageId: evB } } },
      { insert: ", " },
      { insert: " ", attributes: { reference: { type: "LinkedPage", pageId: evA } } },
    ],
  );
  const decodedBefore = decodeProperty(readCell(cells, "row-1", relCol), relCol);
  assert.deepEqual(decodedBefore.relation, [{ id: evB }, { id: evA }]);

  // Check summary reports pending relation and Notion ID map
  const summaryBefore = databaseSourceIdSummary(session, dbBlock, host.blocks);
  assert.equal(summaryBefore.source_id_map[normalizeSourceId(srcA)], evA);
  assert.equal(summaryBefore.source_id_map[normalizeSourceId(srcPersona)], personaDoc);
  assert.equal(summaryBefore.pending_relations.length, 1);
  assert.deepEqual(summaryBefore.pending_relations[0].missing_source_ids, [normalizeSourceId(srcX)]);

  // Later migrate target X and repair relations in place!
  session.addPage(evX, "Evidence X");
  recordSourceId(session, srcX, evX);
  const rep = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "persona-db" },
    loaded: host,
    block: dbBlock,
  });
  assert.equal(rep.repairedRows, 1);
  assert.equal(rep.resolvedLinks, 1);
  assert.equal(rep.remainingMissing.length, 0);
  assert.equal(rep.warnings.length, 0);

  // Exact original source order restored: [evB, evX, evA]
  const decodedAfter = decodeProperty(readCell(cells, "row-1", relCol), relCol);
  assert.deepEqual(decodedAfter.relation, [{ id: evB }, { id: evX }, { id: evA }]);
  assert.equal(row.get("sys:id"), "row-1");
  assert.equal(row.get("prop:contractDocId"), personaDoc);

  // Idempotent second repair
  const rep2 = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "persona-db" },
    loaded: host,
    block: dbBlock,
  });
  assert.equal(rep2.repairedRows, 0);
  assert.equal(rep2.resolvedLinks, 0);
  assert.equal(rep2.warnings.length, 0);
  assert.equal(readSourceIdMap(session)[normalizeSourceId(srcX)], evX);
  metaDoc.destroy();
}

// 3. Files column uses native `attachment` type, stores metadata + order, decodes legacy + native, warns on external URLs
{
  const filesCol = columnFromInput("Reference Image", { type: "files" });
  assert.equal(filesCol.type, "attachment");
  assert.equal(filesCol.data.contractType, "files");

  const warnings = [];
  const encoded = encodeProperty(
    [
      { name: "hero.png", type: "file_upload", file_upload: { id: "up-1" } },
      { name: "spec.pdf", url: "file://blob-pdf" },
      { name: "ext.png", external: { url: "https://example.com/ext.png" } },
    ],
    filesCol,
    {
      resolveFileInfo: (ref) =>
        ref === "file://up-1"
          ? { key: "blob-hero", name: "hero.png", mime: "image/png" }
          : { key: ref.slice(7) },
      warnings,
    },
  );
  assert.ok(warnings.some((w) => w.code === "file_external_url_not_stored"));
  const stored = propertyCodecs.files.store(encoded);
  assert.deepEqual(stored.value, {
    "blob-hero": { id: "blob-hero", name: "hero.png", mime: "image/png", order: "a0" },
    "blob-pdf": { id: "blob-pdf", name: "spec.pdf", mime: "application/pdf", order: "a1" },
  });
  assert.deepEqual(stored.contractValue, ["file://blob-hero", "file://blob-pdf", "https://example.com/ext.png"]);
  // Decode directly from native attachment value (as if UI edited it)
  assert.deepEqual(decodeProperty(stored.value, filesCol).files, ["file://blob-hero", "file://blob-pdf"]);
  // Backward-compatible decode from legacy rich-text newline string
  assert.deepEqual(decodeProperty("file://legacy-1\nfile://legacy-2", filesCol).files, [
    "file://legacy-1",
    "file://legacy-2",
  ]);
}

// 4. Filters (`is_one_of`, `is_not_one_of`, relation non-native view filter warning) & native UI filter/sort readback
{
  const { session, metaDoc } = fakeSession();
  const docId = "66666666-6666-4666-8666-666666666666";
  const page = session.addPage(docId, "Briefs Host");
  const titleCol = columnFromInput("Brief", { type: "title" });
  const launchCol = columnFromInput("Launch State", {
    type: "select",
    options: [{ name: "Not Launched" }, { name: "Live" }, { name: "Paused" }, { name: "Complete" }],
  });
  const statusCol = columnFromInput("Brief Status", {
    type: "status",
    options: [{ name: "Draft" }, { name: "In Review" }, { name: "Approved" }, { name: "Archived" }],
  });
  const relCol = columnFromInput("Persona", {
    type: "relation",
    relation: { data_source_id: `${docId}:p-db` },
  });
  const cols = [titleCol, launchCol, statusCol, relCol];

  const completedFilter = {
    or: [
      { property: "Launch State", select: { is_one_of: ["Live", "Paused", "Complete"] } },
      { property: "Brief Status", status: { equals: "Archived" } },
    ],
  };
  const compiled = compileFilter(completedFilter, cols);
  assert.equal(compiled.nonNativeProperties.length, 0);
  assert.equal(compiled.test({ "Launch State": { select: { name: "Live" } }, "Brief Status": { status: { name: "Draft" } } }), true);
  assert.equal(compiled.test({ "Launch State": { select: { name: "Not Launched" } }, "Brief Status": { status: { name: "Archived" } } }), true);
  assert.equal(compiled.test({ "Launch State": { select: null }, "Brief Status": { status: { name: "In Review" } } }), false);
  const nativeCompleted = compiled.native();
  assert.equal(nativeCompleted.conditions[0].function, "isOneOf");
  assert.equal(nativeCompleted.conditions[0].args[0].value.length, 3);

  // Unknown option in is_one_of rejects cleanly
  assert.throws(
    () => compileFilter({ property: "Launch State", select: { is_one_of: ["NoSuchOption"] } }, cols),
    (e) => e.code === "validation_error",
  );
  // is_one_of on non-select/status rejects cleanly
  assert.throws(
    () => compileFilter({ property: "Brief", title: { is_one_of: ["A"] } }, cols),
    (e) => e.code === "validation_error",
  );

  // Relation view filter warns view_filter_not_native and strips broken native text filter
  const dbBlock = newBlock("affine:database", {
    title: textValue("Creative Briefs"),
    columns: cols,
    cells: {},
    views: [],
  }, "briefs-db");
  attach(page.blocks, ensureNote(page.blocks), dbBlock);
  const viewWarnings = [];
  const relView = buildView(
    dbBlock,
    {
      name: "By Persona",
      type: "table",
      filter: { property: "Persona", relation: { contains: docId } },
    },
    undefined,
    viewWarnings,
  );
  const viewsArr = dbBlock.get("prop:views");
  viewsArr.push([relView]);
  assert.ok(viewWarnings.some((w) => w.code === "view_filter_not_native"));
  assert.deepEqual(relView.get("filter").toJSON(), { type: "group", op: "and", conditions: [] });

  // Native UI filter edit supersedes stale contractFilter in viewResult!
  const uiView = buildView(dbBlock, {
    name: "In Progress",
    type: "table",
    filter: { property: "Launch State", select: { equals: "Not Launched" } },
    sorts: [{ property: "Brief", direction: "ascending" }],
  });
  viewsArr.push([uiView]);
  // Simulate user editing the filter & sort in AFFiNE UI directly
  const liveOptId = launchCol.data.options.find((o) => o.value === "Live").id;
  uiView.set(
    "filter",
    yValue({
      type: "group",
      op: "and",
      conditions: [
        { type: "filter", left: { type: "ref", name: launchCol.id }, function: "isOneOf", args: [{ type: "literal", value: [liveOptId] }] },
      ],
    }),
  );
  uiView.set(
    "sort",
    yValue({ manuallySort: [], sortBy: [{ ref: { type: "ref", name: titleCol.id }, desc: true }] }),
  );
  const fetched = viewResult(session, docId, "briefs-db", uiView, dbBlock);
  assert.deepEqual(fetched.filter, { property: "Launch State", select: { equals: "Live" } });
  assert.deepEqual(fetched.sorts, [{ property: "Brief", direction: "descending" }]);
  assert.deepEqual(decodeNativeFilter(nativeCompleted, cols), completedFilter);
  assert.deepEqual(
    decodeNativeSorts(compileSorts([{ property: "Brief", direction: "descending" }], cols).native(), cols),
    [{ property: "Brief", direction: "descending" }],
  );

  // is_not_one_of executable assertion
  const notCompleted = compileFilter({ property: "Launch State", select: { is_not_one_of: ["Live", "Complete"] } }, cols);
  assert.equal(notCompleted.test({ "Launch State": { select: { name: "Not Launched" } } }), true);
  assert.equal(notCompleted.test({ "Launch State": { select: null } }), true);
  assert.equal(notCompleted.test({ "Launch State": { select: { name: "Live" } } }), false);
  assert.equal(notCompleted.native().function, "isNotOneOf");

  // m3: mixed relation OR status filter keeps empty native UI filter while API query evaluates both branches
  const mixedRelFilter = {
    or: [
      { property: "Persona", relation: { contains: docId } },
      { property: "Launch State", select: { equals: "Live" } },
    ],
  };
  const compiledMixed = compileFilter(mixedRelFilter, cols);
  assert.deepEqual(compiledMixed.nonNativeProperties, ["Persona"]);
  assert.deepEqual(compiledMixed.native(), { type: "group", op: "and", conditions: [] });
  assert.equal(
    compiledMixed.test({ Persona: { relation: [{ id: docId }] }, "Launch State": { select: { name: "Not Launched" } } }),
    true,
  );
  assert.equal(
    compiledMixed.test({ Persona: { relation: [] }, "Launch State": { select: { name: "Live" } } }),
    true,
  );
  assert.equal(
    compiledMixed.test({ Persona: { relation: [] }, "Launch State": { select: { name: "Not Launched" } } }),
    false,
  );

  // M7: native two-level AND/OR filter containing multi-select containsOneOf with 2 options decodes & recompiles without exceeding 2 nesting levels
  const tagsCol = columnFromInput("Tags", {
    type: "multi_select",
    options: [{ name: "Urgent" }, { name: "Brand" }, { name: "Video" }],
  });
  const colsWithTags = [...cols, tagsCol];
  const optUrgent = tagsCol.data.options.find((o) => o.value === "Urgent").id;
  const optBrand = tagsCol.data.options.find((o) => o.value === "Brand").id;
  const optLive = launchCol.data.options.find((o) => o.value === "Live").id;
  const optDraft = statusCol.data.options.find((o) => o.value === "Draft").id;
  const nestedNativeMulti = {
    type: "group",
    op: "and",
    conditions: [
      { type: "filter", left: { type: "ref", name: statusCol.id }, function: "isOneOf", args: [{ type: "literal", value: [optDraft] }] },
      {
        type: "group",
        op: "or",
        conditions: [
          { type: "filter", left: { type: "ref", name: launchCol.id }, function: "isOneOf", args: [{ type: "literal", value: [optLive] }] },
          { type: "filter", left: { type: "ref", name: tagsCol.id }, function: "containsOneOf", args: [{ type: "literal", value: [optUrgent, optBrand] }] },
        ],
      },
    ],
  };
  const decodedNested = decodeNativeFilter(nestedNativeMulti, colsWithTags);
  const recompiledNested = compileFilter(decodedNested, colsWithTags);
  assert.deepEqual(recompiledNested.native(), nestedNativeMulti);
  assert.equal(
    recompiledNested.test({
      "Brief Status": { status: { name: "Draft" } },
      "Launch State": { select: { name: "Not Launched" } },
      Tags: { multi_select: [{ name: "Brand" }] },
    }),
    true,
  );
  assert.equal(
    recompiledNested.test({
      "Brief Status": { status: { name: "Draft" } },
      "Launch State": { select: { name: "Not Launched" } },
      Tags: { multi_select: [{ name: "Video" }] },
    }),
    false,
  );
  metaDoc.destroy();
}

// 5. Regressions for review findings B1, M1, M3, M6, m1, m2
{
  const { session, metaDoc } = fakeSession();
  const hostId = "77777777-7777-4777-8777-777777777777";
  const docA = "88888888-8888-4888-8888-888888888881";
  const docB = "88888888-8888-4888-8888-888888888882";
  const docX = "88888888-8888-4888-8888-888888888883";
  const docP = "88888888-8888-4888-8888-888888888884";
  const srcA = "11111111222233334444555555555501";
  const srcX = "11111111222233334444555555555502";
  const srcP = "11111111222233334444555555555503";
  const srcP2 = "11111111222233334444555555555504";

  // m1: plain object in meta["contract:notionIdMap"] reads cleanly with no detached Y.Map
  session.meta.set("contract:notionIdMap", { [normalizeSourceId(srcA)]: docA });
  assert.equal(readSourceIdMap(session)[normalizeSourceId(srcA)], docA);

  const host = session.addPage(hostId, "Host");
  session.addPage(docA, "Target A");
  session.addPage(docB, "Target B");
  session.addPage(docP, "Row P");

  // m2: duplicate active source_id rejected, reassigning cleans old key
  recordSourceId(session, srcA, docA);
  assert.throws(() => recordSourceId(session, srcA, docB), (e) => e.code === "validation_error");
  recordSourceId(session, srcP, docP);
  recordSourceId(session, srcP2, docP);
  assert.equal(readSourceIdMap(session)[normalizeSourceId(srcP)], undefined);
  assert.equal(readSourceIdMap(session)[normalizeSourceId(srcP2)], docP);

  // M3: renaming a legacy rich-text files column keeps its native type "rich-text"
  const legacyFilesCol = {
    id: "col-legacy-files",
    name: "Old Files",
    type: "rich-text",
    data: { contractType: "files" },
  };
  const renamedLegacy = columnFromInput("Old Files", { name: "Renamed Files" }, legacyFilesCol);
  assert.equal(renamedLegacy.type, "rich-text");
  assert.equal(renamedLegacy.name, "Renamed Files");

  // B1: native UI edit on a cell with pending slots must NOT be overwritten by repairDatabaseRelations
  const titleCol = columnFromInput("Name", { type: "title" });
  const relCol = columnFromInput("Links", {
    type: "relation",
    relation: { data_source_id: `${hostId}:target-db`, dual_property_name: "Backlinks" },
  });
  const srcDb = newBlock("affine:database", { title: textValue("Src"), columns: [titleCol, relCol], cells: {}, views: [] }, "src-db");
  attach(host.blocks, ensureNote(host.blocks), srcDb);
  const row1 = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-1");
  row1.set("prop:contractDocId", docP);
  attach(host.blocks, srcDb, row1);

  const encPending = encodeProperty([{ source_id: srcA }, { source_id: srcX }], relCol, {
    resolveRelationTarget: (item) => resolveRelationTarget(session, item),
    warnings: [],
    isMigrationWrite: true,
  });
  const cells = srcDb.get("prop:cells");
  setCell(cells, "src-row-1", relCol, encPending);

  // Simulate user editing the native Y.Text in AFFiNE UI to replace A with B
  const yText = cells.get("src-row-1").get(relCol.id).get("value");
  yText.delete(0, yText.length);
  yText.applyDelta([{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: docB } } }]);

  session.addPage(docX, "Target X");
  recordSourceId(session, srcX, docX);
  const conflictRep = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "src-db" },
    loaded: host,
    block: srcDb,
  });
  assert.equal(conflictRep.repairedRows, 0);
  assert.ok(conflictRep.warnings.some((w) => w.code === "relation_repair_conflict"));
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-1", relCol), relCol).relation, [{ id: docB }]);

  // M6: trashed resolved target is NOT preserved as a working link on repair
  const row2 = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-2");
  row2.set("prop:contractDocId", docB);
  attach(host.blocks, srcDb, row2);
  const srcY = "11111111222233334444555555555505";
  const encRow2 = encodeProperty([{ source_id: srcA }, { source_id: srcY }], relCol, {
    resolveRelationTarget: (item) => resolveRelationTarget(session, item),
    warnings: [],
    isMigrationWrite: true,
  });
  setCell(cells, "src-row-2", relCol, encRow2);
  // Trash docA and migrate docY
  session.entry(docA).set("trash", true);
  const docY = "88888888-8888-4888-8888-888888888885";
  session.addPage(docY, "Target Y");
  recordSourceId(session, srcY, docY);
  const trashRep = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "src-db" },
    loaded: host,
    block: srcDb,
  });
  assert.equal(trashRep.repairedRows, 1);
  assert.ok(trashRep.warnings.some((w) => w.code === "relation_target_missing" && w.message.includes(normalizeSourceId(srcA))));
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-2", relCol), relCol).relation, [{ id: docY }]);

  // Per-database repair: two paired databases resolve their own deferred slots independently without cross-doc mutation.
  const targetTitle = columnFromInput("Name", { type: "title" });
  const backCol = columnFromInput("Backlinks", {
    type: "relation",
    relation: { data_source_id: `${hostId}:src-db`, dual_property_name: "Links" },
  });
  const targetDb = newBlock("affine:database", { title: textValue("Target"), columns: [targetTitle, backCol], cells: {}, views: [] }, "target-db");
  attach(host.blocks, ensureNote(host.blocks), targetDb);
  const tRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "target-row-x");
  tRow.set("prop:contractDocId", docX);
  attach(host.blocks, targetDb, tRow);
  session.entry(docX).set("contractParent", { data_source_id: `${hostId}:target-db` });
  session.entry(docX).set("contractRowId", "target-row-x");

  // Seed target row with its own deferred slot pointing to srcP3 (later migrated as docP3).
  const srcP3 = "11111111222233334444555555555506";
  const docP3 = "88888888-8888-4888-8888-888888888886";
  const tCells = targetDb.get("prop:cells");
  setCell(
    tCells,
    "target-row-x",
    backCol,
    encodeProperty([{ source_id: srcP3 }], backCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  // Migrate docP3 and run repairDatabaseRelations on target-db -> resolves pending slot in place with no duplicates!
  session.addPage(docP3, "Row P3");
  recordSourceId(session, srcP3, docP3);
  const repTarget = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "target-db" },
    loaded: host,
    block: targetDb,
  });
  assert.equal(repTarget.repairedRows, 1);
  assert.equal(repTarget.resolvedLinks, 1);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-x", backCol), backCol).relation, [{ id: docP3 }]);
  // Repeat repair is an idempotent no-op!
  const repTarget2 = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "target-db" },
    loaded: host,
    block: targetDb,
  });
  assert.equal(repTarget2.repairedRows, 0);
  assert.equal(repTarget2.docChanged, false);

  // M2: native UI row (no prop:contractDocId) resolves relation targets, defers missing source_id without dangling LinkedPage, and repairs cleanly
  const nativeRowBlock = newBlock("affine:paragraph", { type: "text", text: textValue("UI Row") }, "native-ui-row");
  attach(host.blocks, srcDb, nativeRowBlock);
  const srcLate = "11111111222233334444555555555507";
  const docLate = "88888888-8888-4888-8888-888888888887";
  const m2Warnings = [];
  const encodedNative = encodeProperty([{ source_id: srcLate }], relCol, {
    resolveRelationTarget: (item) => resolveRelationTarget(session, item),
    warnings: m2Warnings,
    isMigrationWrite: false,
  });
  assert.ok(m2Warnings.some((w) => w.code === "relation_target_missing"));
  setCell(cells, "native-ui-row", relCol, encodedNative);
  assert.deepEqual(cells.get("native-ui-row").get(relCol.id).get("value").toDelta(), []);
  session.addPage(docLate, "Late Target");
  recordSourceId(session, srcLate, docLate);
  const nativeRep = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["native-ui-row"]),
  );
  assert.equal(nativeRep.repairedRows, 1);
  assert.deepEqual(decodeProperty(readCell(cells, "native-ui-row", relCol), relCol).relation, [{ id: docLate }]);

  // 6. Regressions for re-review findings (M6 fully resolved + trashed DB, M7 people, m2 create validation & summary, explicit source_id)
  const {
    validateSourceIdAvailable,
    writeRelationCell,
  } = await import("../../dist/contract/relations.js");
  const { trashKey } = await import("../../dist/contract/keys.js");

  // M6 (fully resolved cell + trashed parent DB): repair checks fully resolved cells AND treats rows in a trashed DB as inactive!
  const docFullT = "99999999-9999-4999-8999-999999999905";
  session.addPage(docFullT, "Trashed DB Row");
  session.entry(docFullT).set("contractParent", { data_source_id: `${hostId}:trashed-db` });
  const m6Row = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-m6");
  attach(host.blocks, srcDb, m6Row);
  setCell(cells, "src-row-m6", relCol, { resolved: [{ id: docFullT }], slots: [{ kind: "resolved", id: docFullT }], hasPending: false });
  // Mark parent database trashed (row doc itself is NOT trashed, just like affine_delete_databases!)
  session.meta.set(trashKey(`${hostId}:trashed-db`), { docId: "holding-doc", parentBlockId: "note", index: 0 });
  const m6Rep = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-m6"]),
  );
  assert.equal(m6Rep.repairedRows, 1);
  assert.ok(m6Rep.warnings.some((w) => w.code === "relation_target_missing" && w.message.includes(docFullT)));
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-m6", relCol), relCol).relation, []);
  // Restoring the parent database lets repair re-link the direct AFFiNE target!
  session.meta.delete(trashKey(`${hostId}:trashed-db`));
  const m6RestoreRep = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-m6"]),
  );
  assert.equal(m6RestoreRep.repairedRows, 1);
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-m6", relCol), relCol).relation, [{ id: docFullT }]);

  // Explicit source_id semantics: an unmapped Notion source_id matching an unrelated AFFiNE doc UUID must NOT link!
  const unrelatedUuid = "99999999-9999-4999-8999-999999999906";
  session.addPage(unrelatedUuid, "Unrelated AFFiNE Page");
  const strictRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-strict");
  attach(host.blocks, srcDb, strictRow);
  setCell(
    cells,
    "src-row-strict",
    relCol,
    encodeProperty([{ source_id: unrelatedUuid }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  const strictRep = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-strict"]),
  );
  assert.equal(strictRep.repairedRows, 0);
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-strict", relCol), relCol).relation, []);

  // m2: validateSourceIdAvailable rejects pre-mutation collision, and databaseSourceIdSummary drops stale source_id after reassignment!
  const srcOld = "aaaaaaaabbbbccccddddeeeeeeeeee01";
  const srcNew = "aaaaaaaabbbbccccddddeeeeeeeeee02";
  const srcUnm = "aaaaaaaabbbbccccddddeeeeeeeeee03";
  const docReassign = "99999999-9999-4999-8999-999999999907";
  session.addPage(docReassign, "Reassigned Target");
  recordSourceId(session, srcOld, docReassign);
  assert.throws(() => validateSourceIdAvailable(session, srcOld), (e) => e.code === "validation_error");
  const sumRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-sum");
  attach(host.blocks, srcDb, sumRow);
  setCell(
    cells,
    "src-row-sum",
    relCol,
    encodeProperty([{ source_id: srcOld }, { source_id: srcUnm }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  recordSourceId(session, srcNew, docReassign);
  const sumAfter = databaseSourceIdSummary(session, srcDb, host.blocks);
  assert.equal(sumAfter.source_id_map[normalizeSourceId(srcOld)], undefined);
  assert.equal(sumAfter.source_id_map[normalizeSourceId(srcNew)], docReassign);

  // M7 (people filters): user IDs match contains, contains_one_of, and does_not_contain_one_of cleanly (by ID or name)!
  const peopleCol = columnFromInput("Owner", {
    type: "people",
    options: [
      { id: "user-alice", name: "Alice" },
      { id: "user-bob", name: "Bob" },
      { id: "user-carol", name: "Carol" },
    ],
  });
  const peopleRowProps = { Owner: { people: [{ object: "user", id: "user-alice" }] } };
  assert.equal(compileFilter({ property: "Owner", people: { contains: "user-alice" } }, [peopleCol]).test(peopleRowProps), true);
  assert.equal(compileFilter({ property: "Owner", people: { contains: "Alice" } }, [peopleCol]).test(peopleRowProps), true);
  assert.equal(
    compileFilter({ property: "Owner", people: { contains_one_of: ["Alice", "Bob"] } }, [peopleCol]).test(peopleRowProps),
    true,
  );
  assert.equal(
    compileFilter({ property: "Owner", people: { does_not_contain_one_of: ["Alice", "Bob"] } }, [peopleCol]).test(peopleRowProps),
    false,
  );
  assert.equal(
    compileFilter({ property: "Owner", people: { does_not_contain_one_of: ["Bob", "Carol"] } }, [peopleCol]).test(peopleRowProps),
    true,
  );
  const nativePeople = {
    type: "filter",
    left: { type: "ref", name: peopleCol.id },
    function: "containsOneOf",
    args: [{ type: "literal", value: ["user-alice", "user-bob"] }],
  };
  const decodedPeople = decodeNativeFilter(nativePeople, [peopleCol]);
  assert.deepEqual(decodedPeople, { property: "Owner", people: { contains_one_of: ["user-alice", "user-bob"] } });
  assert.equal(compileFilter(decodedPeople, [peopleCol]).test(peopleRowProps), true);

  // Minor 1 (people ID/name collision): exact ID always wins over another user's display name
  const collidePeopleCol = columnFromInput("Owner", {
    type: "people",
    options: [
      { id: "user-a", name: "user-b" },
      { id: "user-b", name: "Bob" },
    ],
  });
  const nativeUserB = {
    type: "filter",
    left: { type: "ref", name: collidePeopleCol.id },
    function: "containsOneOf",
    args: [{ type: "literal", value: ["user-b"] }],
  };
  assert.deepEqual(decodeNativeFilter(nativeUserB, [collidePeopleCol]), {
    property: "Owner",
    people: { contains: "user-b" },
  });
  assert.equal(
    compileFilter({ property: "Owner", people: { contains: "user-b" } }, [collidePeopleCol]).test({
      Owner: { people: [{ object: "user", id: "user-b" }] },
    }),
    true,
  );
  assert.equal(
    compileFilter({ property: "Owner", people: { contains: "user-b" } }, [collidePeopleCol]).test({
      Owner: { people: [{ object: "user", id: "user-a" }] },
    }),
    false,
  );

  // Major 1 (re-check): repair preserves target identity (source_id vs direct_doc_id) across trash + reassignment + restore!
  const idSrc = "bbbbbbbb111122223333444455555501";
  const idDocA = "aaaaaaaa-1111-4111-8111-111111111101";
  const idDocB = "aaaaaaaa-1111-4111-8111-111111111102";
  session.addPage(idDocA, "Identity A");
  session.addPage(idDocB, "Identity B");
  recordSourceId(session, idSrc, idDocA);
  // Row linked via explicit source_id -> A, then trash A, reassign idSrc -> B, repair -> must follow idSrc to B!
  const rowBySource = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-by-source");
  attach(host.blocks, srcDb, rowBySource);
  setCell(
    cells,
    "src-row-by-source",
    relCol,
    encodeProperty([{ source_id: idSrc }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  // Row linked via direct AFFiNE doc ID -> A (no source_id), then trash A, repair, reassign idSrc -> B, restore A -> must stay bound to A!
  const rowByDirect = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-by-direct");
  attach(host.blocks, srcDb, rowByDirect);
  setCell(
    cells,
    "src-row-by-direct",
    relCol,
    encodeProperty([{ id: idDocA }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: false,
    }),
  );
  session.entry(idDocA).set("trash", true);
  recordSourceId(session, idSrc, idDocB);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-by-source", "src-row-by-direct"]),
  );
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-by-source", relCol), relCol).relation, [{ id: idDocB }]);
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-by-direct", relCol), relCol).relation, []);
  // Restore A and repair again: source_id row stays on B, direct row re-links back to A!
  session.entry(idDocA, true).set("trash", false);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-by-source", "src-row-by-direct"]),
  );
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-by-source", relCol), relCol).relation, [{ id: idDocB }]);
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-by-direct", relCol), relCol).relation, [{ id: idDocA }]);

  // 7. Regressions for final re-check findings (reassignment restored-before-repair, select/status/multi_select option ID/name collision, single-scan repair)
  // 7a. Source ID reassigned to B, A restored BEFORE repair -> repair still follows source_id to B!
  const idSrc2 = "cccccccc111122223333444455555501";
  const rDocA = "bbbbbbbb-1111-4111-8111-111111111101";
  const rDocB = "bbbbbbbb-1111-4111-8111-111111111102";
  session.addPage(rDocA, "RestoreFirst A");
  session.addPage(rDocB, "RestoreFirst B");
  recordSourceId(session, idSrc2, rDocA);
  const rowRestoreFirst = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-restore-first");
  attach(host.blocks, srcDb, rowRestoreFirst);
  setCell(
    cells,
    "src-row-restore-first",
    relCol,
    encodeProperty([{ source_id: idSrc2 }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  session.entry(rDocA).set("trash", true);
  recordSourceId(session, idSrc2, rDocB);
  session.entry(rDocA, true).set("trash", false);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-restore-first"]),
  );
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-restore-first", relCol), relCol).relation, [{ id: rDocB }]);

  // 7c. Native select/status/multi_select option ID/name collision round-trips option A cleanly!
  for (const kind of ["select", "status", "multi_select"]) {
    const collideCol = columnFromInput("Col", {
      type: kind,
      options: [
        { id: "opt-a", name: "opt-b" },
        { id: "opt-b", name: "Beta" },
      ],
    });
    const nativeA = {
      type: "filter",
      left: { type: "ref", name: collideCol.id },
      function: kind === "multi_select" ? "containsOneOf" : "isOneOf",
      args: [{ type: "literal", value: ["opt-a"] }],
    };
    const decodedA = decodeNativeFilter(nativeA, [collideCol]);
    const recompiledA = compileFilter(decodedA, [collideCol]);
    assert.deepEqual(recompiledA.native(), nativeA, `${kind} option A collision changed selected option`);
    const nativeB = {
      type: "filter",
      left: { type: "ref", name: collideCol.id },
      function: kind === "multi_select" ? "containsOneOf" : "isOneOf",
      args: [{ type: "literal", value: ["opt-b"] }],
    };
    const decodedB = decodeNativeFilter(nativeB, [collideCol]);
    const recompiledB = compileFilter(decodedB, [collideCol]);
    assert.deepEqual(recompiledB.native(), nativeB, `${kind} option B collision changed selected option`);
  }

  // 7d. Single-scan repair: repairing 64 pending links calls session.pages() once (O(N), not O(N^2)) and touches 0 target DBs!
  let pageScans = 0;
  const origPages = session.pages;
  session.pages = () => {
    pageScans++;
    return origPages();
  };
  const batchRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-batch64");
  attach(host.blocks, srcDb, batchRow);
  const pending64 = Array.from({ length: 64 }, (_, i) => ({
    kind: "pending",
    source_id: `dddddddd-0000-4000-8000-${String(i).padStart(12, "0")}`,
  }));
  writeRelationCell(cells, "src-row-batch64", relCol, pending64);
  pageScans = 0;
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-batch64"]),
  );
  session.pages = origPages;
  assert.equal(pageScans, 1, `expected 1 workspace page scan for 64 pending links, got ${pageScans}`);

  // 8. Resolving 64 separate source rows performs 1 workspace page scan and 0 cross-database lookups!
  const rowIds64 = new Set();
  for (let i = 0; i < 64; i++) {
    const tDocId = `cccccccc-3333-4333-8333-${String(i).padStart(12, "0")}`;
    const tSrcId = `ffffffff-0000-4000-8000-${String(i).padStart(12, "0")}`;
    session.addPage(tDocId, `Target ${i}`);
    recordSourceId(session, tSrcId, tDocId);
    const sDocId = `dddddddd-2222-4222-8222-${String(i).padStart(12, "0")}`;
    const sRowId = `src-row-each64-${i}`;
    session.addPage(sDocId, `Each64 Src ${i}`);
    const sr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, sRowId);
    sr.set("prop:contractDocId", sDocId);
    attach(host.blocks, srcDb, sr);
    writeRelationCell(cells, sRowId, relCol, [{ kind: "pending", source_id: tSrcId }]);
    rowIds64.add(sRowId);
  }
  let dbCalls = 0;
  let pagesCalls64 = 0;
  const origDatabase = session.database;
  session.database = async (input) => {
    dbCalls++;
    return origDatabase(input);
  };
  session.pages = () => {
    pagesCalls64++;
    return origPages();
  };
  const repEach64 = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    rowIds64,
  );
  session.database = origDatabase;
  session.pages = origPages;
  assert.equal(repEach64.repairedRows, 64);
  assert.equal(repEach64.resolvedLinks, 64);
  assert.equal(dbCalls, 0, `expected 0 cross-database lookups during single-DB repair, got ${dbCalls}`);
  assert.equal(pagesCalls64, 1, `expected 1 session.pages() scan across 64 rows, got ${pagesCalls64}`);

  // 13. Manual group_by order (`sort: "manual"`, `order: [...]`, `hide_empty: true`, `mergeGroupProperties`, `resetGroupPropertiesOrder`)
  const { mergeGroupProperties, resetGroupPropertiesOrder } = await import("../../dist/contract/views.js");
  const { plain } = await import("../../dist/contract/properties.js");
  const { ContractSession } = await import("../../dist/affine/contractSession.js");
  const { registerDatabaseTools } = await import("../../dist/tools/contract/databases.js");
  const { registerReadTools } = await import("../../dist/tools/contract/read.js");
  const bsCol = columnFromInput("Brief Status", {
    type: "select",
    options: [
      { name: "Idea", color: "red" },
      { name: "Upcoming", color: "blue" },
      { name: "Briefing Shared", color: "yellow" },
      { name: "Creatives Made", color: "purple" },
      { name: "Needs Review", color: "orange" },
      { name: "Approved", color: "green" },
      { name: "Archived", color: "pink" },
    ],
  });
  const cbDb = newBlock("affine:database", { title: textValue("Creative Briefs"), columns: [titleCol, bsCol], cells: {}, views: [] }, "cb-manual-db");
  attach(host.blocks, ensureNote(host.blocks), cbDb);
  const manualOrder = ["Idea", "Upcoming", "Briefing Shared", "Creatives Made", "Needs Review", "Approved", "Archived", null];
  const manualView = buildView(cbDb, {
    name: "In Progress",
    type: "table",
    group_by: { property: "Brief Status", hide_empty: true, sort: "manual", order: manualOrder },
  });
  cbDb.get("prop:views").push([manualView]);
  const manualFetched = viewResult(session, hostId, "cb-manual-db", manualView, cbDb);
  assert.deepEqual(manualFetched.group_by, {
    property: bsCol.id,
    hide_empty: true,
    sort: "manual",
    order: manualOrder,
  });
  assert.equal(manualView.get("groupProperties").length, 8);
  assert.equal(manualView.get("groupProperties").get(7).get("key"), "Ungroups");
  assert.equal(manualView.get("groupBy").get("hideEmpty"), true);
  assert.equal(manualView.get("groupBy").get("sort").get("desc"), false);

  // Unknown option, duplicate entry, empty order, or non-manual sort + order must reject cleanly
  for (const badGroupBy of [
    { property: "Brief Status", order: ["NoSuch"] },
    { property: "Brief Status", order: ["Idea", "Idea"] },
    { property: "Brief Status", order: [] },
    { property: "Brief Status", sort: "descending", order: ["Idea"] },
    { property: "Brief Status", sort: "ascending", order: ["Idea"] },
  ]) {
    assert.throws(
      () => buildView(cbDb, { name: "Bad", type: "table", group_by: badGroupBy }),
      (e) => e.code === "validation_error",
    );
  }

  // Option literally named "Ungroups" must not collide with `null` (which maps to AFFiNE's reserved "Ungroups" key)
  const ungroupsCol = columnFromInput("Bucket", {
    type: "select",
    options: [{ name: "Ungroups", color: "gray" }, { name: "Alpha", color: "blue" }],
  });
  const ungroupsOptId = ungroupsCol.data.options[0].id;
  const ungroupsDb = newBlock("affine:database", { title: textValue("Buckets"), columns: [titleCol, ungroupsCol], cells: {}, views: [] }, "ug-db");
  attach(host.blocks, ensureNote(host.blocks), ungroupsDb);
  const ugView = buildView(ungroupsDb, {
    name: "Manual Buckets",
    type: "table",
    group_by: { property: "Bucket", sort: "manual", order: ["Ungroups", "Alpha", null] },
  });
  ungroupsDb.get("prop:views").push([ugView]);
  assert.deepEqual(
    plain(ugView.get("groupProperties")).map((g) => g.key),
    [ungroupsOptId, ungroupsCol.data.options[1].id, "Ungroups"],
  );
  assert.deepEqual(viewResult(session, hostId, "ug-db", ugView, ungroupsDb).group_by.order, ["Ungroups", "Alpha", null]);

  // mergeGroupProperties preserves existing hidden groups and manuallyCardSort while dropping pure-order tail entries
  const ideaId = bsCol.data.options.find((o) => o.value === "Idea").id;
  const upcomingId = bsCol.data.options.find((o) => o.value === "Upcoming").id;
  const approvedId = bsCol.data.options.find((o) => o.value === "Approved").id;
  const mergedProps = mergeGroupProperties(
    [
      { key: approvedId, hide: true, manuallyCardSort: ["r1", "r2"] },
      { key: upcomingId, hide: false, manuallyCardSort: [] },
      { key: "hidden-extra", hide: true, manuallyCardSort: [] },
    ],
    [
      { key: ideaId, hide: false, manuallyCardSort: [] },
      { key: approvedId, hide: false, manuallyCardSort: [] },
    ],
  );
  assert.deepEqual(mergedProps, [
    { key: ideaId, hide: false, manuallyCardSort: [] },
    { key: approvedId, hide: true, manuallyCardSort: ["r1", "r2"] },
    { key: "hidden-extra", hide: true, manuallyCardSort: [] },
  ]);

  // resetGroupPropertiesOrder drops pure-order entries and restores full AFFiNE default order when stateful entries exist
  assert.deepEqual(
    resetGroupPropertiesOrder(
      [
        { key: approvedId, hide: false, manuallyCardSort: ["r1"] },
        { key: upcomingId, hide: false, manuallyCardSort: [] },
        { key: ideaId, hide: true, manuallyCardSort: [] },
        { key: "Ungroups", hide: true, manuallyCardSort: [] },
      ],
      [titleCol, bsCol],
      bsCol.id,
    ),
    [
      { key: "Ungroups", hide: true, manuallyCardSort: [] },
      { key: ideaId, hide: true, manuallyCardSort: [] },
      { key: upcomingId, hide: false, manuallyCardSort: [] },
      { key: bsCol.data.options.find((o) => o.value === "Briefing Shared").id, hide: false, manuallyCardSort: [] },
      { key: bsCol.data.options.find((o) => o.value === "Creatives Made").id, hide: false, manuallyCardSort: [] },
      { key: bsCol.data.options.find((o) => o.value === "Needs Review").id, hide: false, manuallyCardSort: [] },
      { key: approvedId, hide: false, manuallyCardSort: ["r1"] },
      { key: bsCol.data.options.find((o) => o.value === "Archived").id, hide: false, manuallyCardSort: [] },
    ],
  );

  // Reserved option ID "Ungroups" must reject (prevents collision with AFFiNE's ungrouped bucket),
  // and non-option columns (rich_text, number) must reject manual group_by ordering.
  assert.throws(
    () => columnFromInput("BadOptId", { type: "select", options: [{ id: "Ungroups", name: "NotEmpty" }] }),
    (e) => e.code === "validation_error",
  );
  const notesCol = columnFromInput("Notes", { type: "rich_text" });
  const scoreCol = columnFromInput("Score", { type: "number" });
  const nonOptDb = newBlock("affine:database", { title: textValue("NonOpt"), columns: [titleCol, notesCol, scoreCol], cells: {}, views: [] }, "non-opt-db");
  attach(host.blocks, ensureNote(host.blocks), nonOptDb);
  for (const badNonOpt of [
    { property: "Notes", sort: "manual" },
    { property: "Notes", order: ["Ungroups"] },
    { property: "Score", sort: "manual" },
    { property: "Score", order: ["10", "20"] },
  ]) {
    assert.throws(
      () => buildView(nonOptDb, { name: "BadNonOpt", type: "table", group_by: badNonOpt }),
      (e) => e.code === "validation_error",
    );
  }
  const numAscView = buildView(nonOptDb, { name: "Score Asc", type: "table", group_by: { property: "Score", sort: "ascending" } });
  numAscView.set("groupProperties", yValue([{ key: "g:1", hide: true, manuallyCardSort: [] }]));
  nonOptDb.get("prop:views").push([numAscView]);
  assert.deepEqual(viewResult(session, hostId, "non-opt-db", numAscView, nonOptDb).group_by, {
    property: scoreCol.id,
    hide_empty: true,
    sort: "ascending",
  });

  // End-to-end affine_update_view & affine_update_data_source transitions:
  // simulate AFFiNE 0.27.5's exact sortGroup(keys, sortAsc) = sortByManually then reverse if !sortAsc.
  const affineSortGroup = (defaultKeys, groupProps, desc) => {
    const manualKeys = groupProps.map((g) => g.key);
    const ordered = [
      ...manualKeys.filter((k) => defaultKeys.includes(k)),
      ...defaultKeys.filter((k) => !manualKeys.includes(k)),
    ];
    return desc ? ordered.reverse() : ordered;
  };
  const registered = new Map();
  let stubFileInfo = () => null;
  let stubFileKey = (v) => v;
  const toolCtx = {
    server: {
      registerTool(name, _config, handler) {
        registered.set(name, handler);
      },
    },
    workspaceId: session.workspaceId,
    uploads: { resolve: (v) => stubFileKey(v), resolveInfo: (v) => stubFileInfo(v) },
  };
  registerDatabaseTools(toolCtx);
  registerReadTools(toolCtx);
  session.close = () => {};
  session.writeAttempts = 0;
  session.pageRef = (input) => {
    const r = session.ref(input);
    if (r.kind !== "page") throw new Error("Expected page ref");
    return r;
  };
  const runTool = async (name, args) => {
    const prevOpen = ContractSession.open;
    ContractSession.open = async () => session;
    try {
      const res = await registered.get(name)(args);
      assert.equal(res.isError, undefined, `${name} failed: ${res.content?.[0]?.text}`);
      return res.structuredContent ?? JSON.parse(res.content[0].text);
    } finally {
      ContractSession.open = prevOpen;
    }
  };
  const manualViewId = session.format({ kind: "view", docId: hostId, blockId: "cb-manual-db", viewId: manualView.get("id") }).id;
  // Reorder to ["Approved", "Idea"]
  await runTool("affine_update_view", {
    view_id: manualViewId,
    group_by: { property: "Brief Status", hide_empty: true, sort: "manual", order: ["Approved", "Idea"] },
  });
  let fetchedV = await runTool("affine_fetch_view", { view_id: manualViewId });
  assert.deepEqual(fetchedV.group_by, { property: bsCol.id, hide_empty: true, sort: "manual", order: ["Approved", "Idea"] });
  // Updating sort:"manual" without order on the same property must NOT clobber ["Approved", "Idea"]!
  await runTool("affine_update_view", {
    view_id: manualViewId,
    group_by: { property: "Brief Status", hide_empty: false, sort: "manual" },
  });
  fetchedV = await runTool("affine_fetch_view", { view_id: manualViewId });
  assert.deepEqual(fetchedV.group_by, { property: bsCol.id, hide_empty: false, sort: "manual", order: ["Approved", "Idea"] });
  // Switching to sort:"descending" clears custom manual ordering so AFFiNE renders true descending order and viewResult round-trips!
  await runTool("affine_update_view", {
    view_id: manualViewId,
    group_by: { property: "Brief Status", hide_empty: false, sort: "descending" },
  });
  fetchedV = await runTool("affine_fetch_view", { view_id: manualViewId });
  assert.deepEqual(fetchedV.group_by, { property: bsCol.id, hide_empty: false, sort: "descending" });
  assert.deepEqual(plain(manualView.get("groupProperties")), []);
  // Passing viewResult.group_by straight back to affine_update_view must succeed (round-trip)!
  await runTool("affine_update_view", { view_id: manualViewId, group_by: fetchedV.group_by });
  // Switching to sort:"ascending" clears pure-order entries so viewResult cleanly reports sort:"ascending" with no stale order!
  await runTool("affine_update_view", {
    view_id: manualViewId,
    group_by: { property: "Brief Status", hide_empty: true, sort: "ascending" },
  });
  fetchedV = await runTool("affine_fetch_view", { view_id: manualViewId });
  assert.deepEqual(fetchedV.group_by, { property: bsCol.id, hide_empty: true, sort: "ascending" });
  assert.deepEqual(plain(manualView.get("groupProperties")), []);

  // Review Finding 1 & 2 regressions on a 3-option A/B/C database:
  const abcCol = columnFromInput("Stage", {
    type: "select",
    options: [
      { id: "opt-a", name: "A" },
      { id: "opt-b", name: "B" },
      { id: "opt-c", name: "C" },
    ],
  });
  const abcDb = newBlock("affine:database", { title: textValue("ABC"), columns: [titleCol, abcCol], cells: {}, views: [] }, "abc-db");
  attach(host.blocks, ensureNote(host.blocks), abcDb);
  const abcView = buildView(abcDb, {
    name: "Stages",
    type: "table",
    group_by: { property: "Stage", sort: "manual", order: ["C", "A", "B", null] },
  });
  abcDb.get("prop:views").push([abcView]);
  const abcViewId = session.format({ kind: "view", docId: hostId, blockId: "abc-db", viewId: abcView.get("id") }).id;
  const abcDsId = session.format({ kind: "block", docId: hostId, blockId: "abc-db" }).id;
  const abcDefaults = ["Ungroups", "opt-a", "opt-b", "opt-c"];

  // Finding 2a: give C a manual card order, then request ascending -> AFFiNE renders [Ungroups, A, B, C] (NOT C first!), fetch reports ascending, C's card sort survives!
  abcView.set("groupProperties", yValue([{ key: "opt-c", hide: false, manuallyCardSort: ["r1"] }]));
  await runTool("affine_update_view", { view_id: abcViewId, group_by: { property: "Stage", sort: "ascending" } });
  let abcFetched = await runTool("affine_fetch_view", { view_id: abcViewId });
  assert.deepEqual(abcFetched.group_by, { property: abcCol.id, hide_empty: true, sort: "ascending" });
  assert.deepEqual(affineSortGroup(abcDefaults, plain(abcView.get("groupProperties")), false), ["Ungroups", "opt-a", "opt-b", "opt-c"]);
  assert.deepEqual(plain(abcView.get("groupProperties")).find((g) => g.key === "opt-c")?.manuallyCardSort, ["r1"]);

  // Adding a new option D while ascending with stateful C keeps sort:"ascending" (does not flip to manual)!
  const addedD = await runTool("affine_update_data_source", {
    data_source_id: abcDsId,
    update_properties: {
      Stage: {
        options: [
          { id: "opt-a", name: "A" },
          { id: "opt-b", name: "B" },
          { id: "opt-c", name: "C" },
          { name: "D" },
        ],
      },
    },
  });
  const optDId = addedD.properties.Stage.options.find((o) => o.name === "D").id;
  abcFetched = await runTool("affine_fetch_view", { view_id: abcViewId });
  assert.deepEqual(abcFetched.group_by, { property: abcCol.id, hide_empty: true, sort: "ascending" });
  // Switching from stateful ascending to sort:"manual" without order moves to [A, B, C, D, null] while preserving C's card sort!
  await runTool("affine_update_view", { view_id: abcViewId, group_by: { property: "Stage", sort: "manual" } });
  abcFetched = await runTool("affine_fetch_view", { view_id: abcViewId });
  assert.deepEqual(abcFetched.group_by, { property: abcCol.id, hide_empty: true, sort: "manual", order: ["A", "B", "C", "D", null] });
  assert.deepEqual(plain(abcView.get("groupProperties")).find((g) => g.key === "opt-c")?.manuallyCardSort, ["r1"]);

  // Finding 2b: switch from manual [C, A, B, D, null] (with stateful C) to descending -> AFFiNE renders [D, C, B, A, Ungroups], C's card sort survives!
  await runTool("affine_update_view", { view_id: abcViewId, group_by: { property: "Stage", sort: "manual", order: ["C", "A", "B", "D", null] } });
  await runTool("affine_update_view", { view_id: abcViewId, group_by: { property: "Stage", sort: "descending" } });
  abcFetched = await runTool("affine_fetch_view", { view_id: abcViewId });
  assert.deepEqual(abcFetched.group_by, { property: abcCol.id, hide_empty: true, sort: "descending" });
  assert.deepEqual(
    affineSortGroup(["Ungroups", "opt-a", "opt-b", "opt-c", optDId], plain(abcView.get("groupProperties")), true),
    [optDId, "opt-c", "opt-b", "opt-a", "Ungroups"],
  );
  assert.deepEqual(plain(abcView.get("groupProperties")).find((g) => g.key === "opt-c")?.manuallyCardSort, ["r1"]);

  // Finding 1: set manual [A, B, C, null], delete C and rename A to "opt-c" -> pruned cleanly, fetch returns ["opt-c", "B", null], replay keeps opt-a!
  await runTool("affine_update_view", { view_id: abcViewId, group_by: { property: "Stage", sort: "manual", order: ["A", "B", "C", null] } });
  await runTool("affine_update_data_source", {
    data_source_id: abcDsId,
    update_properties: {
      Stage: {
        options: [
          { id: "opt-a", name: "opt-c" },
          { id: "opt-b", name: "B" },
        ],
      },
    },
  });
  abcFetched = await runTool("affine_fetch_view", { view_id: abcViewId });
  assert.deepEqual(abcFetched.group_by, { property: abcCol.id, hide_empty: true, sort: "manual", order: ["opt-c", "B", null] });
  await runTool("affine_update_view", { view_id: abcViewId, group_by: abcFetched.group_by });
  assert.deepEqual(plain(abcView.get("groupProperties")).map((g) => g.key), ["opt-a", "opt-b", "Ungroups"]);
  // Even an externally left stale option ID in raw Yjs is filtered out on read so viewResult still round-trips!
  abcView.set("groupProperties", yValue([
    { key: "opt-a", hide: false, manuallyCardSort: [] },
    { key: "opt-deleted-external", hide: false, manuallyCardSort: [] },
    { key: "Ungroups", hide: false, manuallyCardSort: [] },
  ]));
  abcFetched = await runTool("affine_fetch_view", { view_id: abcViewId });
  assert.deepEqual(abcFetched.group_by, { property: abcCol.id, hide_empty: true, sort: "manual", order: ["opt-c", null] });
  await runTool("affine_update_view", { view_id: abcViewId, group_by: abcFetched.group_by });

  // Sol Review Finding 1: stale key appended to stateful-ascending groupProperties + adding option D must stay ascending!
  const f1Col = columnFromInput("Phase", {
    type: "select",
    options: [
      { id: "p-a", name: "A" },
      { id: "p-b", name: "B" },
      { id: "p-c", name: "C" },
    ],
  });
  const f1Db = newBlock("affine:database", { title: textValue("F1"), columns: [titleCol, f1Col], cells: {}, views: [] }, "f1-db");
  attach(host.blocks, ensureNote(host.blocks), f1Db);
  const f1View = buildView(f1Db, { name: "Phases", type: "table", group_by: { property: "Phase", sort: "ascending" } });
  f1Db.get("prop:views").push([f1View]);
  const f1ViewId = session.format({ kind: "view", docId: hostId, blockId: "f1-db", viewId: f1View.get("id") }).id;
  const f1DsId = session.format({ kind: "block", docId: hostId, blockId: "f1-db" }).id;
  f1View.set("groupProperties", yValue([{ key: "p-c", hide: false, manuallyCardSort: ["r1"] }]));
  await runTool("affine_update_view", { view_id: f1ViewId, group_by: { property: "Phase", sort: "ascending" } });
  f1View.set("groupProperties", yValue([...plain(f1View.get("groupProperties")), { key: "stale-ghost", hide: false, manuallyCardSort: [] }]));
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: f1ViewId })).group_by, { property: f1Col.id, hide_empty: true, sort: "ascending" });
  await runTool("affine_update_data_source", {
    data_source_id: f1DsId,
    update_properties: { Phase: { options: [{ id: "p-a", name: "A" }, { id: "p-b", name: "B" }, { id: "p-c", name: "C" }, { name: "D" }] } },
  });
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: f1ViewId })).group_by, { property: f1Col.id, hide_empty: true, sort: "ascending" });

  // Sol Review Finding 2: checkbox defaultKeys ["true", "false"] and numeric option IDs ("20", "1", "c") keep exact AFFiNE 0.27.5 native order!
  const chkCol = columnFromInput("Done", { type: "checkbox" });
  const numIdCol = columnFromInput("Rank", {
    type: "select",
    options: [
      { id: "20", name: "Twenty" },
      { id: "1", name: "One" },
      { id: "c", name: "See" },
    ],
  });
  const f2Db = newBlock("affine:database", { title: textValue("F2"), columns: [titleCol, chkCol, numIdCol], cells: {}, views: [] }, "f2-db");
  attach(host.blocks, ensureNote(host.blocks), f2Db);
  const chkView = buildView(f2Db, { name: "Check", type: "table", group_by: { property: "Done", sort: "ascending" } });
  const numView = buildView(f2Db, { name: "Rank", type: "table", group_by: { property: "Rank", sort: "ascending" } });
  f2Db.get("prop:views").push([chkView, numView]);
  const chkViewId = session.format({ kind: "view", docId: hostId, blockId: "f2-db", viewId: chkView.get("id") }).id;
  const numViewId = session.format({ kind: "view", docId: hostId, blockId: "f2-db", viewId: numView.get("id") }).id;
  chkView.set("groupProperties", yValue([{ key: "false", hide: false, manuallyCardSort: ["r1"] }]));
  await runTool("affine_update_view", { view_id: chkViewId, group_by: { property: "Done", sort: "ascending" } });
  assert.deepEqual(affineSortGroup(["true", "false"], plain(chkView.get("groupProperties")), false), ["true", "false"]);
  assert.deepEqual(plain(chkView.get("groupProperties")).find((g) => g.key === "false")?.manuallyCardSort, ["r1"]);
  await runTool("affine_update_view", { view_id: chkViewId, group_by: { property: "Done", sort: "descending" } });
  assert.deepEqual(affineSortGroup(["true", "false"], plain(chkView.get("groupProperties")), true), ["false", "true"]);
  const affineNumericDefaultKeys = Object.keys(Object.fromEntries(["Ungroups", "20", "1", "c"].map((k) => [k, true])));
  assert.deepEqual(affineNumericDefaultKeys, ["1", "20", "Ungroups", "c"]);
  numView.set("groupProperties", yValue([{ key: "c", hide: false, manuallyCardSort: ["r2"] }]));
  await runTool("affine_update_view", { view_id: numViewId, group_by: { property: "Rank", sort: "ascending" } });
  assert.deepEqual(affineSortGroup(affineNumericDefaultKeys, plain(numView.get("groupProperties")), false), ["1", "20", "Ungroups", "c"]);
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: numViewId })).group_by, { property: numIdCol.id, hide_empty: true, sort: "ascending" });

  // Sol Review Finding 3: explicit manual order [null, "A", "B", "C"] stays manual and survives schema reorder to C/A/B, and 0-option select keeps sort:"manual"!
  const emptyOptCol = columnFromInput("EmptySel", { type: "select", options: [] });
  const f3Col = columnFromInput("Lane", {
    type: "select",
    options: [
      { id: "l-a", name: "A" },
      { id: "l-b", name: "B" },
      { id: "l-c", name: "C" },
    ],
  });
  const f3Db = newBlock("affine:database", { title: textValue("F3"), columns: [titleCol, f3Col, emptyOptCol], cells: {}, views: [] }, "f3-db");
  attach(host.blocks, ensureNote(host.blocks), f3Db);
  const f3View = buildView(f3Db, {
    name: "ExplicitDefaultManual",
    type: "table",
    group_by: { property: "Lane", sort: "manual", order: [null, "A", "B", "C"] },
  });
  const emptyManView = buildView(f3Db, {
    name: "ZeroOptionManual",
    type: "table",
    group_by: { property: "EmptySel", sort: "manual" },
  });
  f3Db.get("prop:views").push([f3View, emptyManView]);
  const f3ViewId = session.format({ kind: "view", docId: hostId, blockId: "f3-db", viewId: f3View.get("id") }).id;
  const f3DsId = session.format({ kind: "block", docId: hostId, blockId: "f3-db" }).id;
  const emptyManViewId = session.format({ kind: "view", docId: hostId, blockId: "f3-db", viewId: emptyManView.get("id") }).id;
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: f3ViewId })).group_by, {
    property: f3Col.id,
    hide_empty: true,
    sort: "manual",
    order: [null, "A", "B", "C"],
  });
  await runTool("affine_update_data_source", {
    data_source_id: f3DsId,
    update_properties: { Lane: { options: [{ id: "l-c", name: "C" }, { id: "l-a", name: "A" }, { id: "l-b", name: "B" }] } },
  });
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: f3ViewId })).group_by, {
    property: f3Col.id,
    hide_empty: true,
    sort: "manual",
    order: [null, "A", "B", "C"],
  });
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: emptyManViewId })).group_by, {
    property: emptyOptCol.id,
    hide_empty: true,
    sort: "manual",
    order: [null],
  });
  await runTool("affine_update_view", { view_id: emptyManViewId, group_by: (await runTool("affine_fetch_view", { view_id: emptyManViewId })).group_by });

  // Sol Review Finding 4 & Minor 1: duplicate option IDs rejected; duplicate external groupProperties deduped; malformed groupProperties: {} repairs cleanly!
  assert.throws(
    () => columnFromInput("DupIds", { type: "select", options: [{ id: "dup", name: "A" }, { id: "dup", name: "B" }] }),
    (e) => e.code === "validation_error",
  );
  f3View.set("groupProperties", yValue([
    { key: "l-a", hide: false, manuallyCardSort: [] },
    { key: "l-a", hide: false, manuallyCardSort: [] },
    { key: "Ungroups", hide: false, manuallyCardSort: [] },
  ]));
  const dedupedFetch = await runTool("affine_fetch_view", { view_id: f3ViewId });
  assert.deepEqual(dedupedFetch.group_by.order, ["A", null]);
  await runTool("affine_update_view", { view_id: f3ViewId, group_by: dedupedFetch.group_by });
  f3View.set("groupProperties", yValue({}));
  const malformedFetch = await runTool("affine_fetch_view", { view_id: f3ViewId });
  assert.deepEqual(malformedFetch.group_by, { property: f3Col.id, hide_empty: true, sort: "ascending" });
  await runTool("affine_update_view", { view_id: f3ViewId, group_by: malformedFetch.group_by });
  assert.deepEqual(plain(f3View.get("groupProperties")), []);

  // 14. Full-PR Sol review regressions:
  const { registerPageTools } = await import("../../dist/tools/contract/pages.js");
  registerPageTools(toolCtx);

  // 14.1: Paired (dual_property_name) relation writes and edits never auto-mutate the reverse database;
  // creating with non-empty links or editing (including clearing) warns dual_relation_not_synced on both linked rows and native UI rows.
  const pairRevDocId = "33333333-cccc-4ccc-8ccc-333333333301";
  const pairTargetDocId = "33333333-cccc-4ccc-8ccc-333333333302";
  session.addPage(pairRevDocId, "Paired Target Host");
  session.addPage(pairTargetDocId, "Paired Target Row");
  const pairRevLoaded = await session.load(pairRevDocId);
  const pairBackCol = columnFromInput("Backlinks", {
    type: "relation",
    relation: { data_source_id: `${hostId}:pair-fwd-db`, dual_property_name: "Targets" },
  });
  const pairRevDb = newBlock(
    "affine:database",
    { title: textValue("Pair Target DB"), columns: [titleCol, pairBackCol], cells: {}, views: [] },
    "pair-rev-db",
  );
  attach(pairRevLoaded.blocks, ensureNote(pairRevLoaded.blocks), pairRevDb);
  const pairRevRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "pair-rev-row-1");
  pairRevRow.set("prop:contractDocId", pairTargetDocId);
  attach(pairRevLoaded.blocks, pairRevDb, pairRevRow);
  session.entry(pairTargetDocId).set("contractParent", { data_source_id: `${pairRevDocId}:pair-rev-db` });
  session.entry(pairTargetDocId).set("contractRowId", "pair-rev-row-1");
  const pairFwdCol = columnFromInput("Targets", {
    type: "relation",
    relation: { data_source_id: `${pairRevDocId}:pair-rev-db`, dual_property_name: "Backlinks" },
  });
  const oneWayCol = columnFromInput("OneWay", {
    type: "relation",
    relation: { data_source_id: `${pairRevDocId}:pair-rev-db` },
  });
  const pairFwdDb = newBlock(
    "affine:database",
    { title: textValue("Pair Forward DB"), columns: [titleCol, pairFwdCol, oneWayCol], cells: {}, views: [] },
    "pair-fwd-db",
  );
  attach(host.blocks, ensureNote(host.blocks), pairFwdDb);
  const pairNativeRow = newBlock("affine:paragraph", { type: "text", text: textValue("Native UI Row") }, "pair-native-row");
  attach(host.blocks, pairFwdDb, pairNativeRow);
  // Creating a contract row with a paired relation warns dual_relation_not_synced and does NOT mutate pair-rev-db.
  const pairCreateRes = await runTool("affine_create_pages", {
    parent: { data_source_id: `${hostId}:pair-fwd-db` },
    pages: [{
      properties: {
        Name: { title: [{ text: { content: "Pair Fwd Row" } }] },
        Targets: { relation: [{ id: pairTargetDocId }] },
      },
    }],
  });
  assert.ok(
    pairCreateRes.warnings.some((w) => w.code === "dual_relation_not_synced" && w.message.includes("Backlinks")),
    `create_pages on paired relation must warn dual_relation_not_synced: ${JSON.stringify(pairCreateRes.warnings)}`,
  );
  assert.deepEqual(decodeProperty(readCell(pairRevDb.get("prop:cells"), "pair-rev-row-1", pairBackCol), pairBackCol).relation, []);
  const pairFwdRowDocId = pairCreateRes.pages[0].id;
  // Later edit clearing the paired relation warns dual_relation_not_synced and leaves reverse untouched.
  const pairClearRes = await runTool("affine_update_page", {
    page_id: pairFwdRowDocId,
    command: "update_properties",
    properties: { Targets: { relation: [] } },
  });
  assert.ok(
    pairClearRes.warnings.some((w) => w.code === "dual_relation_not_synced" && w.message.includes("Backlinks")),
    `clearing paired relation must warn dual_relation_not_synced: ${JSON.stringify(pairClearRes.warnings)}`,
  );
  // Editing a one-way relation emits NO dual_relation_not_synced warning.
  const oneWayEditRes = await runTool("affine_update_page", {
    page_id: pairFwdRowDocId,
    command: "update_properties",
    properties: { OneWay: { relation: [{ id: pairTargetDocId }] } },
  });
  assert.ok(
    !oneWayEditRes.warnings.some((w) => w.code === "dual_relation_not_synced"),
    `one-way relation edit should not warn dual_relation_not_synced: ${JSON.stringify(oneWayEditRes.warnings)}`,
  );
  // Editing a paired relation on a native UI row ALSO warns dual_relation_not_synced and leaves reverse untouched.
  const nativePairRes = await runTool("affine_update_page", {
    page_id: `${hostId}:pair-native-row`,
    command: "update_properties",
    properties: { Targets: { relation: [{ id: pairTargetDocId }] } },
  });
  assert.ok(
    nativePairRes.warnings.some((w) => w.code === "dual_relation_not_synced" && w.message.includes("Backlinks")),
    `native UI row edit on paired relation must warn dual_relation_not_synced: ${JSON.stringify(nativePairRes.warnings)}`,
  );
  assert.deepEqual(decodeProperty(readCell(pairRevDb.get("prop:cells"), "pair-rev-row-1", pairBackCol), pairBackCol).relation, []);

  // 14.2 (Major 2): Direct relation { id: targetDocId } written while target is trashed restores on repair_relations without source_id!
  const trashedDirectDoc = "33333333-cccc-4ccc-8ccc-333333333304";
  session.addPage(trashedDirectDoc, "Trashed Direct Target");
  session.entry(trashedDirectDoc).set("trash", true);
  const directPendingRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-direct-trash");
  attach(host.blocks, srcDb, directPendingRow);
  const directTrashWarnings = [];
  setCell(
    cells,
    "src-row-direct-trash",
    relCol,
    encodeProperty([{ id: trashedDirectDoc }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: directTrashWarnings,
      isMigrationWrite: false,
    }),
  );
  assert.ok(directTrashWarnings.some((w) => w.code === "relation_target_missing"));
  session.entry(trashedDirectDoc, true).set("trash", false);
  const directRestoredRep = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-direct-trash"]),
  );
  assert.equal(directRestoredRep.repairedRows, 1);
  assert.equal(directRestoredRep.remainingMissing.length, 0);
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-direct-trash", relCol), relCol).relation, [{ id: trashedDirectDoc }]);

  // 14.3 (Option a): affine_update_data_source refuses removing or renaming any column or option
  // referenced by a saved view filter (naming the view in validation_error), rather than rewriting filters.
  // Unrelated option/column updates and option color edits succeed without altering saved filters,
  // and native filters not written by this tool stay untouched with a view_filter_untouched warning.
  const runToolRaw = async (name, args) => {
    const prevOpen = ContractSession.open;
    ContractSession.open = async () => session;
    try {
      const res = await registered.get(name)(args);
      return { isError: res.isError === true, payload: res.structuredContent ?? JSON.parse(res.content[0].text) };
    } finally {
      ContractSession.open = prevOpen;
    }
  };
  const filtOptCol = columnFromInput("State", {
    type: "select",
    options: [
      { id: "st-a", name: "A", color: "blue" },
      { id: "st-b", name: "B", color: "red" },
      { id: "st-c", name: "C", color: "gray" },
    ],
  });
  const filtDb = newBlock("affine:database", { title: textValue("FiltDB"), columns: [titleCol, filtOptCol], cells: {}, views: [] }, "filt-db");
  attach(host.blocks, ensureNote(host.blocks), filtDb);
  const filtView = buildView(filtDb, {
    name: "ABView",
    type: "table",
    filter: { property: "State", select: { is_one_of: ["A", "B"] } },
  });
  filtDb.get("prop:views").push([filtView]);
  // Single-predicate view built by buildView must store an AFFiNE 0.27.5 FilterGroup (type === "group", conditions array).
  assert.equal(plain(filtView.get("filter"))?.type, "group");
  assert.equal(plain(filtView.get("filter"))?.conditions?.length, 1);
  const filtDsId = session.format({ kind: "block", docId: hostId, blockId: "filt-db" }).id;
  const filtViewId = session.format({ kind: "view", docId: hostId, blockId: "filt-db", viewId: filtView.get("id") }).id;
  // Deleting filtered option B must refuse atomically naming ABView and leave schema unchanged!
  const delFilteredOpt = await runToolRaw("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A" }, { id: "st-c", name: "C" }] } },
  });
  assert.equal(delFilteredOpt.isError, true);
  assert.equal(delFilteredOpt.payload.code, "validation_error");
  assert.ok(delFilteredOpt.payload.message.includes("ABView"), delFilteredOpt.payload.message);
  assert.equal(columnsOf(filtDb)[1].data.options.length, 3, "refused schema edit must not mutate columns");
  // Renaming filtered option A -> A2 must also refuse naming ABView!
  const renFilteredOpt = await runToolRaw("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A2" }, { id: "st-b", name: "B" }, { id: "st-c", name: "C" }] } },
  });
  assert.equal(renFilteredOpt.isError, true);
  assert.equal(renFilteredOpt.payload.code, "validation_error");
  assert.ok(renFilteredOpt.payload.message.includes("ABView"), renFilteredOpt.payload.message);
  // Deleting UNRELATED option C and recoloring A (same name, same ID) MUST succeed and leave ABView's filter intact!
  await runTool("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A", color: "green" }, { id: "st-b", name: "B" }] } },
  });
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: filtViewId })).filter, {
    property: "State",
    select: { is_one_of: ["A", "B"] },
  });
  // Removing filtered column State must refuse naming ABView!
  const rmFilteredCol = await runToolRaw("affine_update_data_source", {
    data_source_id: filtDsId,
    remove_properties: ["State"],
    user_confirmed: true,
  });
  assert.equal(rmFilteredCol.isError, true);
  assert.equal(rmFilteredCol.payload.code, "validation_error");
  assert.ok(rmFilteredCol.payload.message.includes("ABView"), rmFilteredCol.payload.message);
  // After updating the view filter first to drop B, removing option B succeeds cleanly!
  await runTool("affine_update_view", { view_id: filtViewId, filter: { property: "State", select: { is_one_of: ["A"] } } });
  await runTool("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A" }] } },
  });
  await runTool("affine_query_data_source", { view_id: filtViewId });
  await runTool("affine_update_view", { view_id: filtViewId, name: "AOnlyView" });

  // 14.3b: Preserved date.equals, mixed relation filters, base-commit { or: [] } upgrade parity,
  // and native-only nested AND(OR(), Kind = Alpha) untouched with view_filter_untouched warning!
  const f2MixRel = columnFromInput("Link", { type: "relation", relation: { data_source_id: `${hostId}:target-db` } });
  const f2MixSel = columnFromInput("Kind", {
    type: "select",
    options: [
      { id: "k-a", name: "Alpha" },
      { id: "k-b", name: "Beta" },
      { id: "k-c", name: "Gamma" },
    ],
  });
  const f2MixDate = columnFromInput("Due", { type: "date" });
  const f2MixDb = newBlock(
    "affine:database",
    { title: textValue("MixFiltDB"), columns: [titleCol, f2MixRel, f2MixSel, f2MixDate], cells: {}, views: [] },
    "mix-filt-db",
  );
  attach(host.blocks, ensureNote(host.blocks), f2MixDb);
  const mixDsId = session.format({ kind: "block", docId: hostId, blockId: "mix-filt-db" }).id;
  const mixCells = f2MixDb.get("prop:cells");
  const mixLinkTarget = pairTargetDocId;
  const mixRowSpecs = [
    { id: "mix-r1", docId: "55555555-eeee-4eee-8eee-555555555501", title: "Midnight Alpha", optId: "k-a", date: "2026-01-01", rel: [mixLinkTarget] },
    { id: "mix-r2", docId: "55555555-eeee-4eee-8eee-555555555502", title: "Noon Alpha", optId: "k-a", date: "2026-01-01T12:00:00.000Z", rel: [mixLinkTarget] },
    { id: "mix-r3", docId: "55555555-eeee-4eee-8eee-555555555503", title: "Other Gamma", optId: "k-c", date: "2026-01-05", rel: [] },
  ];
  for (const spec of mixRowSpecs) {
    session.addPage(spec.docId, spec.title);
    const rBlock = newBlock("affine:paragraph", { type: "text", text: textValue("") }, spec.id);
    attach(host.blocks, f2MixDb, rBlock);
    rBlock.get("prop:text").applyDelta([{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: spec.docId } } }]);
    rBlock.set("prop:contractDocId", spec.docId);
    session.entry(spec.docId).set("contractParent", { data_source_id: mixDsId });
    session.entry(spec.docId).set("contractRowId", spec.id);
    setCell(mixCells, spec.id, f2MixSel, spec.optId);
    setCell(mixCells, spec.id, f2MixDate, { start: spec.date, end: null });
    setCell(mixCells, spec.id, f2MixRel, {
      resolved: spec.rel.map((id) => ({ id })),
      slots: spec.rel.map((id) => ({ kind: "resolved", id, direct_doc_id: true })),
      hasPending: false,
    });
  }
  const mixDateView = buildView(f2MixDb, {
    name: "DateEq",
    type: "table",
    filter: {
      and: [
        { property: "Kind", select: { is_one_of: ["Alpha"] } },
        { property: "Due", date: { equals: "2026-01-01" } },
      ],
    },
  });
  const mixRelView = buildView(f2MixDb, {
    name: "MixRel",
    type: "table",
    filter: {
      and: [
        { property: "Link", relation: { contains: mixLinkTarget } },
        { property: "Kind", select: { is_one_of: ["Alpha"] } },
      ],
    },
  });
  // Base-commit { or: [] } view stores { type: "group", op: "or", conditions: [] } + contractFilter: { or: [] }!
  const legacyEmptyOrView = buildView(f2MixDb, {
    name: "LegacyEmptyOr",
    type: "table",
    filter: { or: [] },
  });
  // Native-only UI view (contractFilter: null) with nested AND(OR(), Kind = Gamma) matches 0 rows!
  const nativeNestedOrView = buildView(f2MixDb, { name: "NativeNestedEmptyOr", type: "table" });
  nativeNestedOrView.set("contractFilter", null);
  nativeNestedOrView.set(
    "filter",
    yValue({
      type: "group",
      op: "and",
      conditions: [
        { type: "group", op: "or", conditions: [] },
        { type: "filter", left: { type: "ref", name: f2MixSel.id }, function: "isOneOf", args: [{ type: "literal", value: ["k-c"] }] },
      ],
    }),
  );
  f2MixDb.get("prop:views").push([mixDateView, mixRelView, legacyEmptyOrView, nativeNestedOrView]);
  const mixDateViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: mixDateView.get("id") }).id;
  const mixRelViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: mixRelView.get("id") }).id;
  const legacyEmptyOrViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: legacyEmptyOrView.get("id") }).id;
  const nativeNestedOrViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: nativeNestedOrView.get("id") }).id;

  assert.deepEqual((await runTool("affine_query_data_source", { view_id: mixDateViewId })).results.map((r) => r.id), ["55555555-eeee-4eee-8eee-555555555501"]);
  assert.equal((await runTool("affine_query_data_source", { view_id: legacyEmptyOrViewId })).results.length, 0);
  assert.equal((await runTool("affine_query_data_source", { view_id: nativeNestedOrViewId })).results.length, 0);
  // Deleting Gamma (referenced by native-only view NativeNestedEmptyOr) refuses naming NativeNestedEmptyOr!
  const delNativeOpt = await runToolRaw("affine_update_data_source", {
    data_source_id: mixDsId,
    update_properties: { Kind: { options: [{ id: "k-a", name: "Alpha" }, { id: "k-b", name: "Beta" }] } },
  });
  assert.equal(delNativeOpt.isError, true);
  assert.ok(delNativeOpt.payload.message.includes("NativeNestedEmptyOr"), delNativeOpt.payload.message);
  // Removing Link (referenced by MixRel) refuses naming MixRel!
  const rmRelCol = await runToolRaw("affine_update_data_source", {
    data_source_id: mixDsId,
    remove_properties: ["Link"],
    user_confirmed: true,
  });
  assert.equal(rmRelCol.isError, true);
  assert.ok(rmRelCol.payload.message.includes("MixRel"), rmRelCol.payload.message);
  // Renaming Gamma (referenced by native-only view NativeNestedEmptyOr) OR renaming Kind must also refuse naming NativeNestedEmptyOr!
  const renNativeOpt = await runToolRaw("affine_update_data_source", {
    data_source_id: mixDsId,
    update_properties: {
      Kind: {
        options: [
          { id: "k-a", name: "Alpha" },
          { id: "k-b", name: "Beta" },
          { id: "k-c", name: "Gamma2" },
        ],
      },
    },
  });
  assert.equal(renNativeOpt.isError, true);
  assert.ok(renNativeOpt.payload.message.includes("NativeNestedEmptyOr"), renNativeOpt.payload.message);
  // Deleting unused Beta and adding ExtraNote MUST succeed, emit view_filter_untouched for NativeNestedEmptyOr,
  // leave all filters intact, and keep exact row counts!
  const unrelatedUpd = await runTool("affine_update_data_source", {
    data_source_id: mixDsId,
    add_properties: { ExtraNote: { type: "rich_text" } },
    update_properties: {
      Kind: {
        options: [
          { id: "k-a", name: "Alpha" },
          { id: "k-c", name: "Gamma" },
        ],
      },
    },
  });
  assert.ok(
    unrelatedUpd.warnings.some((w) => w.code === "view_filter_untouched" && w.message.includes("NativeNestedEmptyOr")),
    `expected view_filter_untouched warning: ${JSON.stringify(unrelatedUpd.warnings)}`,
  );
  assert.deepEqual((await runTool("affine_query_data_source", { view_id: mixDateViewId })).results.map((r) => r.id), ["55555555-eeee-4eee-8eee-555555555501"]);
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: legacyEmptyOrViewId })).filter, { or: [] });
  assert.equal((await runTool("affine_query_data_source", { view_id: legacyEmptyOrViewId })).results.length, 0);
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: nativeNestedOrViewId })).filter, {
    and: [{ or: [] }, { property: "Kind", select: { equals: "Gamma" } }],
  });
  assert.equal((await runTool("affine_query_data_source", { view_id: nativeNestedOrViewId })).results.length, 0);
  // Root empty native OR group still decodes to null (matching AFFiNE 0.27.5 isShow short-circuit)!
  assert.equal(decodeNativeFilter({ type: "group", op: "or", conditions: [] }, [titleCol, f2MixSel]), null);

  // 14.3d: Real persisted-snapshot failure injection for affine_create_pages + linkRow across all 3 failure cuts:
  // Cut A (s.save(id) saveMeta fails), Cut B (linkRow DB doc push fails -> zero-orphan adopt-on-retry),
  // Cut C (linkRow DB doc push succeeds, linkRow saveMeta fails -> mapping + row ALREADY persisted, repair succeeds, retry refuses duplicate!).
  {
    const persisted = new Map();
    const snap = (doc) => Y.encodeStateAsUpdate(doc);
    const makePersistedSession = ({ failPushDocId = null, failMetaOnCall = null } = {}) => {
      const mDoc = new Y.Doc();
      if (persisted.has(ws)) Y.applyUpdate(mDoc, persisted.get(ws));
      const mMap = mDoc.getMap("meta");
      if (!mMap.get("pages")) mMap.set("pages", new Y.Array());
      const loadedMap = new Map();
      let metaCalls = 0;
      const s2 = {
        workspaceId: ws,
        baseUrl: "http://127.0.0.1:3010",
        meta: mMap,
        writeAttempts: 0,
        warnings: [],
        ref: (input) => parseContractRef(input, ws),
        pageRef: (input) => parseContractRef(input, ws),
        format: (r) => formatContractRef(r, ws, "http://127.0.0.1:3010"),
        pages: () => mMap.get("pages").toArray(),
        entry(id) {
          return mMap.get("pages").toArray().find((p) => p.get("id") === id);
        },
        async load(id) {
          if (!loadedMap.has(id)) {
            const d = new Y.Doc();
            if (persisted.has(id)) Y.applyUpdate(d, persisted.get(id));
            loadedMap.set(id, { doc: d, blocks: d.getMap("blocks") });
          }
          return loadedMap.get(id);
        },
        async create(title, id = `row-${Math.random().toString(36).slice(2, 10)}`) {
          const d = new Y.Doc();
          const blocks = d.getMap("blocks");
          blocks.set(`root-${id}`, newBlock("affine:page", { title: textValue(title) }, `root-${id}`));
          const entry = new Y.Map();
          mMap.get("pages").push([entry]);
          entry.set("id", id);
          entry.set("title", title);
          loadedMap.set(id, { doc: d, blocks });
          return { id, loaded: loadedMap.get(id) };
        },
        async database(input) {
          const r = parseContractRef(input, ws);
          const l = await s2.load(r.docId);
          return { ref: r, loaded: l, block: l.blocks.get(r.blockId) };
        },
        async save(docId) {
          s2.writeAttempts++;
          if (docId === failPushDocId) throw new Error(`injected transport failure pushing ${docId}`);
          const l = loadedMap.get(docId);
          if (l) persisted.set(docId, snap(l.doc));
          // Match ContractSession.save: saveMeta runs ONLY AFTER doc push succeeds!
          await s2.saveMeta();
        },
        async saveMeta() {
          s2.writeAttempts++;
          metaCalls++;
          if (metaCalls === failMetaOnCall) throw new Error(`injected metadata push timeout on call #${metaCalls}`);
          persisted.set(ws, snap(mDoc));
        },
        close() {
          for (const l of loadedMap.values()) l.doc.destroy();
          mDoc.destroy();
        },
      };
      return s2;
    };
    const fwdHost = "66666666-ffff-4fff-8fff-666666666601";
    const refHost = "66666666-ffff-4fff-8fff-666666666602";
    const seed = makePersistedSession();
    const { loaded: fwdL } = await seed.create("FwdHost", fwdHost);
    const tCol = columnFromInput("Name", { type: "title" });
    const fCol = columnFromInput("Related", { type: "relation", relation: { data_source_id: `${fwdHost}:fdb` } });
    const fDb = newBlock("affine:database", { title: textValue("FDB"), columns: [tCol, fCol], cells: {}, views: [] }, "fdb");
    attach(fwdL.blocks, ensureNote(fwdL.blocks), fDb);
    await seed.save(fwdHost);
    const { loaded: refL } = await seed.create("RefHost", refHost);
    const refTitle = columnFromInput("Title", { type: "title" });
    const refLink = columnFromInput("Signals", { type: "relation", relation: { data_source_id: `${fwdHost}:fdb` } });
    const refDb = newBlock("affine:database", { title: textValue("RefDB"), columns: [refTitle, refLink], cells: {}, views: [] }, "rdb");
    attach(refL.blocks, ensureNote(refL.blocks), refDb);
    await seed.save(refHost);
    seed.close();

    const runWith = async (sInst, toolName, args) => {
      const prev = ContractSession.open;
      ContractSession.open = async () => sInst;
      try {
        const res = await registered.get(toolName)(args);
        return { isError: res.isError === true, payload: res.structuredContent ?? JSON.parse(res.content[0].text) };
      } finally {
        ContractSession.open = prev;
      }
    };

    // Cut A: s.save(id)'s workspace metadata push fails (#1) -> 0 rows, 0 mappings -> retry succeeds with 1 row & its mapping!
    const cutASrc = "7777777788889999aaaabbbbcccc000a";
    const cutA = makePersistedSession({ failMetaOnCall: 1 });
    const cutARes = await runWith(cutA, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: cutASrc, properties: { Name: { title: [{ text: { content: "CutA Row" } }] } } }],
    });
    assert.equal(cutARes.isError, false);
    assert.ok(cutARes.payload.warnings?.some((w) => w.code === "partial_write"));
    cutA.close();
    const afterCutA = makePersistedSession();
    assert.equal((await afterCutA.database(`${fwdHost}:fdb`)).block.get("sys:children").length, 0);
    assert.equal(readSourceIdMap(afterCutA)[normalizeSourceId(cutASrc)], undefined);
    const cutARetry = await runWith(afterCutA, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: cutASrc, properties: { Name: { title: [{ text: { content: "CutA Row" } }] } } }],
    });
    assert.equal(cutARetry.isError, false);
    assert.equal((await afterCutA.database(`${fwdHost}:fdb`)).block.get("sys:children").length, 1);
    assert.equal(readSourceIdMap(afterCutA)[normalizeSourceId(cutASrc)], cutARetry.payload.pages[0].id);
    afterCutA.close();

    // Cut B: s.save(id) succeeds, linkRow's DB doc push fails -> retry ADOPTS existing page+rowId (0 orphan pages, 1 new row, 1 mapping)!
    const cutBSrc = "7777777788889999aaaabbbbcccc000b";
    const cutB = makePersistedSession({ failPushDocId: fwdHost });
    const cutBRes = await runWith(cutB, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: cutBSrc, properties: { Name: { title: [{ text: { content: "CutB Row" } }] } } }],
    });
    assert.equal(cutBRes.isError, false);
    assert.ok(cutBRes.payload.warnings?.some((w) => w.code === "partial_write"));
    const cutBDocId = cutBRes.payload.pages[0].id;
    cutB.close();
    const afterCutB = makePersistedSession();
    const pagesBeforeCutBRetry = afterCutB.pages().length;
    assert.equal((await afterCutB.database(`${fwdHost}:fdb`)).block.get("sys:children").length, 1);
    assert.equal(readSourceIdMap(afterCutB)[normalizeSourceId(cutBSrc)], cutBDocId);
    const cutBRetry = await runWith(afterCutB, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: cutBSrc, properties: { Name: { title: [{ text: { content: "CutB Row" } }] } } }],
    });
    assert.equal(cutBRetry.isError, false);
    assert.equal(cutBRetry.payload.pages[0].id, cutBDocId, "retry after Cut B must adopt the unlinked page instead of creating an orphan");
    assert.equal(afterCutB.pages().length, pagesBeforeCutBRetry, "adopt-on-retry must create zero orphaned pages");
    assert.equal((await afterCutB.database(`${fwdHost}:fdb`)).block.get("sys:children").length, 2);
    assert.equal(readSourceIdMap(afterCutB)[normalizeSourceId(cutBSrc)], cutBDocId);
    afterCutB.close();

    // Cut C (AEK-416 Blocker #1): DB doc push succeeds, then linkRow's workspace metadata push (#2) times out!
    // Pre-seed a pending relation in RefDB pointing to cutCSrc (late Research Evidence & Signals target).
    const cutCSrc = "7777777788889999aaaabbbbcccc000c";
    const seedPending = makePersistedSession();
    const pendRes = await runWith(seedPending, "affine_create_pages", {
      parent: { data_source_id: `${refHost}:rdb` },
      pages: [{ source_id: "7777777788889999aaaabbbbcccc0099", properties: { Title: { title: [{ text: { content: "Waiter" } }] }, Signals: { relation: [{ source_id: cutCSrc }] } } }],
    });
    assert.equal(pendRes.isError, false);
    assert.ok(pendRes.payload.warnings?.some((w) => w.code === "relation_target_missing"));
    seedPending.close();

    const cutC = makePersistedSession({ failMetaOnCall: 2 });
    const cutCRes = await runWith(cutC, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: cutCSrc, properties: { Name: { title: [{ text: { content: "CutC Late Signal" } }] } } }],
    });
    assert.equal(cutCRes.isError, false);
    assert.ok(cutCRes.payload.warnings?.some((w) => w.code === "partial_write"));
    const cutCDocId = cutCRes.payload.pages[0].id;
    cutC.close();

    // Fresh session MUST ALREADY see BOTH the persisted row AND its source_id mapping, repair_relations MUST resolve it,
    // and retrying the exact same affine_create_pages call MUST refuse to create a duplicate row!
    const afterCutC = makePersistedSession();
    const fDbAfterC = await afterCutC.database(`${fwdHost}:fdb`);
    assert.equal(fDbAfterC.block.get("sys:children").length, 3, "Cut C row must be persisted once");
    assert.equal(readSourceIdMap(afterCutC)[normalizeSourceId(cutCSrc)], cutCDocId, "Cut C source_id mapping must already be persisted (AC1)");
    assert.deepEqual(afterCutC.entry(cutCDocId)?.get("contractParent"), { data_source_id: `${fwdHost}:fdb` });
    assert.ok(typeof afterCutC.entry(cutCDocId)?.get("contractRowId") === "string");
    const repairAfterC = await runWith(afterCutC, "affine_update_data_source", {
      data_source_id: `${refHost}:rdb`,
      repair_relations: true,
    });
    assert.equal(repairAfterC.isError, false);
    assert.equal(repairAfterC.payload.repaired_rows, 1, "repair_relations must immediately resolve Cut C target (AC2)");
    assert.equal(repairAfterC.payload.resolved_links, 1);
    assert.deepEqual(repairAfterC.payload.remaining_missing, []);
    const cutCRetry = await runWith(afterCutC, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: cutCSrc, properties: { Name: { title: [{ text: { content: "CutC Late Signal" } }] } } }],
    });
    assert.equal(cutCRetry.isError, true, "retrying same affine_create_pages after Cut C must refuse duplicate row");
    assert.equal(cutCRetry.payload.code, "validation_error");
    assert.equal(fDbAfterC.block.get("sys:children").length, 3, "no duplicate row may be created on retry");
    assert.equal(readSourceIdMap(afterCutC)[normalizeSourceId(cutCSrc)], cutCDocId);
    afterCutC.close();
  }

  // 14.3c (Sol review Finding 3): Attachment order keys must be valid fractional-indexing 3.2.0 keys ("a0", "a1", ..., "az", "b00")
  // with NO trailing zeros in fractional part, and readback must sort by strict ASCII code-point order ('Z' < 'a')!
  const { propertyCodecs } = await import("../../dist/contract/properties.js");
  const manyFiles = Array.from({ length: 65 }, (_, i) => ({ ref: `file://k${i}`, key: `k${i}`, name: `f${i}.png`, mime: "image/png" }));
  const storedFiles = propertyCodecs.files.store(manyFiles).value;
  assert.equal(storedFiles.k0.order, "a0");
  assert.equal(storedFiles.k1.order, "a1");
  assert.equal(storedFiles.k10.order, "aA");
  assert.equal(storedFiles.k35.order, "aZ");
  assert.equal(storedFiles.k36.order, "aa");
  assert.equal(storedFiles.k61.order, "az");
  assert.equal(storedFiles.k62.order, "b00");
  assert.equal(storedFiles.k64.order, "b02");
  // Verify strict code-point decode ordering ('aZ' precedes 'aa', whereas localeCompare puts 'aa' before 'aZ'!)
  const decodedFiles = propertyCodecs.files.decode(
    {
      second: { id: "second", name: "b.png", order: "aa" },
      first: { id: "first", name: "a.png", order: "aZ" },
    },
    columnFromInput("OrderFiles", { type: "files" }),
    {},
  );
  assert.deepEqual(decodedFiles, ["file://first", "file://second"]);

  // 14.4 (Major 4): Native containsAll / doesNotContainAll preserve AND semantics, and empty operand lists match AFFiNE 0.27.5 unrestricted semantics!
  const tagsCol = columnFromInput("Tags", {
    type: "multi_select",
    options: [
      { id: "tg-a", name: "A" },
      { id: "tg-b", name: "B" },
    ],
  });
  const nativeContainsAll = {
    type: "filter",
    left: { type: "ref", name: tagsCol.id },
    function: "containsAll",
    args: [{ type: "literal", value: ["tg-a", "tg-b"] }],
  };
  const decodedAll = decodeNativeFilter(nativeContainsAll, [tagsCol]);
  assert.deepEqual(decodedAll, { property: "Tags", multi_select: { contains_all: ["A", "B"] } });
  const compiledAll = compileFilter(decodedAll, [tagsCol]);
  assert.equal(compiledAll.test({ Tags: { multi_select: [{ name: "A" }] } }), false);
  assert.equal(compiledAll.test({ Tags: { multi_select: [{ name: "A" }, { name: "B" }] } }), true);
  assert.deepEqual(compiledAll.native(), nativeContainsAll);
  const nativeNotAll = { ...nativeContainsAll, function: "doesNotContainAll" };
  const decodedNotAll = decodeNativeFilter(nativeNotAll, [tagsCol]);
  assert.deepEqual(decodedNotAll, { property: "Tags", multi_select: { does_not_contain_all: ["A", "B"] } });
  assert.equal(compileFilter(decodedNotAll, [tagsCol]).test({ Tags: { multi_select: [{ name: "A" }] } }), true);
  assert.equal(compileFilter(decodedNotAll, [tagsCol]).test({ Tags: { multi_select: [{ name: "A" }, { name: "B" }] } }), false);
  // Empty positive operand lists match unrestricted (AFFiNE 0.27.5 !t.length => true), and OR(empty, X) collapses to null!
  assert.equal(compileFilter({ property: "State", select: { is_one_of: [] } }, [filtOptCol]).test({ State: { select: null } }), true);
  assert.equal(compileFilter({ property: "Tags", multi_select: { contains_one_of: [] } }, [tagsCol]).test({ Tags: { multi_select: [] } }), true);
  assert.equal(
    decodeNativeFilter(
      {
        type: "group",
        op: "or",
        conditions: [
          { type: "filter", left: { type: "ref", name: tagsCol.id }, function: "containsOneOf", args: [{ type: "literal", value: [] }] },
          { type: "filter", left: { type: "ref", name: filtOptCol.id }, function: "isOneOf", args: [{ type: "literal", value: ["st-a"] }] },
        ],
      },
      [tagsCol, filtOptCol],
    ),
    null,
  );

  // 14.5 (Major 5): affine_create_database position rejects anchors whose parent is affine:list or affine:paragraph (only affine:note allowed)!
  const listBlock = newBlock("affine:list", { type: "bulleted", text: textValue("List item") }, "pos-list");
  const nestedPara = newBlock("affine:paragraph", { type: "text", text: textValue("Nested under list") }, "pos-nested-para");
  attach(host.blocks, ensureNote(host.blocks), listBlock);
  attach(host.blocks, listBlock, nestedPara);
  const prevOpenForPos = ContractSession.open;
  ContractSession.open = async () => session;
  try {
    const badPosRes = await registered.get("affine_create_database")({
      parent: { page_id: hostId },
      title: "BadNested",
      is_inline: true,
      properties: { Name: { type: "title" } },
      position: { after_block_id: `${hostId}:pos-nested-para` },
    });
    const badPosErr = JSON.parse(badPosRes.content[0].text);
    assert.equal(badPosRes.isError, true, "anchor inside affine:list must reject");
    assert.equal(badPosErr.code, "validation_error");
    assert.ok(badPosErr.message.includes("affine:list"), `expected affine:list rejection, got: ${badPosErr.message}`);
  } finally {
    ContractSession.open = prevOpenForPos;
  }

  // 14.6 (Minor 1): Orphaned (unreachable) image block must NOT suppress attachment_blob_unreferenced!
  const orphanRowDoc = "33333333-cccc-4ccc-8ccc-333333333305";
  const filesCol = columnFromInput("Media", { type: "files" });
  const filesDb = newBlock("affine:database", { title: textValue("FilesDB"), columns: [titleCol, filesCol], cells: {}, views: [] }, "files-db");
  attach(host.blocks, ensureNote(host.blocks), filesDb);
  const filesDsId = session.format({ kind: "block", docId: hostId, blockId: "files-db" }).id;
  session.addPage(orphanRowDoc, "Orphan Media Row");
  const orphanLoaded = await session.load(orphanRowDoc);
  ensureNote(orphanLoaded.blocks);
  // Put a detached/orphaned affine:image in blocks map (NOT attached to page root's sys:children)!
  const orphanImg = newBlock("affine:image", { sourceId: "blob-orphan-1" }, "detached-img");
  orphanLoaded.blocks.set("detached-img", orphanImg);
  const orphanDbRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "files-row-1");
  orphanDbRow.set("prop:contractDocId", orphanRowDoc);
  attach(host.blocks, filesDb, orphanDbRow);
  session.entry(orphanRowDoc).set("contractParent", { data_source_id: filesDsId });
  session.entry(orphanRowDoc).set("contractRowId", "files-row-1");
  stubFileKey = () => "blob-orphan-1";
  stubFileInfo = () => ({ key: "blob-orphan-1", name: "orphan.png", mime: "image/png" });
  const orphanUpd = await runTool("affine_update_page", {
    page_id: orphanRowDoc,
    command: "update_properties",
    properties: { Media: { files: ["file://up-1"] } },
  });
  assert.ok(
    orphanUpd.warnings?.some((w) => w.code === "attachment_blob_unreferenced"),
    `orphaned image block must not suppress attachment_blob_unreferenced: ${JSON.stringify(orphanUpd.warnings)}`,
  );
  // Once attached under the page's note (reachable from affine:page root), attachment_blob_unreferenced clears!
  ensureNote(orphanLoaded.blocks).get("sys:children").push(["detached-img"]);
  const attachedUpd = await runTool("affine_update_page", {
    page_id: orphanRowDoc,
    command: "update_properties",
    properties: { Media: { files: ["file://up-1"] } },
  });
  assert.ok(
    !(attachedUpd.warnings ?? []).some((w) => w.code === "attachment_blob_unreferenced"),
    `reachable image block should suppress attachment_blob_unreferenced: ${JSON.stringify(attachedUpd.warnings)}`,
  );

  // 14.7 (Minor 2): Encoding a 64-target relation via affine_update_page scans session.pages() ONCE (not 64 times)!
  const batchTargets = [];
  for (let i = 0; i < 64; i++) {
    const tid = `44444444-dddd-4ddd-8ddd-${String(i).padStart(12, "0")}`;
    session.addPage(tid, `T${i}`);
    batchTargets.push({ id: tid });
  }
  const scanRowDoc = "33333333-cccc-4ccc-8ccc-333333333306";
  session.addPage(scanRowDoc, "Scan64 Row");
  const scanLoaded = await session.load(scanRowDoc);
  ensureNote(scanLoaded.blocks);
  const scanRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-scan64");
  scanRow.set("prop:contractDocId", scanRowDoc);
  attach(host.blocks, srcDb, scanRow);
  session.entry(scanRowDoc).set("contractParent", { data_source_id: `${hostId}:src-db` });
  session.entry(scanRowDoc).set("contractRowId", "src-row-scan64");
  const simpleRelCol = columnFromInput("PlainLinks", { type: "relation", relation: { data_source_id: `${hostId}:target-db` } });
  srcDb.get("prop:columns").push([yValue(simpleRelCol)]);
  let pagesScanCount = 0;
  const origPages64 = session.pages.bind(session);
  session.pages = () => {
    pagesScanCount++;
    return origPages64();
  };
  await runTool("affine_update_page", {
    page_id: scanRowDoc,
    command: "update_properties",
    properties: { PlainLinks: { relation: batchTargets } },
  });
  session.pages = origPages64;
  assert.ok(pagesScanCount <= 2, `64-target relation write should scan pages O(1) times, scanned ${pagesScanCount} times`);

  // 14.8 (Sol edcc475 & a36fd85 findings):
  // Explicit AFFiNE { id: pageA } binds directly to pageA even if source_id pageA is mapped to pageB!
  const colPageA = "77777777-aaaa-4aaa-8aaa-777777777701";
  const colPageB = "77777777-aaaa-4aaa-8aaa-777777777702";
  session.addPage(colPageA, "Direct Page A");
  session.addPage(colPageB, "Mapped Page B");
  recordSourceId(session, colPageA, colPageB);
  const directRes = resolveRelationTarget(session, { id: colPageA });
  assert.deepEqual(directRes, { kind: "resolved", id: colPageA, via_map: false });
  const explicitSrcRes = resolveRelationTarget(session, { source_id: colPageA });
  assert.deepEqual(explicitSrcRes, { kind: "resolved", id: colPageB, source_id: colPageA, via_map: true });
  // Sol a36fd85 Finding 2: Mixed-ID collision [{ source_id: A }, { id: A }] while A is trashed must NOT drop the direct slot during repair!
  session.entry(colPageA).set("trash", true);
  assert.deepEqual(resolveRelationTarget(session, { id: colPageA }), {
    kind: "pending",
    source_id: colPageA,
    direct_doc_id: true,
  });
  const mixColRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-mix-collision");
  attach(host.blocks, srcDb, mixColRow);
  setCell(
    cells,
    "src-row-mix-collision",
    relCol,
    encodeProperty([{ source_id: colPageA }, { id: colPageA }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  // Repair while A is trashed must keep both resolved B and pending direct A!
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-mix-collision"]),
  );
  // Restore A and repair again -> cell must link BOTH [B, A]!
  session.entry(colPageA, true).set("trash", false);
  const mixColRep = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-mix-collision"]),
  );
  assert.equal(mixColRep.repairedRows, 1);
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-mix-collision", relCol), relCol).relation, [
    { id: colPageB },
    { id: colPageA },
  ]);

  // Released source_id on a trashed -> reassigned -> restored row stays free for new imports!
  const relSrcDb = newBlock(
    "affine:database",
    { title: textValue("ReleasedSrcDB"), columns: [titleCol], cells: {}, views: [] },
    "released-src-db",
  );
  attach(host.blocks, ensureNote(host.blocks), relSrcDb);
  const relSrcDsId = session.format({ kind: "block", docId: hostId, blockId: "released-src-db" }).id;
  const releasedSrc = "abab1111222233334444555566667777";
  const reassignedSrc = "abab1111222233334444555566668888";
  const rowACreate = await runTool("affine_create_pages", {
    parent: { data_source_id: relSrcDsId },
    pages: [{ source_id: releasedSrc, properties: { Name: { title: [{ text: { content: "Row A" } }] } } }],
  });
  const rowADocId = rowACreate.pages[0].id;
  session.entry(rowADocId).set("trash", true);
  const rowBCreate = await runTool("affine_create_pages", {
    parent: { data_source_id: relSrcDsId },
    pages: [{ source_id: releasedSrc, properties: { Name: { title: [{ text: { content: "Row B" } }] } } }],
  });
  const rowBDocId = rowBCreate.pages[0].id;
  await runTool("affine_update_page", {
    page_id: rowBDocId,
    command: "update_properties",
    source_id: reassignedSrc,
    properties: {},
  });
  session.entry(rowADocId, true).set("trash", false);
  await runTool("affine_update_data_source", { data_source_id: relSrcDsId, repair_relations: true });
  assert.equal(readSourceIdMap(session)[normalizeSourceId(releasedSrc)], undefined);
  const rowCCreate = await runTool("affine_create_pages", {
    parent: { data_source_id: relSrcDsId },
    pages: [{ source_id: releasedSrc, properties: { Name: { title: [{ text: { content: "Row C" } }] } } }],
  });
  assert.equal(readSourceIdMap(session)[normalizeSourceId(releasedSrc)], rowCCreate.pages[0].id);

  // Sol a36fd85 Finding 3: validateSourceIdAvailable performs a keyed Y.Map.get lookup (never iterates full meta)!
  const origMetaEntries = session.meta.entries.bind(session.meta);
  let metaFullScans = 0;
  session.meta.entries = () => {
    metaFullScans++;
    return origMetaEntries();
  };
  validateSourceIdAvailable(session, "99999999-0000-4000-8000-000000000099");
  session.meta.entries = origMetaEntries;
  assert.equal(metaFullScans, 0, "validateSourceIdAvailable must use keyed lookup, not full meta scan");

  // Sol abeff62 Finding 1: When { source_id: S } and { id: A } BOTH initially resolve to A,
  // later remapping S -> B and restoring A must yield BOTH [B, A] (direct identity never lost in dedupeSlots)!
  const sameInitSrc = "dede1111222233334444555566667777";
  const sameInitA = "99999999-aaaa-4aaa-8aaa-999999999901";
  const sameInitB = "99999999-aaaa-4aaa-8aaa-999999999902";
  session.addPage(sameInitA, "SameInit A");
  session.addPage(sameInitB, "SameInit B");
  recordSourceId(session, sameInitSrc, sameInitA);
  const sameInitRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-same-init");
  attach(host.blocks, srcDb, sameInitRow);
  setCell(
    cells,
    "src-row-same-init",
    relCol,
    encodeProperty([{ source_id: sameInitSrc }, { id: sameInitA }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  // Display renders single [A], while logical slots retain BOTH source:S and direct:A!
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-same-init", relCol), relCol).relation, [{ id: sameInitA }]);
  // Trash A, remap S -> B, repair while A is trashed, restore A, repair again -> must link [B, A]!
  session.entry(sameInitA).set("trash", true);
  recordSourceId(session, sameInitSrc, sameInitB);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-same-init"]),
  );
  session.entry(sameInitA, true).set("trash", false);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-same-init"]),
  );
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-same-init", relCol), relCol).relation, [
    { id: sameInitB },
    { id: sameInitA },
  ]);

  // Sol abeff62 Finding 2: Concurrent first imports on two sessions forked from the exact same workspace snapshot
  // merge via flat root meta keys without LWW clobber — BOTH source_id mappings survive!
  {
    const baseMeta = new Y.Doc();
    baseMeta.getMap("meta").set("pages", new Y.Array());
    const baseSnap = Y.encodeStateAsUpdate(baseMeta);
    const makeFork = () => {
      const d = new Y.Doc();
      Y.applyUpdate(d, baseSnap);
      const m = d.getMap("meta");
      const ps = m.get("pages");
      const sFork = {
        workspaceId: ws,
        meta: m,
        ref: (id) => parseContractRef(id, ws),
        pages: () => ps.toArray(),
        entry: (docId) => ps.toArray().find((x) => x.get("id") === docId),
        addPage(docId, title) {
          ps.push([makeWorkspacePageEntry(docId, title)]);
        },
      };
      return { doc: d, s: sFork };
    };
    const f1 = makeFork();
    const f2 = makeFork();
    const cDoc1 = "11111111-cccc-4ccc-8ccc-111111111101";
    const cDoc2 = "11111111-cccc-4ccc-8ccc-111111111102";
    const cSrc1 = "cafe1111222233334444555566660001";
    const cSrc2 = "cafe1111222233334444555566660002";
    f1.s.addPage(cDoc1, "Concurrent 1");
    recordSourceId(f1.s, cSrc1, cDoc1);
    f2.s.addPage(cDoc2, "Concurrent 2");
    recordSourceId(f2.s, cSrc2, cDoc2);
    const u1 = Y.encodeStateAsUpdate(f1.doc);
    const u2 = Y.encodeStateAsUpdate(f2.doc);
    Y.applyUpdate(f1.doc, u2);
    Y.applyUpdate(f2.doc, u1);
    for (const merged of [f1.s, f2.s]) {
      assert.equal(resolveRelationTarget(merged, { source_id: cSrc1 }).id, cDoc1);
      assert.equal(resolveRelationTarget(merged, { source_id: cSrc2 }).id, cDoc2);
      assert.equal(readSourceIdMap(merged)[normalizeSourceId(cSrc1)], cDoc1);
      assert.equal(readSourceIdMap(merged)[normalizeSourceId(cSrc2)], cDoc2);
    }
    baseMeta.destroy();
    f1.doc.destroy();
    f2.doc.destroy();
  }

  // Sol abeff62 Finding 3: Base-commit saved filter with option-name/option-ID collision preserves matching row AND refuses column rename!
  {
    const legCol = columnFromInput("Col", {
      type: "select",
      options: [
        { id: "opt-b", name: "Beta" },
        { id: "opt-a", name: "opt-b" },
      ],
    });
    const legDb = newBlock("affine:database", { title: textValue("LegacyCollideDB"), columns: [titleCol, legCol], cells: {}, views: [] }, "leg-col-db");
    attach(host.blocks, ensureNote(host.blocks), legDb);
    const legDsId = session.format({ kind: "block", docId: hostId, blockId: "leg-col-db" }).id;
    const legCells = legDb.get("prop:cells");
    const rowOptA = "99999999-dddd-4ddd-8ddd-999999999901";
    const rowOptB = "99999999-dddd-4ddd-8ddd-999999999902";
    for (const [docId, rowId, title, optId] of [
      [rowOptA, "leg-r1", "Row Named opt-b", "opt-a"],
      [rowOptB, "leg-r2", "Row Beta", "opt-b"],
    ]) {
      session.addPage(docId, title);
      const rb = newBlock("affine:paragraph", { type: "text", text: textValue("") }, rowId);
      rb.set("prop:contractDocId", docId);
      attach(host.blocks, legDb, rb);
      session.entry(docId).set("contractParent", { data_source_id: legDsId });
      session.entry(docId).set("contractRowId", rowId);
      setCell(legCells, rowId, legCol, optId);
    }
    // Simulate exact base-commit saved view where optionsFor(c).find(o => o.id === v || o.name === v) picked "opt-b" natively
    // while contractFilter holds { equals: "opt-b" } (matching Row Named opt-b)!
    const legView = buildView(legDb, { name: "LegacyCollideView", type: "table" });
    legView.set("contractFilter", yValue({ property: "Col", select: { equals: "opt-b" } }));
    legView.set(
      "filter",
      yValue({ type: "filter", left: { type: "ref", name: legCol.id }, function: "isOneOf", args: [{ type: "literal", value: ["opt-b"] }] }),
    );
    legDb.get("prop:views").push([legView]);
    const legViewId = session.format({ kind: "view", docId: hostId, blockId: "leg-col-db", viewId: legView.get("id") }).id;
    assert.deepEqual((await runTool("affine_fetch_view", { view_id: legViewId })).filter, {
      property: "Col",
      select: { equals: "opt-b" },
    });
    assert.deepEqual(
      (await runTool("affine_query_data_source", { view_id: legViewId })).results.map((r) => r.id),
      [rowOptA],
      "legacy collision filter must keep matching Row Named opt-b, not switch to Beta",
    );
    // Renaming Col must refuse naming LegacyCollideView (not bypass with view_filter_untouched)!
    const legRenameRes = await runToolRaw("affine_update_data_source", {
      data_source_id: legDsId,
      update_properties: { Col: { name: "RenamedCol" } },
    });
    assert.equal(legRenameRes.isError, true);
    assert.equal(legRenameRes.payload.code, "validation_error");
    assert.ok(legRenameRes.payload.message.includes("LegacyCollideView"), legRenameRes.payload.message);

    // Sol abeff62 Finding 4: Retyping a filtered column must name the saved view in validation_error and leave schema unchanged!
    const legRetypeRes = await runToolRaw("affine_update_data_source", {
      data_source_id: legDsId,
      update_properties: { Col: { type: "rich_text" } },
    });
    assert.equal(legRetypeRes.isError, true);
    assert.equal(legRetypeRes.payload.code, "validation_error");
    assert.ok(legRetypeRes.payload.message.includes("LegacyCollideView"), legRetypeRes.payload.message);
    assert.equal(columnsOf(legDb)[1].type, "select");
  }

  // Legacy rich-text files column does NOT emit file_external_url_not_stored warning when writing external URLs!
  const legacyExtWarnings = [];
  const legacyExtCol = { id: "col-legacy-ext", name: "LegacyFiles", type: "rich-text", data: { contractType: "files" } };
  encodeProperty([{ name: "remote.png", external: { url: "https://example.com/remote.png" } }], legacyExtCol, {
    warnings: legacyExtWarnings,
  });
  assert.equal(
    legacyExtWarnings.some((w) => w.code === "file_external_url_not_stored"),
    false,
    `legacy rich-text files column should not emit file_external_url_not_stored: ${JSON.stringify(legacyExtWarnings)}`,
  );

  // child_page entries in affine_get_block_children expose block_id alongside page id
  const childDocId = "99999999-9999-4999-8999-999999999998";
  session.addPage(childDocId, "Child Subpage");
  session.pages().find((p) => p.get("id") === childDocId).set("contractParent", { type: "page_id", page_id: hostId });
  const childDoc = await session.load(childDocId);
  ensureNote(childDoc.blocks);
  const linkBlock = newBlock("affine:embed-linked-doc", { pageId: childDocId }, "child-link-block");
  attach(host.blocks, ensureNote(host.blocks), linkBlock);
  const hostChildren = await runTool("affine_get_block_children", { block_id: hostId });
  const childPageEntry = hostChildren.results.find((entry) => entry.type === "child_page" && entry.id === childDocId);
  assert.ok(childPageEntry, "child_page entry must appear in affine_get_block_children");
  assert.equal(childPageEntry.block_id, `${hostId}:child-link-block`);
  metaDoc.destroy();
}

console.log("PASS linked-databases: relation ID map, ordered links, missing-target repair, attachment column, is_one_of filters, UI-drift readback, and review regressions");
