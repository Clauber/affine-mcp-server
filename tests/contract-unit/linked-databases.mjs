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
    "blob-hero": { id: "blob-hero", name: "hero.png", mime: "image/png", order: "a000" },
    "blob-pdf": { id: "blob-pdf", name: "spec.pdf", mime: "application/pdf", order: "a001" },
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
  metaDoc.destroy();
}

console.log("PASS linked-databases: relation ID map, ordered links, missing-target repair, attachment column, is_one_of filters, and UI-drift view readback");
