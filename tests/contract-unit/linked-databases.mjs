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
    async database(input) {
      const ref = session.ref(input);
      const l = loaded.get(ref.docId);
      return { ref, loaded: l, block: l.blocks.get(ref.blockId) };
    },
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

  // M1: dual relation resolves matching pending reverse slot in place (no duplicate [X, X]) and removes unlinked backlinks
  const { syncDualRelationTargets } = await import("../../dist/contract/relations.js");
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

  // Seed target row with pending slot pointing to srcUnmigrated (later migrated as docP3)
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
  // Migrate docP3 and trigger forward dual sync -> must resolve pending slot IN PLACE without leaving a pending copy!
  session.addPage(docP3, "Row P3");
  recordSourceId(session, srcP3, docP3);
  const dirtyDocs = new Set();
  await syncDualRelationTargets(session, relCol, docP3, [], [docX], dirtyDocs, []);
  const afterForward = decodeProperty(readCell(tCells, "target-row-x", backCol), backCol).relation;
  assert.deepEqual(afterForward, [{ id: docP3 }]);
  // Running repair on targetDb afterwards must NOT create duplicate [docP3, docP3]
  const repTarget = await repairDatabaseRelations(session, {
    ref: { docId: hostId, blockId: "target-db" },
    loaded: host,
    block: targetDb,
  });
  assert.equal(repTarget.repairedRows, 0);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-x", backCol), backCol).relation, [{ id: docP3 }]);

  // Clearing forward relation must remove the backlink on docX!
  await syncDualRelationTargets(session, relCol, docP3, [docX], [], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-x", backCol), backCol).relation, []);

  // B1 (dual sync conflict): native non-link UI edit on target reverse cell is preserved with relation_sync_conflict
  const tRowText = new Y.Text();
  const conflictCell = new Y.Map();
  conflictCell.set("columnId", backCol.id);
  tCells.get("target-row-x").set(backCol.id, conflictCell);
  conflictCell.set("value", tRowText);
  tRowText.insert(0, "Manual user note in reverse cell");
  const syncWarnings = [];
  await syncDualRelationTargets(session, relCol, docP3, [], [docX], dirtyDocs, syncWarnings);
  assert.ok(syncWarnings.some((w) => w.code === "relation_sync_conflict"));
  assert.equal(tCells.get("target-row-x").get(backCol.id).get("value").toString(), "Manual user note in reverse cell");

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

  // 6. Regressions for re-review findings (B1 native clear, M1 native-edit unlink, M6 fully resolved + trashed DB, M7 people, m2 create validation & summary, explicit source_id)
  const {
    validateSourceIdAvailable,
    previousRelationIdsForDualSync,
    writeRelationCell,
  } = await import("../../dist/contract/relations.js");
  const { trashKey } = await import("../../dist/contract/keys.js");

  // B1 (native reverse clear): clearing a resolved reverse cell in AFFiNE UI must NOT be undone by re-syncing forward!
  const docClearTarget = "99999999-9999-4999-8999-999999999901";
  const docClearSrc = "99999999-9999-4999-8999-999999999902";
  session.addPage(docClearTarget, "Clear Target");
  session.addPage(docClearSrc, "Clear Source");
  const clearTRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "target-row-clear");
  clearTRow.set("prop:contractDocId", docClearTarget);
  attach(host.blocks, targetDb, clearTRow);
  session.entry(docClearTarget).set("contractParent", { data_source_id: `${hostId}:target-db` });
  session.entry(docClearTarget).set("contractRowId", "target-row-clear");
  // Initial dual sync writes docClearSrc into reverse cell
  await syncDualRelationTargets(session, relCol, docClearSrc, [], [docClearTarget], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-clear", backCol), backCol).relation, [{ id: docClearSrc }]);
  // User natively clears the reverse cell in AFFiNE UI
  const clearText = tCells.get("target-row-clear").get(backCol.id).get("value");
  clearText.delete(0, clearText.length);
  // Re-syncing unchanged forward relation must NOT restore the user-cleared link, and must warn relation_sync_conflict!
  const b1ClearWarnings = [];
  await syncDualRelationTargets(session, relCol, docClearSrc, [docClearTarget], [docClearTarget], dirtyDocs, b1ClearWarnings);
  assert.ok(b1ClearWarnings.some((w) => w.code === "relation_sync_conflict"));
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-clear", backCol), backCol).relation, []);

  // M1 (native-edit unlink): clearing a forward relation after a native UI edit still unlinks the last contract-synced backlink!
  const docM1Target = "99999999-9999-4999-8999-999999999903";
  const docM1Src = "99999999-9999-4999-8999-999999999904";
  session.addPage(docM1Target, "M1 Target");
  session.addPage(docM1Src, "M1 Source");
  const m1TRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "target-row-m1");
  m1TRow.set("prop:contractDocId", docM1Target);
  attach(host.blocks, targetDb, m1TRow);
  session.entry(docM1Target).set("contractParent", { data_source_id: `${hostId}:target-db` });
  session.entry(docM1Target).set("contractRowId", "target-row-m1");
  const m1SRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-m1");
  m1SRow.set("prop:contractDocId", docM1Src);
  attach(host.blocks, srcDb, m1SRow);
  setCell(cells, "src-row-m1", relCol, { resolved: [{ id: docM1Target }], slots: [{ kind: "resolved", id: docM1Target }], hasPending: false });
  await syncDualRelationTargets(session, relCol, docM1Src, [], [docM1Target], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-m1", backCol), backCol).relation, [{ id: docM1Src }]);
  // User deletes the forward link natively in UI, then calls update_properties to clear it
  const m1FwdText = cells.get("src-row-m1").get(relCol.id).get("value");
  m1FwdText.delete(0, m1FwdText.length);
  const prevUnion = previousRelationIdsForDualSync(session, cells, "src-row-m1", relCol);
  assert.deepEqual(prevUnion, [docM1Target]);
  setCell(cells, "src-row-m1", relCol, { resolved: [], slots: [], hasPending: false });
  await syncDualRelationTargets(session, relCol, docM1Src, prevUnion, [], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-m1", backCol), backCol).relation, []);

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

  // Major 2 (re-check): dual link A -> B, trash B, repair A, restore B, clear A -> B must have NO stale backlink to A!
  const lifeDocA = "aaaaaaaa-2222-4222-8222-222222222201";
  const lifeDocB = "aaaaaaaa-2222-4222-8222-222222222202";
  session.addPage(lifeDocA, "Lifecycle A");
  session.addPage(lifeDocB, "Lifecycle B");
  const lifeSRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-life");
  lifeSRow.set("prop:contractDocId", lifeDocA);
  attach(host.blocks, srcDb, lifeSRow);
  const lifeTRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "target-row-life");
  lifeTRow.set("prop:contractDocId", lifeDocB);
  attach(host.blocks, targetDb, lifeTRow);
  session.entry(lifeDocB).set("contractParent", { data_source_id: `${hostId}:target-db` });
  session.entry(lifeDocB).set("contractRowId", "target-row-life");
  setCell(cells, "src-row-life", relCol, {
    resolved: [{ id: lifeDocB }],
    slots: [{ kind: "resolved", id: lifeDocB, direct_doc_id: true }],
    hasPending: false,
  });
  await syncDualRelationTargets(session, relCol, lifeDocA, [], [lifeDocB], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-life", backCol), backCol).relation, [{ id: lifeDocA }]);
  // Trash B -> repair A -> restore B -> clear A
  session.entry(lifeDocB).set("trash", true);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-life"]),
  );
  session.entry(lifeDocB, true).set("trash", false);
  const prevLife = previousRelationIdsForDualSync(session, cells, "src-row-life", relCol);
  setCell(cells, "src-row-life", relCol, { resolved: [], slots: [], hasPending: false });
  await syncDualRelationTargets(session, relCol, lifeDocA, prevLife, [], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-life", backCol), backCol).relation, []);
  // Another repair on targetDb must also keep B's backlinks empty!
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "target-db" }, loaded: host, block: targetDb },
    new Set(["target-row-life"]),
  );
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-life", backCol), backCol).relation, []);

  // 7. Regressions for final re-check findings (reassignment restored-before-repair, reverse-side trash/repair/clear, select/status/multi_select option ID/name collision, single-scan repair)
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

  // 7b. Trash source A -> repair reverse B -> restore A -> clear A -> repair reverse B must NOT resurrect links!
  const revSrcA = "bbbbbbbb-2222-4222-8222-222222222201";
  const revTgtB = "bbbbbbbb-2222-4222-8222-222222222202";
  session.addPage(revSrcA, "RevLife A");
  session.addPage(revTgtB, "RevLife B");
  const revSRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-revlife");
  revSRow.set("prop:contractDocId", revSrcA);
  attach(host.blocks, srcDb, revSRow);
  session.entry(revSrcA).set("contractParent", { data_source_id: `${hostId}:src-db` });
  session.entry(revSrcA).set("contractRowId", "src-row-revlife");
  const revTRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "target-row-revlife");
  revTRow.set("prop:contractDocId", revTgtB);
  attach(host.blocks, targetDb, revTRow);
  session.entry(revTgtB).set("contractParent", { data_source_id: `${hostId}:target-db` });
  session.entry(revTgtB).set("contractRowId", "target-row-revlife");
  setCell(cells, "src-row-revlife", relCol, {
    resolved: [{ id: revTgtB }],
    slots: [{ kind: "resolved", id: revTgtB, direct_doc_id: true }],
    hasPending: false,
  });
  await syncDualRelationTargets(session, relCol, revSrcA, [], [revTgtB], dirtyDocs, []);
  // Trash A, repair reverse B, restore A, clear A, repair reverse B
  session.entry(revSrcA).set("trash", true);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "target-db" }, loaded: host, block: targetDb },
    new Set(["target-row-revlife"]),
  );
  session.entry(revSrcA, true).set("trash", false);
  const prevRev = previousRelationIdsForDualSync(session, cells, "src-row-revlife", relCol);
  setCell(cells, "src-row-revlife", relCol, { resolved: [], slots: [], hasPending: false });
  await syncDualRelationTargets(session, relCol, revSrcA, prevRev, [], dirtyDocs, []);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "target-db" }, loaded: host, block: targetDb },
    new Set(["target-row-revlife"]),
  );
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-revlife", relCol), relCol).relation, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-revlife", backCol), backCol).relation, []);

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

  // 7d. Single-scan repair: repairing 64 pending links calls session.pages() once (O(N), not O(N^2))!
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

  // 8a. Reassignment after temporary deferral removes the old target's backlink (no stale backlink on A)!
  const defSrcX = "eeeeeeee111122223333444455555501";
  const defDocS = "cccccccc-1111-4111-8111-111111111101";
  const defDocA = "cccccccc-1111-4111-8111-111111111102";
  const defDocB = "cccccccc-1111-4111-8111-111111111103";
  session.addPage(defDocS, "Defer S");
  session.addPage(defDocA, "Defer A");
  session.addPage(defDocB, "Defer B");
  recordSourceId(session, defSrcX, defDocA);
  const defSRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-defer");
  defSRow.set("prop:contractDocId", defDocS);
  attach(host.blocks, srcDb, defSRow);
  session.entry(defDocS).set("contractParent", { data_source_id: `${hostId}:src-db` });
  session.entry(defDocS).set("contractRowId", "src-row-defer");
  for (const [docId, rowId] of [[defDocA, "target-row-def-a"], [defDocB, "target-row-def-b"]]) {
    const r = newBlock("affine:paragraph", { type: "text", text: textValue("") }, rowId);
    r.set("prop:contractDocId", docId);
    attach(host.blocks, targetDb, r);
    session.entry(docId).set("contractParent", { data_source_id: `${hostId}:target-db` });
    session.entry(docId).set("contractRowId", rowId);
  }
  setCell(
    cells,
    "src-row-defer",
    relCol,
    encodeProperty([{ source_id: defSrcX }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  await syncDualRelationTargets(session, relCol, defDocS, [], [defDocA], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-def-a", backCol), backCol).relation, [{ id: defDocS }]);
  // Trash A -> repair S -> reassign X to B -> restore A -> repair both -> clear S -> repair again!
  session.entry(defDocA).set("trash", true);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-defer"]),
  );
  recordSourceId(session, defSrcX, defDocB);
  session.entry(defDocA, true).set("trash", false);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-defer"]),
  );
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "target-db" }, loaded: host, block: targetDb },
    new Set(["target-row-def-a", "target-row-def-b"]),
  );
  // After reassignment repair: S -> B, B -> S, and A has NO backlink to S!
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-defer", relCol), relCol).relation, [{ id: defDocB }]);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-def-b", backCol), backCol).relation, [{ id: defDocS }]);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-def-a", backCol), backCol).relation, []);
  // Explicitly clear S and repair again: A, B, and S must all stay empty!
  const prevDef = previousRelationIdsForDualSync(session, cells, "src-row-defer", relCol);
  setCell(cells, "src-row-defer", relCol, { resolved: [], slots: [], hasPending: false });
  await syncDualRelationTargets(session, relCol, defDocS, prevDef, [], dirtyDocs, []);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "target-db" }, loaded: host, block: targetDb },
    new Set(["target-row-def-a", "target-row-def-b"]),
  );
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-def-a", backCol), backCol).relation, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-def-b", backCol), backCol).relation, []);

  // 8b. Resolving 64 pending targets WITH dual backlinks performs 1 single workspace page scan!
  const dualBatchRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-dual64");
  const dualSrcDoc = "cccccccc-2222-4222-8222-000000000000";
  session.addPage(dualSrcDoc, "Dual Batch Src");
  dualBatchRow.set("prop:contractDocId", dualSrcDoc);
  attach(host.blocks, srcDb, dualBatchRow);
  const dualPending64 = [];
  for (let i = 0; i < 64; i++) {
    const tDocId = `cccccccc-3333-4333-8333-${String(i).padStart(12, "0")}`;
    const tSrcId = `ffffffff-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const tRowId = `target-row-dual64-${i}`;
    session.addPage(tDocId, `Dual Target ${i}`);
    recordSourceId(session, tSrcId, tDocId);
    const tr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, tRowId);
    tr.set("prop:contractDocId", tDocId);
    attach(host.blocks, targetDb, tr);
    session.entry(tDocId).set("contractParent", { data_source_id: `${hostId}:target-db` });
    session.entry(tDocId).set("contractRowId", tRowId);
    dualPending64.push({ kind: "pending", source_id: tSrcId });
  }
  writeRelationCell(cells, "src-row-dual64", relCol, dualPending64);
  let dualScans = 0;
  session.pages = () => {
    dualScans++;
    return origPages();
  };
  const dualRep64 = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-dual64"]),
  );
  session.pages = origPages;
  assert.equal(dualRep64.resolvedLinks, 64);
  assert.equal(dualScans, 1, `expected 1 workspace page scan for 64 dual-synced targets, got ${dualScans}`);

  // 9a. Multi-slot reassignment must NOT remove a valid backlink still retained by another slot in the same cell!
  const msSrcX = "12121212111122223333444455555501";
  const msSrcY = "12121212111122223333444455555502";
  const msDocS = "dddddddd-1111-4111-8111-111111111101";
  const msDocA = "dddddddd-1111-4111-8111-111111111102";
  const msDocB = "dddddddd-1111-4111-8111-111111111103";
  session.addPage(msDocS, "MultiSlot S");
  session.addPage(msDocA, "MultiSlot A");
  session.addPage(msDocB, "MultiSlot B");
  recordSourceId(session, msSrcX, msDocA);
  const msSRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-multislot");
  msSRow.set("prop:contractDocId", msDocS);
  attach(host.blocks, srcDb, msSRow);
  session.entry(msDocS).set("contractParent", { data_source_id: `${hostId}:src-db` });
  session.entry(msDocS).set("contractRowId", "src-row-multislot");
  for (const [docId, rowId] of [[msDocA, "target-row-ms-a"], [msDocB, "target-row-ms-b"]]) {
    const tr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, rowId);
    tr.set("prop:contractDocId", docId);
    attach(host.blocks, targetDb, tr);
    session.entry(docId).set("contractParent", { data_source_id: `${hostId}:target-db` });
    session.entry(docId).set("contractRowId", rowId);
  }
  // Step 1: S references [X (resolved A), Y (pending)]
  setCell(
    cells,
    "src-row-multislot",
    relCol,
    encodeProperty([{ source_id: msSrcX }, { source_id: msSrcY }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  await syncDualRelationTargets(session, relCol, msDocS, [], [msDocA], dirtyDocs, []);
  // Step 2: Trash A and repair S
  session.entry(msDocA).set("trash", true);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-multislot"]),
  );
  // Step 3: Restore A, assign Y to A (clears X from A's map entry), and repair S
  session.entry(msDocA, true).set("trash", false);
  recordSourceId(session, msSrcY, msDocA);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-multislot"]),
  );
  // Step 4: Assign X to B and repair S -> S links [B, A], BOTH B and A MUST keep backlink S!
  recordSourceId(session, msSrcX, msDocB);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-multislot"]),
  );
  assert.deepEqual(decodeProperty(readCell(cells, "src-row-multislot", relCol), relCol).relation, [
    { id: msDocB },
    { id: msDocA },
  ]);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-ms-b", backCol), backCol).relation, [{ id: msDocS }]);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-ms-a", backCol), backCol).relation, [{ id: msDocS }]);

  // 9b. Repairing 64 separate source rows targeting the same dual database calls session.database() once (not 64 times)!
  const rowIds64 = new Set();
  for (let i = 0; i < 64; i++) {
    const sDocId = `dddddddd-2222-4222-8222-${String(i).padStart(12, "0")}`;
    const sRowId = `src-row-each64-${i}`;
    session.addPage(sDocId, `Each64 Src ${i}`);
    const sr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, sRowId);
    sr.set("prop:contractDocId", sDocId);
    attach(host.blocks, srcDb, sr);
    writeRelationCell(cells, sRowId, relCol, [{ kind: "pending", source_id: `ffffffff-0000-4000-8000-${String(i).padStart(12, "0")}` }]);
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
  assert.equal(dbCalls, 1, `expected 1 session.database() lookup across 64 rows, got ${dbCalls}`);
  assert.equal(pagesCalls64, 1, `expected 1 session.pages() scan across 64 rows, got ${pagesCalls64}`);

  // 10. Transient target database lookup failure must NOT cache null, must warn relation_sync_failed,
  // allow subsequent rows to succeed, and allow a retry of repairDatabaseRelations to finish the missed backlink!
  const transientRowIds = new Set();
  const transientDocs = [];
  for (let i = 0; i < 4; i++) {
    const sDocId = `eeeeeeee-2222-4222-8222-${String(i).padStart(12, "0")}`;
    const sRowId = `src-row-transient-${i}`;
    session.addPage(sDocId, `Transient Src ${i}`);
    const sr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, sRowId);
    sr.set("prop:contractDocId", sDocId);
    attach(host.blocks, srcDb, sr);
    writeRelationCell(cells, sRowId, relCol, [
      { kind: "pending", source_id: `ffffffff-0000-4000-8000-${String(i).padStart(12, "0")}` },
    ]);
    transientRowIds.add(sRowId);
    transientDocs.push({ sDocId, tRowId: `target-row-dual64-${i}` });
  }
  let failOnce = true;
  let transientDbCalls = 0;
  session.database = async (input) => {
    transientDbCalls++;
    if (failOnce) {
      failOnce = false;
      throw new Error("transient upstream 503");
    }
    return origDatabase(input);
  };
  const firstRun = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    transientRowIds,
  );
  session.database = origDatabase;
  assert.equal(firstRun.repairedRows, 4);
  assert.equal(transientDbCalls, 2, "row 0 failed once, row 1 succeeded and cached for rows 2 and 3");
  assert.ok(firstRun.warnings.some((w) => w.code === "relation_sync_failed"));
  // Rows 1..3 got their backlinks immediately; row 0 missed due to transient failure
  for (let i = 1; i < 4; i++) {
    const back = decodeProperty(readCell(tCells, transientDocs[i].tRowId, backCol), backCol).relation.map((x) => x.id);
    assert.ok(back.includes(transientDocs[i].sDocId), `row ${i} missing backlink after row 0 transient failure`);
  }
  const row0BackBeforeRetry = decodeProperty(readCell(tCells, transientDocs[0].tRowId, backCol), backCol).relation.map((x) => x.id);
  assert.ok(!row0BackBeforeRetry.includes(transientDocs[0].sDocId));
  // Retry repairDatabaseRelations finishes ONLY row 0 and writes its backlink!
  const retryRun = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    transientRowIds,
  );
  assert.equal(retryRun.repairedRows, 1);
  assert.equal(retryRun.warnings.length, 0);
  const row0BackAfterRetry = decodeProperty(readCell(tCells, transientDocs[0].tRowId, backCol), backCol).relation.map((x) => x.id);
  assert.ok(row0BackAfterRetry.includes(transientDocs[0].sDocId), "retry did not recover row 0 backlink");
  // Third run is an idempotent no-op!
  const thirdRun = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    transientRowIds,
  );
  assert.equal(thirdRun.repairedRows, 0);
  assert.equal(thirdRun.warnings.length, 0);

  // 11. Three retry edge cases solved by cell-level contractDualSyncPending:
  // 11a. Replacement target trashed during a second failed retry still preserves pending unlink for old target!
  const r11Src = "abababab111122223333444455555501";
  const r11DocS = "11111111-aaaa-4aaa-8aaa-111111111101";
  const r11DocA = "11111111-aaaa-4aaa-8aaa-111111111102";
  const r11DocB = "11111111-aaaa-4aaa-8aaa-111111111103";
  session.addPage(r11DocS, "Retry11 S");
  session.addPage(r11DocA, "Retry11 A");
  session.addPage(r11DocB, "Retry11 B");
  recordSourceId(session, r11Src, r11DocA);
  const r11SRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-r11");
  r11SRow.set("prop:contractDocId", r11DocS);
  attach(host.blocks, srcDb, r11SRow);
  session.entry(r11DocS).set("contractParent", { data_source_id: `${hostId}:src-db` });
  session.entry(r11DocS).set("contractRowId", "src-row-r11");
  for (const [docId, rowId] of [[r11DocA, "target-row-r11-a"], [r11DocB, "target-row-r11-b"]]) {
    const tr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, rowId);
    tr.set("prop:contractDocId", docId);
    attach(host.blocks, targetDb, tr);
    session.entry(docId).set("contractParent", { data_source_id: `${hostId}:target-db` });
    session.entry(docId).set("contractRowId", rowId);
  }
  setCell(
    cells,
    "src-row-r11",
    relCol,
    encodeProperty([{ source_id: r11Src }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  await syncDualRelationTargets(session, relCol, r11DocS, [], [r11DocA], dirtyDocs, []);
  // Trash A, reassign to B, restore A, fail targetDb lookup during repair -> records pending add B + remove A
  session.entry(r11DocA).set("trash", true);
  recordSourceId(session, r11Src, r11DocB);
  session.entry(r11DocA, true).set("trash", false);
  session.database = async () => { throw new Error("transient 503"); };
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-r11"]),
  );
  // Now trash replacement B AND fail targetDb lookup again on a second retry -> must NOT drop pending remove A!
  session.entry(r11DocB).set("trash", true);
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-r11"]),
  );
  // Restore B and targetDb -> repair must link B AND unlink A (never leaving both A and B with backlinks!)
  session.entry(r11DocB, true).set("trash", false);
  session.database = origDatabase;
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-r11"]),
  );
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r11-b", backCol), backCol).relation, [{ id: r11DocS }]);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r11-a", backCol), backCol).relation, []);

  // 11b. Explicit clear after failed reassignment includes pending remove_ids from previousRelationIdsForDualSync!
  session.entry(r11DocB).set("trash", true);
  recordSourceId(session, r11Src, r11DocA);
  session.entry(r11DocB, true).set("trash", false);
  session.database = async () => { throw new Error("transient 503"); };
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-r11"]),
  );
  session.database = origDatabase;
  // At this point, S points to A, B STILL has backlink S because lookup failed, and contractDualSyncPending holds remove_ids: [B].
  // Explicit clear on S must read B from previousRelationIdsForDualSync and unlink B!
  const prevWithPending = previousRelationIdsForDualSync(session, cells, "src-row-r11", relCol);
  assert.ok(prevWithPending.includes(r11DocB), `expected pending unlink ${r11DocB} in ${JSON.stringify(prevWithPending)}`);
  setCell(cells, "src-row-r11", relCol, { resolved: [], slots: [], hasPending: false });
  await syncDualRelationTargets(session, relCol, r11DocS, prevWithPending, [], dirtyDocs, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r11-b", backCol), backCol).relation, []);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r11-a", backCol), backCol).relation, []);

  // 11c. Row creation (linkRow) failing dual targetDb lookup persists contractDualSyncPending so repair recovers it!
  const { linkRow } = await import("../../dist/contract/database.js");
  const r11CreateDoc = "11111111-aaaa-4aaa-8aaa-111111111104";
  session.addPage(r11CreateDoc, "LinkRow Created");
  session.save = async () => {};
  let failTargetOnly = true;
  session.database = async (input) => {
    if (String(input).endsWith(":target-db") && failTargetOnly) {
      failTargetOnly = false;
      throw new Error("transient target-db 503 on linkRow");
    }
    return origDatabase(input);
  };
  const createWarnings = [];
  await linkRow(
    session,
    `${hostId}:src-db`,
    r11CreateDoc,
    { [relCol.id]: { resolved: [{ id: r11DocA }], slots: [{ kind: "resolved", id: r11DocA, direct_doc_id: true }], hasPending: false } },
    createWarnings,
  );
  session.database = origDatabase;
  assert.ok(createWarnings.some((w) => w.code === "relation_sync_failed"));
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r11-a", backCol), backCol).relation, []);
  const createdRowId = session.entry(r11CreateDoc).get("contractRowId");
  const createRetry = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set([createdRowId]),
  );
  assert.equal(createRetry.repairedRows, 1);
  assert.equal(createRetry.warnings.length, 0);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r11-a", backCol), backCol).relation, [{ id: r11CreateDoc }]);

  // 12. Reverse-side link/unlink from C before retry must NOT erase contractDualSyncPending on S!
  const r12Src = "cdcdcdcd111122223333444455555501";
  const r12DocS = "22222222-bbbb-4bbb-8bbb-222222222201";
  const r12DocA = "22222222-bbbb-4bbb-8bbb-222222222202";
  const r12DocB = "22222222-bbbb-4bbb-8bbb-222222222203";
  const r12DocC = "22222222-bbbb-4bbb-8bbb-222222222204";
  session.addPage(r12DocS, "R12 S");
  session.addPage(r12DocA, "R12 A");
  session.addPage(r12DocB, "R12 B");
  session.addPage(r12DocC, "R12 C");
  recordSourceId(session, r12Src, r12DocA);
  const r12SRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "src-row-r12");
  r12SRow.set("prop:contractDocId", r12DocS);
  attach(host.blocks, srcDb, r12SRow);
  session.entry(r12DocS).set("contractParent", { data_source_id: `${hostId}:src-db` });
  session.entry(r12DocS).set("contractRowId", "src-row-r12");
  for (const [docId, rowId] of [
    [r12DocA, "target-row-r12-a"],
    [r12DocB, "target-row-r12-b"],
    [r12DocC, "target-row-r12-c"],
  ]) {
    const tr = newBlock("affine:paragraph", { type: "text", text: textValue("") }, rowId);
    tr.set("prop:contractDocId", docId);
    attach(host.blocks, targetDb, tr);
    session.entry(docId).set("contractParent", { data_source_id: `${hostId}:target-db` });
    session.entry(docId).set("contractRowId", rowId);
  }
  setCell(
    cells,
    "src-row-r12",
    relCol,
    encodeProperty([{ source_id: r12Src }], relCol, {
      resolveRelationTarget: (item) => resolveRelationTarget(session, item),
      warnings: [],
      isMigrationWrite: true,
    }),
  );
  await syncDualRelationTargets(session, relCol, r12DocS, [], [r12DocA], dirtyDocs, []);
  // Fail reassignment A -> B on S so S has contractDualSyncPending { add_ids: [B], remove_ids: [A] }
  session.entry(r12DocA).set("trash", true);
  recordSourceId(session, r12Src, r12DocB);
  session.entry(r12DocA, true).set("trash", false);
  session.database = async () => { throw new Error("transient 503"); };
  await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-r12"]),
  );
  session.database = origDatabase;
  // Now reverse-side C links AND unlinks S BEFORE S retries repair!
  await syncDualRelationTargets(session, backCol, r12DocC, [], [r12DocS], dirtyDocs, []);
  await syncDualRelationTargets(session, backCol, r12DocC, [r12DocS], [], dirtyDocs, []);
  // Retry repair on S must STILL unlink A and link B!
  const r12Retry = await repairDatabaseRelations(
    session,
    { ref: { docId: hostId, blockId: "src-db" }, loaded: host, block: srcDb },
    new Set(["src-row-r12"]),
  );
  assert.equal(r12Retry.repairedRows, 1);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r12-b", backCol), backCol).relation, [{ id: r12DocS }]);
  assert.deepEqual(decodeProperty(readCell(tCells, "target-row-r12-a", backCol), backCol).relation, []);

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

  // 14. Full-PR Sol review regressions (5 Major + 2 Minor):
  const { registerPageTools } = await import("../../dist/tools/contract/pages.js");
  registerPageTools(toolCtx);

  // 14.1 (Major 1): Failed reverse save across two separate database docs never persists an unbacked forward link,
  // AND if a fresh session already has a persisted forward link missing its reverse backlink, repair_relations recovers it!
  const sepRevDocId = "33333333-cccc-4ccc-8ccc-333333333301";
  const sepRevTargetDocId = "33333333-cccc-4ccc-8ccc-333333333302";
  const sepFwdRowDocId = "33333333-cccc-4ccc-8ccc-333333333303";
  session.addPage(sepRevDocId, "Separate Target Host");
  session.addPage(sepRevTargetDocId, "Separate Target Row");
  session.addPage(sepFwdRowDocId, "Separate Forward Row");
  const sepRevLoaded = await session.load(sepRevDocId);
  const sepRevBackCol = columnFromInput("Backlinks", {
    type: "relation",
    relation: { data_source_id: `${hostId}:sep-fwd-db`, dual_property_name: "Targets" },
  });
  const sepRevDb = newBlock(
    "affine:database",
    { title: textValue("Sep Target DB"), columns: [titleCol, sepRevBackCol], cells: {}, views: [] },
    "sep-rev-db",
  );
  attach(sepRevLoaded.blocks, ensureNote(sepRevLoaded.blocks), sepRevDb);
  const sepRevRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "sep-rev-row-1");
  sepRevRow.set("prop:contractDocId", sepRevTargetDocId);
  attach(sepRevLoaded.blocks, sepRevDb, sepRevRow);
  session.entry(sepRevTargetDocId).set("contractParent", { data_source_id: `${sepRevDocId}:sep-rev-db` });
  session.entry(sepRevTargetDocId).set("contractRowId", "sep-rev-row-1");
  const sepFwdCol = columnFromInput("Targets", {
    type: "relation",
    relation: { data_source_id: `${sepRevDocId}:sep-rev-db`, dual_property_name: "Backlinks" },
  });
  const sepFwdDb = newBlock(
    "affine:database",
    { title: textValue("Sep Forward DB"), columns: [titleCol, sepFwdCol], cells: {}, views: [] },
    "sep-fwd-db",
  );
  attach(host.blocks, ensureNote(host.blocks), sepFwdDb);

  // 14.1a: Two-phase WAL: failing the FORWARD database save touches NO reverse doc and commits NO metadata!
  const savedDocsOrder = [];
  const sepRevCells = sepRevDb.get("prop:cells");
  session.save = async (docId) => {
    savedDocsOrder.push(docId);
    if (docId === hostId) throw new Error("simulated forward save failure");
  };
  await assert.rejects(
    () =>
      linkRow(
        session,
        `${hostId}:sep-fwd-db`,
        sepFwdRowDocId,
        {
          [sepFwdCol.id]: {
            resolved: [{ id: sepRevTargetDocId }],
            slots: [{ kind: "resolved", id: sepRevTargetDocId, direct_doc_id: true }],
            hasPending: false,
          },
        },
        [],
      ),
    /simulated forward save failure/,
  );
  assert.deepEqual(savedDocsOrder, [hostId], "forward doc must be attempted before reverse doc");
  assert.deepEqual(
    decodeProperty(readCell(sepRevCells, "sep-rev-row-1", sepRevBackCol), sepRevBackCol).relation,
    [],
    "reverse doc must not receive a backlink when forward save fails",
  );

  // 14.1b: Succeeding forward save then failing reverse save leaves contractDualSyncPending persisted on forward doc,
  // and repair_relations recovers the missing backlink and is idempotent on repeat run!
  const sepFwdRowDocId2 = "33333333-cccc-4ccc-8ccc-333333333313";
  session.addPage(sepFwdRowDocId2, "Separate Forward Row 2");
  const savedDocsOrder2 = [];
  session.save = async (docId) => {
    savedDocsOrder2.push(docId);
    if (docId === sepRevDocId) throw new Error("simulated reverse save failure");
  };
  await assert.rejects(
    () =>
      linkRow(
        session,
        `${hostId}:sep-fwd-db`,
        sepFwdRowDocId2,
        {
          [sepFwdCol.id]: {
            resolved: [{ id: sepRevTargetDocId }],
            slots: [{ kind: "resolved", id: sepRevTargetDocId, direct_doc_id: true }],
            hasPending: false,
          },
        },
        [],
      ),
    /simulated reverse save failure/,
  );
  assert.deepEqual(savedDocsOrder2, [hostId, sepRevDocId]);
  session.save = async () => {};
  // Simulate reopening fresh session where forward doc saved (row 2 only; drop unsaved row 1) and reverse doc did NOT save:
  const sepFwdChildren = sepFwdDb.get("sys:children");
  sepFwdChildren.delete(0, 1); // drop unsaved row 1
  sepRevCells.delete("sep-rev-row-1"); // reverse doc save had failed
  const recRun1 = await repairDatabaseRelations(session, { ref: { docId: hostId, blockId: "sep-fwd-db" }, loaded: host, block: sepFwdDb });
  assert.equal(recRun1.repairedRows, 1);
  assert.deepEqual(
    decodeProperty(readCell(sepRevCells, "sep-rev-row-1", sepRevBackCol), sepRevBackCol).relation,
    [{ id: sepFwdRowDocId2 }],
  );
  const recRun2 = await repairDatabaseRelations(session, { ref: { docId: hostId, blockId: "sep-fwd-db" }, loaded: host, block: sepFwdDb });
  assert.equal(recRun2.repairedRows, 0);

  // 14.1c (Sol review Findings 4 & 5):
  // - Finding 4: Repair resolves a matching still-pending source-ID slot on the reverse side (does not skip it!)
  const f4SrcId = "eeee1111222233334444555566667777";
  recordSourceId(session, f4SrcId, sepFwdRowDocId2);
  setCell(
    sepRevCells,
    "sep-rev-row-1",
    sepRevBackCol,
    { resolved: [], slots: [{ kind: "pending", source_id: normalizeSourceId(f4SrcId) }], hasPending: true },
  );
  const f4Rep = await repairDatabaseRelations(session, { ref: { docId: hostId, blockId: "sep-fwd-db" }, loaded: host, block: sepFwdDb });
  assert.equal(f4Rep.repairedRows, 1, "repair must resolve still-pending reverse backlink slot");
  assert.deepEqual(
    decodeProperty(readCell(sepRevCells, "sep-rev-row-1", sepRevBackCol), sepRevBackCol).relation,
    [{ id: sepFwdRowDocId2 }],
  );
  // - Finding 5: Target row belonging to a DIFFERENT database (even on the SAME host doc!) must NOT trigger repeated repaired_rows: 1!
  const otherDbTargetDoc = "33333333-cccc-4ccc-8ccc-333333333314";
  session.addPage(otherDbTargetDoc, "Row In Different DB On Same Host");
  const siblingOtherDb = newBlock("affine:database", { title: textValue("SiblingDB"), columns: [titleCol], cells: {}, views: [] }, "sep-sibling-db");
  attach(sepRevLoaded.blocks, ensureNote(sepRevLoaded.blocks), siblingOtherDb);
  const siblingOtherRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "sep-sibling-row-99");
  siblingOtherRow.set("prop:contractDocId", otherDbTargetDoc);
  attach(sepRevLoaded.blocks, siblingOtherDb, siblingOtherRow);
  session.entry(otherDbTargetDoc).set("contractParent", { data_source_id: `${sepRevDocId}:sep-sibling-db` });
  session.entry(otherDbTargetDoc).set("contractRowId", "sep-sibling-row-99");
  const crossDbRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "sep-fwd-cross-row");
  crossDbRow.set("prop:contractDocId", sepFwdRowDocId);
  attach(host.blocks, sepFwdDb, crossDbRow);
  setCell(sepFwdDb.get("prop:cells"), "sep-fwd-cross-row", sepFwdCol, {
    resolved: [{ id: otherDbTargetDoc }],
    slots: [{ kind: "resolved", id: otherDbTargetDoc, direct_doc_id: true }],
    hasPending: false,
  });
  const f5Run1 = await repairDatabaseRelations(session, { ref: { docId: hostId, blockId: "sep-fwd-db" }, loaded: host, block: sepFwdDb });
  const f5Run2 = await repairDatabaseRelations(session, { ref: { docId: hostId, blockId: "sep-fwd-db" }, loaded: host, block: sepFwdDb });
  assert.equal(f5Run1.repairedRows, 0, "target row in another DB must not report spurious repair");
  assert.equal(f5Run2.repairedRows, 0);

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

  // 14.3 (Major 3): Deleting a filtered option prunes saved view filters so fetch/query/name-only update_view keep working!
  const filtOptCol = columnFromInput("State", {
    type: "select",
    options: [
      { id: "st-a", name: "A" },
      { id: "st-b", name: "B" },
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
  const filtDsId = session.format({ kind: "block", docId: hostId, blockId: "filt-db" }).id;
  const filtViewId = session.format({ kind: "view", docId: hostId, blockId: "filt-db", viewId: filtView.get("id") }).id;
  await runTool("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A" }] } },
  });
  const fetchedAfterOptDel = await runTool("affine_fetch_view", { view_id: filtViewId });
  assert.deepEqual(fetchedAfterOptDel.filter, { property: "State", select: { is_one_of: ["A"] } });
  await runTool("affine_query_data_source", { view_id: filtViewId });
  await runTool("affine_update_view", { view_id: filtViewId, name: "AOnlyView" });
  // Renaming filtered option A -> A2 keeps the filter referencing A2 by ID!
  await runTool("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A2" }] } },
  });
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: filtViewId })).filter, {
    property: "State",
    select: { is_one_of: ["A2"] },
  });
  // Restore name A for downstream filter checks below
  await runTool("affine_update_data_source", {
    data_source_id: filtDsId,
    update_properties: { State: { options: [{ id: "st-a", name: "A" }] } },
  });

  // 14.3b (Sol review Finding 2): Before/after row-match verification across schema edits:
  // - Mixed relation + select: equals delete, is_one_of rename, relation column removal
  // - Creative Briefs OR(Launch State is_one_of, Brief Status equals Archived) deleting Archived must NOT match Not Launched rows!
  // - Date equality + select filter deleting an option must keep exact 1-row date match (not widen to 2 rows in 24h window)!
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
  // Seed 3 rows for real before/after affine_query_data_source row-match checks:
  // Row 1: Alpha, 2026-01-01T00:00:00.000Z (exact midnight match for date.equals "2026-01-01"), linked to r11DocA
  // Row 2: Alpha, 2026-01-01T12:00:00.000Z (same calendar day, NOT exact midnight — must NOT match date.equals "2026-01-01"!)
  // Row 3: Gamma, 2026-01-05T00:00:00.000Z (not Alpha, not Beta)
  const mixCells = f2MixDb.get("prop:cells");
  const mixRowSpecs = [
    { id: "mix-r1", docId: "55555555-eeee-4eee-8eee-555555555501", title: "Midnight Alpha", optId: "k-a", date: "2026-01-01", rel: [r11DocA] },
    { id: "mix-r2", docId: "55555555-eeee-4eee-8eee-555555555502", title: "Noon Alpha", optId: "k-a", date: "2026-01-01T12:00:00.000Z", rel: [r11DocA] },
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
  // View 1: mixed relation + equals Beta
  const mixEqView = buildView(f2MixDb, {
    name: "MixEq",
    type: "table",
    filter: {
      and: [
        { property: "Link", relation: { contains: r11DocA } },
        { property: "Kind", select: { equals: "Beta" } },
      ],
    },
  });
  // View 2: mixed relation + is_one_of [Alpha, Gamma]
  const mixOneOfView = buildView(f2MixDb, {
    name: "MixOneOf",
    type: "table",
    filter: {
      and: [
        { property: "Link", relation: { contains: r11DocA } },
        { property: "Kind", select: { is_one_of: ["Alpha", "Gamma"] } },
      ],
    },
  });
  // View 3: native date.equals + select is_one_of [Alpha, Beta]
  const mixDateView = buildView(f2MixDb, {
    name: "DateEq",
    type: "table",
    filter: {
      and: [
        { property: "Kind", select: { is_one_of: ["Alpha", "Beta"] } },
        { property: "Due", date: { equals: "2026-01-01" } },
      ],
    },
  });
  // View 4: OR(Kind equals Alpha, Kind equals Beta) — deleting Beta must leave Kind equals Alpha (NOT all 3 rows!)
  const mixOrView = buildView(f2MixDb, {
    name: "OrAlphaOrBeta",
    type: "table",
    filter: {
      or: [
        { property: "Kind", select: { equals: "Alpha" } },
        { property: "Kind", select: { equals: "Beta" } },
      ],
    },
  });
  f2MixDb.get("prop:views").push([mixEqView, mixOneOfView, mixDateView, mixOrView]);
  const mixEqViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: mixEqView.get("id") }).id;
  const mixOneOfViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: mixOneOfView.get("id") }).id;
  const mixDateViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: mixDateView.get("id") }).id;
  const mixOrViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: mixOrView.get("id") }).id;
  // Capture BEFORE row matches:
  const dateBeforeIds = (await runTool("affine_query_data_source", { view_id: mixDateViewId })).results.map((r) => r.id);
  const orBeforeIds = (await runTool("affine_query_data_source", { view_id: mixOrViewId })).results.map((r) => r.id);
  assert.deepEqual(dateBeforeIds, ["55555555-eeee-4eee-8eee-555555555501"], "DateEq before must match 1 exact midnight row");
  assert.deepEqual(orBeforeIds, ["55555555-eeee-4eee-8eee-555555555501", "55555555-eeee-4eee-8eee-555555555502"], "Or before must match 2 Alpha rows");
  // Delete Beta AND rename Alpha -> Alpha2 in one schema update!
  await runTool("affine_update_data_source", {
    data_source_id: mixDsId,
    update_properties: {
      Kind: {
        options: [
          { id: "k-a", name: "Alpha2" },
          { id: "k-c", name: "Gamma" },
        ],
      },
    },
  });
  // MixEq must drop deleted Beta predicate (leaving only Link)!
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: mixEqViewId })).filter, {
    property: "Link",
    relation: { contains: r11DocA },
  });
  // MixOneOf must rename Alpha -> Alpha2 without dropping it!
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: mixOneOfViewId })).filter, {
    and: [
      { property: "Link", relation: { contains: r11DocA } },
      { property: "Kind", select: { is_one_of: ["Alpha2", "Gamma"] } },
    ],
  });
  // DateEq must preserve date.equals losslessly AND still match the exact same 1 row (NOT 2 rows!)
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: mixDateViewId })).filter, {
    and: [
      { property: "Kind", select: { is_one_of: ["Alpha2"] } },
      { property: "Due", date: { equals: "2026-01-01" } },
    ],
  });
  const dateAfterIds = (await runTool("affine_query_data_source", { view_id: mixDateViewId })).results.map((r) => r.id);
  assert.deepEqual(dateAfterIds, dateBeforeIds, "DateEq after deleting Beta must still match exact same 1 midnight row");
  // OrAlphaOrBeta after deleting Beta must keep Kind equals Alpha2 and match exact same 2 Alpha rows (NEVER Gamma)!
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: mixOrViewId })).filter, {
    property: "Kind",
    select: { equals: "Alpha2" },
  });
  const orAfterIds = (await runTool("affine_query_data_source", { view_id: mixOrViewId })).results.map((r) => r.id);
  assert.deepEqual(orAfterIds, orBeforeIds, "OR view after deleting Beta must keep matching exact same 2 rows, never Gamma");
  // Removing the relation column from MixOneOf must re-compile native filter so Kind survives on readback and matches all 3 rows!
  await runTool("affine_update_data_source", {
    data_source_id: mixDsId,
    remove_properties: ["Link"],
    user_confirmed: true,
  });
  assert.deepEqual((await runTool("affine_fetch_view", { view_id: mixOneOfViewId })).filter, {
    property: "Kind",
    select: { is_one_of: ["Alpha2", "Gamma"] },
  });
  assert.equal((await runTool("affine_query_data_source", { view_id: mixOneOfViewId })).results.length, 3);

  // Sol review Finding 2 (bd87dd7): OR(AND(Kind is_one_of []), Kind equals Alpha2) must stay unrestricted (3 rows)
  // across an unrelated schema edit (AND(TAUTOLOGY) stays TAUTOLOGY, not OMIT)!
  const nestedEmptyView = buildView(f2MixDb, {
    name: "NestedEmptyTautology",
    type: "table",
    filter: {
      or: [
        { and: [{ property: "Kind", select: { is_one_of: [] } }] },
        { property: "Kind", select: { equals: "Alpha2" } },
      ],
    },
  });
  f2MixDb.get("prop:views").push([nestedEmptyView]);
  const nestedEmptyViewId = session.format({ kind: "view", docId: hostId, blockId: "mix-filt-db", viewId: nestedEmptyView.get("id") }).id;
  assert.equal((await runTool("affine_query_data_source", { view_id: nestedEmptyViewId })).results.length, 3);
  await runTool("affine_update_data_source", {
    data_source_id: mixDsId,
    add_properties: { ExtraNote: { type: "rich_text" } },
  });
  assert.equal((await runTool("affine_fetch_view", { view_id: nestedEmptyViewId })).filter, null);
  assert.equal((await runTool("affine_query_data_source", { view_id: nestedEmptyViewId })).results.length, 3);

  // 14.3d: Real persisted-snapshot failure injection for affine_create_pages + linkRow across two separate docs
  // (verifies ContractSession.save semantics: push doc FIRST, then saveMeta ONLY on push success!).
  {
    const persisted = new Map();
    const snap = (doc) => Y.encodeStateAsUpdate(doc);
    const makePersistedSession = (failPushDocId) => {
      const mDoc = new Y.Doc();
      if (persisted.has(ws)) Y.applyUpdate(mDoc, persisted.get(ws));
      const mMap = mDoc.getMap("meta");
      if (!mMap.get("pages")) mMap.set("pages", new Y.Array());
      const loadedMap = new Map();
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
    const revHost = "66666666-ffff-4fff-8fff-666666666602";
    const revTargetDoc = "66666666-ffff-4fff-8fff-666666666603";
    const seed = makePersistedSession(null);
    const { loaded: fwdL } = await seed.create("FwdHost", fwdHost);
    const { loaded: revL } = await seed.create("RevHost", revHost);
    await seed.create("RevTarget", revTargetDoc);
    const tCol = columnFromInput("Name", { type: "title" });
    const fCol = columnFromInput("Target", { type: "relation", relation: { data_source_id: `${revHost}:rdb`, dual_property_name: "Back" } });
    const bCol = columnFromInput("Back", { type: "relation", relation: { data_source_id: `${fwdHost}:fdb`, dual_property_name: "Target" } });
    const fDb = newBlock("affine:database", { title: textValue("FDB"), columns: [tCol, fCol], cells: {}, views: [] }, "fdb");
    const rDb = newBlock("affine:database", { title: textValue("RDB"), columns: [tCol, bCol], cells: {}, views: [] }, "rdb");
    attach(fwdL.blocks, ensureNote(fwdL.blocks), fDb);
    attach(revL.blocks, ensureNote(revL.blocks), rDb);
    const rRow = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "rrow-1");
    rRow.set("prop:contractDocId", revTargetDoc);
    attach(revL.blocks, rDb, rRow);
    seed.entry(revTargetDoc).set("contractParent", { data_source_id: `${revHost}:rdb` });
    seed.entry(revTargetDoc).set("contractRowId", "rrow-1");
    await seed.save(fwdHost);
    await seed.save(revHost);
    await seed.save(revTargetDoc);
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

    const walSrc = "7777777788889999aaaabbbbcccc0001";
    // Cut 1: Fail FORWARD database save during affine_create_pages -> reopen fresh session!
    const cut1 = makePersistedSession(fwdHost);
    const cut1Res = await runWith(cut1, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: walSrc, properties: { Name: { title: [{ text: { content: "WAL Row" } }] }, Target: { relation: [{ id: revTargetDoc }] } } }],
    });
    assert.equal(cut1Res.isError, false, `cut1 must report partial_write cleanly: ${JSON.stringify(cut1Res.payload)}`);
    assert.ok(cut1Res.payload.warnings?.some((w) => w.code === "partial_write"));
    cut1.close();
    // Reopen fresh session: reverse DB has NO backlink, forward DB has NO row, contractParent/contractRowId/source_id are ALL absent, and retry SUCCEEDS!
    const cut1DocId = cut1Res.payload.pages[0].id;
    const afterCut1 = makePersistedSession(null);
    const rDbAfter1 = await afterCut1.database(`${revHost}:rdb`);
    assert.deepEqual(decodeProperty(readCell(rDbAfter1.block.get("prop:cells"), "rrow-1", bCol), bCol).relation, []);
    const fDbAfter1 = await afterCut1.database(`${fwdHost}:fdb`);
    assert.equal(fDbAfter1.block.get("sys:children").length, 0);
    assert.equal(afterCut1.entry(cut1DocId)?.get("contractParent"), undefined, "failed row create must not persist contractParent");
    assert.equal(afterCut1.entry(cut1DocId)?.get("contractRowId"), undefined, "failed row create must not persist contractRowId");
    assert.equal(readSourceIdMap(afterCut1)[normalizeSourceId(walSrc)], undefined);
    afterCut1.close();

    // Cut 2: Retry same source_id! Now forward save SUCCEEDS, and fail REVERSE database save!
    const cut2 = makePersistedSession(revHost);
    const cut2Res = await runWith(cut2, "affine_create_pages", {
      parent: { data_source_id: `${fwdHost}:fdb` },
      pages: [{ source_id: walSrc, properties: { Name: { title: [{ text: { content: "WAL Row" } }] }, Target: { relation: [{ id: revTargetDoc }] } } }],
    });
    assert.equal(cut2Res.isError, false, `retry after forward fail must not validation_error: ${JSON.stringify(cut2Res.payload)}`);
    assert.ok(cut2Res.payload.warnings?.some((w) => w.code === "partial_write"));
    const createdWalDocId = cut2Res.payload.pages[0].id;
    cut2.close();
    // Reopen fresh session: forward row + link persisted, backlink absent, and repair_relations recovers it cleanly!
    const afterCut2 = makePersistedSession(null);
    const rDbBeforeRep = await afterCut2.database(`${revHost}:rdb`);
    assert.deepEqual(decodeProperty(readCell(rDbBeforeRep.block.get("prop:cells"), "rrow-1", bCol), bCol).relation, []);
    const rep1 = await runWith(afterCut2, "affine_update_data_source", { data_source_id: `${fwdHost}:fdb`, repair_relations: true });
    assert.equal(rep1.isError, false);
    assert.equal(rep1.payload.repaired_rows, 1);
    afterCut2.close();
    // Reopen fresh session again: backlink persisted and repeat repair is idempotent (0)!
    const verify = makePersistedSession(null);
    const rDbFinal = await verify.database(`${revHost}:rdb`);
    assert.deepEqual(decodeProperty(readCell(rDbFinal.block.get("prop:cells"), "rrow-1", bCol), bCol).relation, [{ id: createdWalDocId }]);
    const rep2 = await runWith(verify, "affine_update_data_source", { data_source_id: `${fwdHost}:fdb`, repair_relations: true });
    assert.equal(rep2.payload.repaired_rows, 0);

    // Sol review Finding 1 (bd87dd7): Change forward relation A -> B, reject reverse push, reopen snapshots,
    // run repair_relations on REVERSE database FIRST -> must NOT resurrect A on forward row!
    // Then run repair_relations on FORWARD database -> final state is forward=[B], A=[], B=[S]!
    const revTargetDocB = "66666666-ffff-4fff-8fff-666666666604";
    await verify.create("RevTargetB", revTargetDocB);
    const rDbAddB = await verify.database(`${revHost}:rdb`);
    const rRowB = newBlock("affine:paragraph", { type: "text", text: textValue("") }, "rrow-2");
    rRowB.set("prop:contractDocId", revTargetDocB);
    attach(rDbAddB.loaded.blocks, rDbAddB.block, rRowB);
    verify.entry(revTargetDocB).set("contractParent", { data_source_id: `${revHost}:rdb` });
    verify.entry(revTargetDocB).set("contractRowId", "rrow-2");
    await verify.save(revHost);
    await verify.save(revTargetDocB);
    verify.close();

    const cut3 = makePersistedSession(revHost);
    const cut3Res = await runWith(cut3, "affine_update_page", {
      page_id: createdWalDocId,
      command: "update_properties",
      properties: { Target: { relation: [{ id: revTargetDocB }] } },
    });
    assert.equal(cut3Res.isError, true); // reverse push rejected
    cut3.close();

    // Repair REVERSE DB first -> must NOT resurrect A onto createdWalDocId!
    const revFirst = makePersistedSession(null);
    const revFirstRep = await runWith(revFirst, "affine_update_data_source", { data_source_id: `${revHost}:rdb`, repair_relations: true });
    assert.equal(revFirstRep.isError, false);
    assert.equal(revFirstRep.payload.repaired_rows, 0, "reverse repair must not resurrect pending removal");
    const fDbAfterRevFirst = await revFirst.database(`${fwdHost}:fdb`);
    const fwdRowId = revFirst.entry(createdWalDocId).get("contractRowId");
    assert.deepEqual(
      decodeProperty(readCell(fDbAfterRevFirst.block.get("prop:cells"), fwdRowId, fCol), fCol).relation,
      [{ id: revTargetDocB }],
      "forward row must remain [B] after reverse-first repair",
    );
    // Now repair FORWARD DB -> A is unlinked, B receives backlink, forward stays [B]!
    const fwdNextRep = await runWith(revFirst, "affine_update_data_source", { data_source_id: `${fwdHost}:fdb`, repair_relations: true });
    assert.equal(fwdNextRep.isError, false);
    assert.equal(fwdNextRep.payload.repaired_rows, 1);
    const rDbAfterBoth = await revFirst.database(`${revHost}:rdb`);
    assert.deepEqual(decodeProperty(readCell(rDbAfterBoth.block.get("prop:cells"), "rrow-1", bCol), bCol).relation, []);
    assert.deepEqual(decodeProperty(readCell(rDbAfterBoth.block.get("prop:cells"), "rrow-2", bCol), bCol).relation, [{ id: createdWalDocId }]);
    assert.deepEqual(
      decodeProperty(readCell(fDbAfterRevFirst.block.get("prop:cells"), fwdRowId, fCol), fCol).relation,
      [{ id: revTargetDocB }],
    );
    revFirst.close();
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
