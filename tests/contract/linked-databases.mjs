#!/usr/bin/env node
// AEK-416 linked Notion database verification suite (API half).
// Runs over real MCP stdio against a disposable AFFiNE 0.27.5 stack with synthetic data shaped like
// Persona Library, Creative Reference Library, and Creative Briefs. Writes linked-databases-ids.json
// to RECEIPTS_DIR so linked-databases-ui.mjs can verify the same databases in Playwright Chrome.
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  SHAPES, collectAll, createRun, freshWorkspaceServer, pngBytes, postMultipart, startServer, writeValue,
} from "./harness.mjs";

const run = createRun("linked-databases");
let workspaceId = null;
const ids = { workspace_id: null, hubs: {}, databases: {}, rows: {}, views: {}, files: {} };

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const option = (...names) => names.map((name) => ({ name }));

// Synthetic Notion-style 32-hex IDs for Persona Library, Creative Reference Library, Creative Briefs, and target DBs.
const SRC = {
  evA: "43ef445b91ce813bb292e0e0be66a401",
  evB: "43ef445b91ce813bb292e0e0be66a402",
  evX: "43ef445b91ce813bb292e0e0be66a403", // migrated AFTER Persona row to test AC2 repair
  concept1: "43ef445b91ce813bb292e0e0be66a501",
  pattern1: "43ef445b91ce813bb292e0e0be66a601",
  plan1: "43ef445b91ce813bb292e0e0be66a701",
  persona1: "43ef445b91ce813bb292e0e0be66a801",
  persona2: "43ef445b91ce813bb292e0e0be66a802",
  ref1: "43ef445b91ce818385d7fadd6662e501",
  ref2: "43ef445b91ce818385d7fadd6662e502",
  brief1: "43ef445b91ce81989fbfeea84c411801",
  brief2: "43ef445b91ce81989fbfeea84c411802",
  brief3: "43ef445b91ce81989fbfeea84c411803",
  brief4: "43ef445b91ce81989fbfeea84c411804",
  brief5: "43ef445b91ce81989fbfeea84c411805",
  brief6: "43ef445b91ce81989fbfeea84c411806",
};
const dashed = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

await run.check("K00-workspace", "Create a fresh workspace on AFFiNE 0.27.5", async (r) => {
  ({ server: run.server, workspaceId } = await freshWorkspaceServer(r, "linked-databases"));
  ids.workspace_id = workspaceId;
});

await run.check("K01-in-place-skeleton-conversion", "Convert existing Client Brain hub skeletons in place keeping doc IDs, sibling block IDs, and exact inline database positions", async (r) => {
  r.need(run.server, "MCP server");
  // Build two existing skeleton hub pages (simulating Rowan's Client Brain skeletons before DB insertion).
  const skeletons = await r.tool("affine_create_pages", {
    parent: { workspace_id: workspaceId },
    pages: [
      {
        properties: { title: "Client & Persona Brain (Skeleton)" },
        content_markdown: [
          "Intro overview.",
          "",
          "## Research Evidence & Signals",
          "",
          "Evidence anchor paragraph.",
          "",
          "## Persona Library",
          "",
          "Persona anchor paragraph.",
          "",
          "## Creative Reference Library",
          "",
          "Reference anchor paragraph.",
          "",
          "## Supporting Tables",
          "",
          "Support anchor paragraph.",
          "",
          "Footer must keep its block ID.",
          "",
        ].join("\n"),
      },
      {
        properties: { title: "Creative Briefs & Outputs (Skeleton)" },
        content_markdown: [
          "## Ad Concepts",
          "",
          "Concepts anchor paragraph.",
          "",
          "## Creative Briefs",
          "",
          "Briefs anchor paragraph.",
          "",
          "Creative footer stays in place.",
          "",
        ].join("\n"),
      },
    ],
  }, SHAPES.create_pages, "create hub skeletons");

  const personaHub = skeletons.pages[0];
  const creativeHub = skeletons.pages[1];
  ids.hubs = { personaHubId: personaHub.id, creativeHubId: creativeHub.id };

  const personaBefore = await collectAll(r, "affine_get_block_children", { block_id: personaHub.id });
  const creativeBefore = await collectAll(r, "affine_get_block_children", { block_id: creativeHub.id });
  const blockByText = (list, text) => r.need(list.find((b) => (b.content?.text ?? "").trim() === text), `block "${text}"`);

  // Position validation: reject cross-page, both anchors, and missing anchor cleanly before mutating.
  r.error(
    await r.call("affine_create_database", {
      parent: { page_id: personaHub.id },
      title: "Bad Position",
      is_inline: true,
      properties: { Name: { type: "title" } },
      position: { after_block_id: blockByText(creativeBefore, "Briefs anchor paragraph.").id },
    }),
    "validation_error",
    "cross-page position anchor",
  );
  r.error(
    await r.call("affine_create_database", {
      parent: { page_id: personaHub.id },
      title: "Both Anchors",
      is_inline: true,
      properties: { Name: { type: "title" } },
      position: {
        after_block_id: blockByText(personaBefore, "Intro overview.").id,
        before_block_id: blockByText(personaBefore, "Footer must keep its block ID.").id,
      },
    }),
    "validation_error",
    "both position anchors rejected",
  );

  // Supporting target databases placed under "Support anchor paragraph." (testing both after_block_id and before_block_id!)
  const supportAnchor = blockByText(personaBefore, "Support anchor paragraph.").id;
  const footerAnchor = blockByText(personaBefore, "Footer must keep its block ID.").id;
  const patternsDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Creative Patterns & Concepts",
    is_inline: true,
    properties: { Pattern: { type: "title" } },
    position: { after_block_id: supportAnchor },
  }, SHAPES.create_database, "create patterns db");
  const plansDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Market Research Plans",
    is_inline: true,
    properties: { Plan: { type: "title" } },
    position: { before_block_id: footerAnchor },
  }, SHAPES.create_database, "create plans db");

  // Ad Concepts placed under "Concepts anchor paragraph."
  const conceptsDb = await r.tool("affine_create_database", {
    parent: { page_id: creativeHub.id },
    title: "Ad Concepts",
    is_inline: true,
    properties: { Concept: { type: "title" } },
    position: { after_block_id: blockByText(creativeBefore, "Concepts anchor paragraph.").id },
  }, SHAPES.create_database, "create concepts db");

  // Research Evidence & Signals placed under "Evidence anchor paragraph."
  const evidenceDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Research Evidence & Signals",
    is_inline: true,
    properties: {
      Signal: { type: "title" },
      Kind: { type: "select", options: option("Sales Call", "Interview", "Review Mining") },
    },
    position: { after_block_id: blockByText(personaBefore, "Evidence anchor paragraph.").id },
  }, SHAPES.create_database, "create evidence db");

  // Persona Library (4 relations) placed under "Persona anchor paragraph."
  const personaDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Persona Library",
    is_inline: true,
    properties: {
      Persona: { type: "title" },
      "Ad Concepts": { type: "relation", relation: { data_source_id: conceptsDb.data_source_id } },
      "Creative Patterns & Concepts": { type: "relation", relation: { data_source_id: patternsDb.data_source_id } },
      "Market Research Plans": { type: "relation", relation: { data_source_id: plansDb.data_source_id } },
      "Research Evidence & Signals": {
        type: "relation",
        relation: { data_source_id: evidenceDb.data_source_id, dual_property_name: "Personas" },
      },
    },
    position: { after_block_id: blockByText(personaBefore, "Persona anchor paragraph.").id },
  }, SHAPES.create_database, "create persona db");

  // Creative Briefs (5 relations + 3 views) placed under "Briefs anchor paragraph."
  const briefsDb = await r.tool("affine_create_database", {
    parent: { page_id: creativeHub.id },
    title: "Creative Briefs",
    is_inline: true,
    properties: {
      Brief: { type: "title" },
      "Launch State": {
        type: "select",
        options: [
          { name: "Not Launched", color: "gray" },
          { name: "Live", color: "green" },
          { name: "Paused", color: "yellow" },
          { name: "Complete", color: "blue" },
        ],
      },
      "Brief Status": {
        type: "status",
        options: [
          { name: "Draft", color: "gray" },
          { name: "In Review", color: "orange" },
          { name: "Approved", color: "green" },
          { name: "Archived", color: "red" },
        ],
      },
      Persona: { type: "relation", relation: { data_source_id: personaDb.data_source_id } },
      "Ad Concepts": { type: "relation", relation: { data_source_id: conceptsDb.data_source_id } },
      "Creative Patterns": { type: "relation", relation: { data_source_id: patternsDb.data_source_id } },
      "Research Evidence": { type: "relation", relation: { data_source_id: evidenceDb.data_source_id } },
      "Market Research Plans": { type: "relation", relation: { data_source_id: plansDb.data_source_id } },
      Notes: { type: "rich_text" },
    },
    initial_view: {
      name: "Default view",
      type: "table",
      properties: [
        { property_id: "Brief", visible: true },
        { property_id: "Launch State", visible: true },
        { property_id: "Brief Status", visible: true },
        { property_id: "Persona", visible: true },
        { property_id: "Notes", visible: false },
      ],
    },
    position: { after_block_id: blockByText(creativeBefore, "Briefs anchor paragraph.").id },
  }, SHAPES.create_database, "create briefs db");

  // Creative Reference Library (Attachment file column + 3 relations) placed under "Reference anchor paragraph."
  const referenceDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Creative Reference Library",
    is_inline: true,
    properties: {
      Reference: { type: "title" },
      "Reference Image": { type: "files" },
      Persona: { type: "relation", relation: { data_source_id: personaDb.data_source_id } },
      "Creative Briefs": { type: "relation", relation: { data_source_id: briefsDb.data_source_id } },
      "Research Evidence": { type: "relation", relation: { data_source_id: evidenceDb.data_source_id } },
    },
    position: { after_block_id: blockByText(personaBefore, "Reference anchor paragraph.").id },
  }, SHAPES.create_database, "create reference db");

  // Add dual reverse column on Research Evidence pointing back to Persona Library to prove dual relation warnings
  const evUpdated = await r.tool("affine_update_data_source", {
    data_source_id: evidenceDb.data_source_id,
    add_properties: {
      Personas: { type: "relation", relation: { data_source_id: personaDb.data_source_id, dual_property_name: "Research Evidence & Signals" } },
    },
  }, SHAPES.update_data_source, "add reverse relation");
  r.assert(
    evUpdated.warnings?.some((w) => w.code === "relation_not_native"),
    `add relation property must warn relation_not_native: ${JSON.stringify(evUpdated.warnings)}`,
  );

  // Verify every single skeleton doc ID and pre-existing block ID survived in exact order!
  const personaAfter = await collectAll(r, "affine_get_block_children", { block_id: personaHub.id });
  const creativeAfter = await collectAll(r, "affine_get_block_children", { block_id: creativeHub.id });

  for (const oldBlock of personaBefore) {
    r.assert(
      personaAfter.some((b) => b.id === oldBlock.id),
      `persona hub block ${oldBlock.id} ("${oldBlock.content?.text}") was recreated or lost`,
    );
  }
  for (const oldBlock of creativeBefore) {
    r.assert(
      creativeAfter.some((b) => b.id === oldBlock.id),
      `creative hub block ${oldBlock.id} ("${oldBlock.content?.text}") was recreated or lost`,
    );
  }

  const personaOrder = personaAfter.map((b) => (b.type === "child_database" ? `DB:${b.content?.title ?? b.content?.text}` : b.content?.text));
  const creativeOrder = creativeAfter.map((b) => (b.type === "child_database" ? `DB:${b.content?.title ?? b.content?.text}` : b.content?.text));
  const expectedPersonaOrder = [
    "Intro overview.",
    "Research Evidence & Signals",
    "Evidence anchor paragraph.",
    "DB:Research Evidence & Signals",
    "Persona Library",
    "Persona anchor paragraph.",
    "DB:Persona Library",
    "Creative Reference Library",
    "Reference anchor paragraph.",
    "DB:Creative Reference Library",
    "Supporting Tables",
    "Support anchor paragraph.",
    "DB:Creative Patterns & Concepts",
    "DB:Market Research Plans",
    "Footer must keep its block ID.",
  ];
  const expectedCreativeOrder = [
    "Ad Concepts",
    "Concepts anchor paragraph.",
    "DB:Ad Concepts",
    "Creative Briefs",
    "Briefs anchor paragraph.",
    "DB:Creative Briefs",
    "Creative footer stays in place.",
  ];
  r.output("persona_order", personaOrder);
  r.output("creative_order", creativeOrder);
  r.assert(same(personaOrder, expectedPersonaOrder), `persona hub order ${JSON.stringify(personaOrder)} != ${JSON.stringify(expectedPersonaOrder)}`);
  r.assert(same(creativeOrder, expectedCreativeOrder), `creative hub order ${JSON.stringify(creativeOrder)} != ${JSON.stringify(expectedCreativeOrder)}`);

  ids.databases = {
    evidence: evidenceDb,
    persona: personaDb,
    reference: referenceDb,
    patterns: patternsDb,
    plans: plansDb,
    concepts: conceptsDb,
    briefs: briefsDb,
  };
  ids.placementExpected = { personaOrder: expectedPersonaOrder, creativeOrder: expectedCreativeOrder };
});

await run.check("K02-relations-ordered-map-warning", "Relations write ordered row-page links, warn relation_not_native, and persist Notion-to-AFFiNE ID map across restarts", async (r) => {
  const { evidence, persona, patterns, plans, concepts } = r.need(ids.databases, "databases");
  r.assert(
    (persona.warnings ?? []).filter((w) => w.code === "relation_not_native").length === 4,
    `Persona Library (4 relations) expected 4 relation_not_native warnings, got ${JSON.stringify(persona.warnings)}`,
  );

  // Migrate target rows with Notion source_ids (leaving SRC.evX unmigrated until K03!).
  const evCreated = await r.tool("affine_create_pages", {
    parent: { data_source_id: evidence.data_source_id },
    pages: [
      { source_id: SRC.evA, properties: { Signal: writeValue("title", "Evidence A (first)"), Kind: writeValue("select", "Sales Call") } },
      { source_id: SRC.evB, properties: { Signal: writeValue("title", "Evidence B (second)"), Kind: writeValue("select", "Interview") } },
    ],
  }, SHAPES.create_pages, "create evidence rows");
  const conceptRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: concepts.data_source_id },
    pages: [{ source_id: SRC.concept1, properties: { Concept: writeValue("title", "Concept Hook Alpha") } }],
  }, SHAPES.create_pages, "create concept row")).pages[0];
  const patternRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: patterns.data_source_id },
    pages: [{ source_id: SRC.pattern1, properties: { Pattern: writeValue("title", "Pattern Social Proof") } }],
  }, SHAPES.create_pages, "create pattern row")).pages[0];
  const planRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: plans.data_source_id },
    pages: [{ source_id: SRC.plan1, properties: { Plan: writeValue("title", "Q1 Interview Plan") } }],
  }, SHAPES.create_pages, "create plan row")).pages[0];

  const [evARow, evBRow] = evCreated.pages;
  ids.rows.evA = evARow.id;
  ids.rows.evB = evBRow.id;
  ids.rows.concept1 = conceptRow.id;
  ids.rows.pattern1 = patternRow.id;
  ids.rows.plan1 = planRow.id;

  // M5 regression: reject using a database row block ID as a position anchor on the host page.
  const evChildren = await collectAll(r, "affine_get_block_children", { block_id: evidence.database_id });
  r.assert(evChildren.length >= 1, "expected row blocks inside evidence database");
  r.error(
    await r.call("affine_create_database", {
      parent: { page_id: ids.hubs.personaHubId },
      title: "Nested Inside Row",
      is_inline: true,
      properties: { Name: { type: "title" } },
      position: { after_block_id: evChildren[0].id },
    }),
    "validation_error",
    "database row anchor rejected",
  );

  // Create Persona 1 referencing [SRC.evB, SRC.evA] (non-alphabetical order!) across all 4 relation columns.
  const p1Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: persona.data_source_id },
    pages: [{
      source_id: SRC.persona1,
      properties: {
        Persona: writeValue("title", "Persona One"),
        "Ad Concepts": { relation: [{ source_id: SRC.concept1 }] },
        "Creative Patterns & Concepts": { relation: [{ source_id: SRC.pattern1 }] },
        "Market Research Plans": { relation: [{ source_id: SRC.plan1 }] },
        "Research Evidence & Signals": { relation: [{ source_id: SRC.evB }, { source_id: SRC.evA }] },
      },
    }],
  }, SHAPES.create_pages, "create persona 1");

  r.assert(
    p1Res.warnings.some((w) => w.code === "relation_not_native"),
    `migrated relation row must warn relation_not_native: ${JSON.stringify(p1Res.warnings)}`,
  );
  const p1 = p1Res.pages[0];
  ids.rows.persona1 = p1.id;
  // Duplicate active source_id on create_pages must fail atomically with validation_error (not partial_write!).
  r.error(
    await r.call("affine_create_pages", {
      parent: { data_source_id: persona.data_source_id },
      pages: [{ source_id: SRC.persona1, properties: { Persona: writeValue("title", "Duplicate Source ID") } }],
    }),
    "validation_error",
    "duplicate active source_id rejected atomically",
  );
  const relIds = p1.properties["Research Evidence & Signals"].relation.map((x) => x.id);
  r.assert(same(relIds, [evBRow.id, evARow.id]), `relation order lost: got ${JSON.stringify(relIds)}, expected [${evBRow.id}, ${evARow.id}]`);

  // Second fresh MCP process proves Notion-to-AFFiNE ID map persists across server restarts!
  const reader = await startServer({ label: "linked-databases-reader", workspaceId });
  try {
    const dbFetch = r.ok(await r.callOn(reader, "affine_fetch", { id: persona.database_id }), "second-process fetch persona db");
    const p1Fetch = r.ok(await r.callOn(reader, "affine_fetch", { id: p1.id }), "second-process fetch persona 1");
    r.output("source_id_map", dbFetch.source_id_map);
    r.assert(p1Fetch.source_id === dashed(SRC.persona1), `row source_id=${p1Fetch.source_id}`);
    r.assert(dbFetch.source_id_map?.[dashed(SRC.persona1)] === p1.id, `missing persona1 in source_id_map`);
    r.assert(dbFetch.source_id_map?.[dashed(SRC.evA)] === evARow.id, `missing evA in source_id_map`);
    r.assert(dbFetch.source_id_map?.[dashed(SRC.evB)] === evBRow.id, `missing evB in source_id_map`);
    r.assert(
      same(p1Fetch.properties["Research Evidence & Signals"].relation.map((x) => x.id), [evBRow.id, evARow.id]),
      "second-process relation order mismatch",
    );
  } finally {
    await reader.close();
  }
});

await run.check("K03-missing-target-warn-and-repair", "Unmigrated relation target warns with source ID and later repair inserts link in exact original order without changing IDs", async (r) => {
  const { evidence, persona } = r.need(ids.databases, "databases");
  // Create Persona 2 referencing [evB, unmigrated evX, evA]
  const p2Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: persona.data_source_id },
    pages: [{
      source_id: SRC.persona2,
      properties: {
        Persona: writeValue("title", "Persona Two (Deferred Link)"),
        "Research Evidence & Signals": {
          relation: [{ source_id: SRC.evB }, { source_id: SRC.evX }, { source_id: SRC.evA }],
        },
      },
    }],
  }, SHAPES.create_pages, "create persona 2 with missing target");

  const expectedMissing = dashed(SRC.evX);
  r.assert(
    p2Res.warnings.some((w) => w.code === "relation_target_missing" && w.message.includes(expectedMissing)),
    `expected relation_target_missing naming ${expectedMissing}, got ${JSON.stringify(p2Res.warnings)}`,
  );
  const p2 = p2Res.pages[0];
  ids.rows.persona2 = p2.id;
  // Only resolved links are stored before repair (no dangling LinkedPage!)
  r.assert(
    same(p2.properties["Research Evidence & Signals"].relation.map((x) => x.id), [ids.rows.evB, ids.rows.evA]),
    `pre-repair links=${JSON.stringify(p2.properties["Research Evidence & Signals"])}`,
  );

  const dbBefore = await r.tool("affine_fetch", { id: persona.database_id }, SHAPES.fetch_database, "fetch persona db before repair");
  r.assert(
    dbBefore.pending_relations?.some((p) => p.row_id === p2.id && p.missing_source_ids.includes(expectedMissing)),
    `pending_relations missing ${expectedMissing}: ${JSON.stringify(dbBefore.pending_relations)}`,
  );
  const colIdsBefore = Object.fromEntries(Object.entries(dbBefore.properties).map(([k, v]) => [k, v.id]));

  // Now migrate the missing target Evidence X!
  const evXRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: evidence.data_source_id },
    pages: [{
      source_id: SRC.evX,
      properties: { Signal: writeValue("title", "Evidence X (repaired)"), Kind: writeValue("select", "Review Mining") },
    }],
  }, SHAPES.create_pages, "migrate missing target evX")).pages[0];
  ids.rows.evX = evXRow.id;

  // Repair relations in place!
  const repaired = await r.tool("affine_update_data_source", {
    data_source_id: persona.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repair persona relations");
  r.output("repair_result", repaired);
  r.assert(repaired.repaired_rows === 1 && repaired.resolved_links === 1, `repair stats=${JSON.stringify(repaired)}`);
  r.assert(repaired.remaining_missing?.length === 0, `remaining_missing=${JSON.stringify(repaired.remaining_missing)}`);

  const p2After = await r.tool("affine_fetch", { id: p2.id }, SHAPES.fetch_page, "fetch persona 2 after repair");
  const evXAfter = await r.tool("affine_fetch", { id: evXRow.id }, SHAPES.fetch_page, "fetch evidence X after repair");
  const dbAfter = await r.tool("affine_fetch", { id: persona.database_id }, SHAPES.fetch_database, "fetch persona db after repair");
  const colIdsAfter = Object.fromEntries(Object.entries(dbAfter.properties).map(([k, v]) => [k, v.id]));
  const repairedOrder = p2After.properties["Research Evidence & Signals"].relation.map((x) => x.id);
  const evXBacklinks = evXAfter.properties.Personas.relation.map((x) => x.id);
  r.output("repaired_order", repairedOrder);
  r.output("evX_dual_backlinks", evXBacklinks);
  r.assert(same(repairedOrder, [ids.rows.evB, evXRow.id, ids.rows.evA]), `repaired order=${JSON.stringify(repairedOrder)}`);
  r.assert(same(evXBacklinks, [p2.id]), `dual reverse relation on Evidence X not synced after repair: ${JSON.stringify(evXBacklinks)}`);
  r.assert(dbAfter.database_id === persona.database_id, "database ID changed");
  r.assert(same(colIdsAfter, colIdsBefore), `column IDs changed: ${JSON.stringify(colIdsAfter)}`);
  r.assert(!dbAfter.pending_relations || dbAfter.pending_relations.length === 0, "pending_relations still non-empty");

  // Repeat repair must be an idempotent no-op!
  const repeat = await r.tool("affine_update_data_source", {
    data_source_id: persona.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repeat repair");
  r.assert(repeat.repaired_rows === 0 && repeat.resolved_links === 0 && repeat.warnings.length === 0, `repeat repair=${JSON.stringify(repeat)}`);
});

await run.check("K04-attachment-column-files", "Reference Image files store in native Attachment column, download cleanly on 0.27.5 with row-page embed, and warn on external/unreferenced/export limits", async (r) => {
  const { reference, briefs } = r.need(ids.databases, "databases");
  const png = pngBytes(32, 24);
  const pdf = Buffer.from("%PDF-1.4\n% AEK-416 synthetic creative reference\n", "utf8");

  const upPng = await r.tool("affine_create_file_upload", { filename: "reference-hero.png", content_type: "image/png" }, SHAPES.create_file_upload, "upload png init");
  const postPng = await postMultipart(upPng, png, "reference-hero.png", "image/png");
  r.assert(postPng.status === 200, `png upload HTTP ${postPng.status}: ${postPng.body}`);
  const attPng = await r.tool("affine_create_attachment", { file_upload_id: upPng.file_upload_id }, SHAPES.create_attachment, "attach png");
  const pngRef = attPng.suggested_markdown.match(/file:\/\/[^)\s"]+/)?.[0];

  const upPdf = await r.tool("affine_create_file_upload", { filename: "creative-spec.pdf", content_type: "application/pdf" }, SHAPES.create_file_upload, "upload pdf init");
  const postPdf = await postMultipart(upPdf, pdf, "creative-spec.pdf", "application/pdf");
  r.assert(postPdf.status === 200, `pdf upload HTTP ${postPdf.status}: ${postPdf.body}`);
  const attPdf = await r.tool("affine_create_attachment", { file_upload_id: upPdf.file_upload_id }, SHAPES.create_attachment, "attach pdf");
  const pdfRef = attPdf.suggested_markdown.match(/file:\/\/[^)\s"]+/)?.[0];

  // Row 1: stored in Reference Image (Attachment column) AND embedded on the row page so 0.27.5 /blobs/v1/ + export work.
  const ref1Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: reference.data_source_id },
    pages: [{
      source_id: SRC.ref1,
      properties: {
        Reference: writeValue("title", "Hero Static Reference"),
        "Reference Image": {
          files: [
            { name: "reference-hero.png", type: "file_upload", file_upload: { id: upPng.file_upload_id } },
            { name: "creative-spec.pdf", type: "file_upload", file_upload: { id: upPdf.file_upload_id } },
          ],
        },
        Persona: { relation: [{ source_id: SRC.persona1 }] },
        "Research Evidence": { relation: [{ source_id: SRC.evA }] },
      },
      content_markdown: `Reference notes.\n\n![reference-hero.png](${pngRef})\n\n<file src="${pdfRef}">creative-spec.pdf</file>\n`,
    }],
  }, SHAPES.create_pages, "create reference row 1");
  const ref1 = ref1Res.pages[0];
  ids.rows.ref1 = ref1.id;
  ids.files = { pngRef, pdfRef, pngBytes: png.length, pdfBytes: pdf.length };

  // Row 2: external URL + unembedded blob warns honestly!
  const upOnlyCell = await r.tool("affine_create_file_upload", { filename: "cell-only.png", content_type: "image/png" }, SHAPES.create_file_upload, "upload cell-only png");
  const postOnlyCell = await postMultipart(upOnlyCell, pngBytes(16, 16), "cell-only.png", "image/png");
  r.assert(postOnlyCell.status === 200, `cell-only upload HTTP ${postOnlyCell.status}`);
  const ref2Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: reference.data_source_id },
    pages: [{
      source_id: SRC.ref2,
      properties: {
        Reference: writeValue("title", "External + Unembedded Ref"),
        "Reference Image": {
          files: [
            { name: "cell-only.png", type: "file_upload", file_upload: { id: upOnlyCell.file_upload_id } },
            { name: "remote.png", external: { url: "https://example.com/remote.png" } },
          ],
        },
      },
      content_markdown: "No embedded file block on this row page.\n",
    }],
  }, SHAPES.create_pages, "create reference row 2");
  r.assert(
    ref2Res.warnings.some((w) => w.code === "file_external_url_not_stored"),
    `expected file_external_url_not_stored: ${JSON.stringify(ref2Res.warnings)}`,
  );
  r.assert(
    ref2Res.warnings.some((w) => w.code === "attachment_blob_unreferenced"),
    `expected attachment_blob_unreferenced on 0.27.5 migration row without page embed: ${JSON.stringify(ref2Res.warnings)}`,
  );

  // M4 regression: updating a row's Reference Image with an unembedded upload also emits attachment_blob_unreferenced!
  const upUpdateOnly = await r.tool("affine_create_file_upload", { filename: "update-only.png", content_type: "image/png" }, SHAPES.create_file_upload, "upload update-only png");
  const postUpdateOnly = await postMultipart(upUpdateOnly, pngBytes(8, 8), "update-only.png", "image/png");
  r.assert(postUpdateOnly.status === 200, `update-only upload HTTP ${postUpdateOnly.status}`);
  const ref2Updated = await r.tool("affine_update_page", {
    page_id: ref2Res.pages[0].id,
    command: "update_properties",
    properties: {
      "Reference Image": {
        files: [{ name: "update-only.png", type: "file_upload", file_upload: { id: upUpdateOnly.file_upload_id } }],
      },
    },
  }, SHAPES.update_page, "update reference row 2 with unembedded blob");
  r.assert(
    ref2Updated.warnings.some((w) => w.code === "attachment_blob_unreferenced"),
    `update_properties missing attachment_blob_unreferenced: ${JSON.stringify(ref2Updated.warnings)}`,
  );

  // Second server process verifies bytes, /blobs/v1/ download URLs, and export warnings!
  const reader = await startServer({ label: "linked-databases-files-reader", workspaceId });
  try {
    const dbFetch = r.ok(await r.callOn(reader, "affine_fetch", { id: reference.database_id }), "fetch reference db");
    r.assert(
      dbFetch.warnings?.some((w) => w.code === "ui_export_drops_database_attachments"),
      `database fetch should warn ui_export_drops_database_attachments: ${JSON.stringify(dbFetch.warnings)}`,
    );
    const rowFetch = r.ok(await r.callOn(reader, "affine_fetch", { id: ref1.id }), "fetch reference row 1");
    r.assert(same(rowFetch.properties["Reference Image"].files, [pngRef, pdfRef]), `files=${JSON.stringify(rowFetch.properties["Reference Image"])}`);
    r.assert(rowFetch.markdown.includes(pngRef) && rowFetch.markdown.includes(pdfRef), `markdown missing file refs`);
    r.assert(rowFetch.warnings?.some((w) => w.code === "ui_export_drops_attachments"), "row fetch missing ui_export_drops_attachments");

    const urls = r.ok(await r.callOn(reader, "affine_get_file_download_urls", { references: [pngRef, pdfRef] }), "get download urls");
    r.assert(urls.files.length === 2 && urls.unresolved.length === 0, `download urls=${JSON.stringify(urls)}`);
    r.assert(urls.files.every((f) => f.url.includes("/blobs/v1/")), `expected /blobs/v1/ URLs: ${JSON.stringify(urls.files)}`);

    const pngContent = r.ok(await r.callOn(reader, "affine_get_file_content", { file_ref: pngRef }), "get png content");
    r.assert(Buffer.from(pngContent.content, "base64").equals(png), "PNG bytes mismatch");
    const pdfContent = r.ok(await r.callOn(reader, "affine_get_file_content", { file_ref: pdfRef }), "get pdf content");
    r.assert(Buffer.from(pdfContent.content, pdfContent.encoding === "utf8" ? "utf8" : "base64").equals(pdf), "PDF bytes mismatch");
  } finally {
    await reader.close();
  }
});

await run.check("K05-creative-briefs-views", "Creative Briefs keeps 3 views (Default view, In Progress, Completed) with column order, hidden columns, nested filters, is_one_of, grouping, and relation view filter warning", async (r) => {
  const { briefs } = r.need(ids.databases, "databases");
  // Deliberately create rows in NON-sorted order and split Persona 1 vs Persona 2 so sort and relation filter are proven!
  const rowsSpec = [
    [SRC.brief6, "B6 Complete Approved", "Complete", "Approved", SRC.persona2, "Note 6"],
    [SRC.brief1, "B1 NotLaunched Draft", "Not Launched", "Draft", SRC.persona1, "Note 1"],
    [SRC.brief4, "B4 NotLaunched Archived", "Not Launched", "Archived", SRC.persona2, "Note 4"],
    [SRC.brief2, "B2 Empty InReview", null, "In Review", SRC.persona1, "Note 2"],
    [SRC.brief5, "B5 Empty Empty", null, null, SRC.persona2, "Note 5"],
    [SRC.brief3, "B3 Live Draft", "Live", "Draft", SRC.persona1, "Note 3"],
  ];
  const createdBriefs = await r.tool("affine_create_pages", {
    parent: { data_source_id: briefs.data_source_id },
    pages: rowsSpec.map(([src, title, launch, status, personaSrc, notes]) => ({
      source_id: src,
      properties: {
        Brief: writeValue("title", title),
        ...(launch ? { "Launch State": writeValue("select", launch) } : {}),
        ...(status ? { "Brief Status": writeValue("status", status) } : {}),
        Persona: { relation: [{ source_id: personaSrc }] },
        Notes: writeValue("rich_text", notes),
      },
    })),
  }, SHAPES.create_pages, "create 6 creative briefs");
  ids.rows.briefs = createdBriefs.pages.map((p) => p.id);

  // View 2: In Progress (nested AND/OR + group_by Brief Status with hide_empty: false)
  const inProgressFilter = {
    and: [
      {
        or: [
          { property: "Launch State", select: { equals: "Not Launched" } },
          { property: "Launch State", select: { is_empty: true } },
        ],
      },
      { property: "Brief Status", status: { does_not_equal: "Archived" } },
    ],
  };
  const vInProgress = await r.tool("affine_create_view", {
    database_id: briefs.database_id,
    data_source_id: briefs.data_source_id,
    name: "In Progress",
    type: "table",
    filter: inProgressFilter,
    group_by: { property: "Brief Status", hide_empty: false, sort: "ascending" },
    properties: [
      { property_id: "Brief", visible: true },
      { property_id: "Brief Status", visible: true },
      { property_id: "Launch State", visible: true },
      { property_id: "Notes", visible: false },
    ],
  }, SHAPES.create_view, "create In Progress view");

  // View 3: Completed (using is_one_of + OR Brief Status Archived)
  const completedFilter = {
    or: [
      { property: "Launch State", select: { is_one_of: ["Live", "Paused", "Complete"] } },
      { property: "Brief Status", status: { equals: "Archived" } },
    ],
  };
  const vCompleted = await r.tool("affine_create_view", {
    database_id: briefs.database_id,
    data_source_id: briefs.data_source_id,
    name: "Completed",
    type: "table",
    filter: completedFilter,
    sorts: [{ property: "Brief", direction: "ascending" }],
    properties: [
      { property_id: "Brief", visible: true },
      { property_id: "Launch State", visible: true },
      { property_id: "Brief Status", visible: true },
      { property_id: "Notes", visible: false },
    ],
  }, SHAPES.create_view, "create Completed view");

  // Extra check: relation filter on saved view emits view_filter_not_native warning and still works in query_data_source
  const vRel = await r.tool("affine_create_view", {
    database_id: briefs.database_id,
    data_source_id: briefs.data_source_id,
    name: "Persona 1 Briefs",
    type: "table",
    filter: { property: "Persona", relation: { contains: ids.rows.persona1 } },
  }, SHAPES.create_view, "create relation-filtered view");
  r.assert(
    vRel.warnings?.some((w) => w.code === "view_filter_not_native"),
    `expected view_filter_not_native warning: ${JSON.stringify(vRel.warnings)}`,
  );

  // Query all three primary views via view_id!
  const viewsList = await r.tool("affine_list_views", { database_id: briefs.database_id }, { results: [SHAPES.view] }, "list briefs views");
  const defaultView = viewsList.results.find((v) => v.name === "Default view");
  r.assert(defaultView, "missing Default view");

  const rawTitlesOf = (q) => q.results.map((row) => row.properties.Brief.title.map((t) => t.plain_text).join(""));
  const qDef = rawTitlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: defaultView.view_id }, SHAPES.query_data_source, "query Default view"));
  const qIp = rawTitlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: vInProgress.view_id }, SHAPES.query_data_source, "query In Progress"));
  const qDone = rawTitlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: vCompleted.view_id }, SHAPES.query_data_source, "query Completed"));
  const qRel = rawTitlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: vRel.view_id }, SHAPES.query_data_source, "query Persona 1 Briefs"));

  r.output("view_rows", { default: qDef, in_progress: qIp, completed: qDone, relation_view: qRel });
  r.assert(qDef.length === 6, `Default view expected 6 rows, got ${qDef.length}`);
  r.assert(same([...qIp].sort(), ["B1 NotLaunched Draft", "B2 Empty InReview", "B5 Empty Empty"]), `In Progress rows=${JSON.stringify(qIp)}`);
  // Completed has ascending Brief sort, so exact returned order (without client-side .sort()) must be B3, B4, B6!
  r.assert(same(qDone, ["B3 Live Draft", "B4 NotLaunched Archived", "B6 Complete Approved"]), `Completed exact sorted rows=${JSON.stringify(qDone)}`);
  // Relation-filtered view must return strictly the 3 Persona One briefs (excluding Persona Two briefs B4, B5, B6)!
  r.assert(same([...qRel].sort(), ["B1 NotLaunched Draft", "B2 Empty InReview", "B3 Live Draft"]), `Persona 1 relation view rows=${JSON.stringify(qRel)}`);

  ids.views.briefs = {
    default: defaultView.view_id,
    inProgress: vInProgress.view_id,
    completed: vCompleted.view_id,
  };
});

// Save IDs for linked-databases-ui.mjs
const receiptsDir = process.env.RECEIPTS_DIR ? path.resolve(process.env.RECEIPTS_DIR) : "/tmp";
writeFileSync(path.join(receiptsDir, "linked-databases-ids.json"), JSON.stringify(ids, null, 2) + "\n", { mode: 0o600 });

process.exit(await run.finish({ workspaceId }));
