#!/usr/bin/env node
// AEK-416 linked Notion database verification suite (API half).
// Runs over real MCP stdio against a disposable AFFiNE 0.27.5 stack mirroring the real
// Notion schemas, views, placement, and live AFFiNE skeleton structure for:
//   - Persona Library (18 properties, Default view)
//   - VibeGate Creative Reference Library (21 properties, Reference Image Attachment column, brown Learning Captured, Default view)
//   - Creative Briefs (19 properties, 3 views: Default view, In Progress [hide_empty:true + manual order], Completed)
//   - Mirrored live Client & Persona Brain (GxdeKQ6Pgq) and Creative Briefs & Outputs (8UhH9CaMq5) hubs with linked-doc cards
//     and empty single-paragraph skeleton docs (yhOJGZYDf4, 0Fd-ilNIeR, bZt2W9iZAi).
// Writes linked-databases-ids.json to RECEIPTS_DIR for linked-databases-ui.mjs.
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  SHAPES, collectAll, createRun, freshWorkspaceServer, pngBytes, postMultipart, startServer, writeValue,
} from "./harness.mjs";
import {
  PERSONA_DEFAULT_ORDER,
  REFERENCE_DEFAULT_ORDER,
  BRIEFS_ALL_COLUMNS,
  BRIEFS_DEFAULT_VISIBLE,
  BRIEFS_IN_PROGRESS_VISIBLE,
  BRIEFS_COMPLETED_VISIBLE,
  BRIEF_STATUS_MANUAL_ORDER,
  viewPropertiesFor,
  expectedViewLayout,
  personaBaseProperties,
  referenceBaseProperties,
  briefsProperties,
  assertSchemaParity,
} from "./fixtures/client-brain-linked-databases.mjs";

const run = createRun("linked-databases");
let workspaceId = null;
const ids = { workspace_id: null, hubs: {}, skeletonDocs: {}, cards: {}, databases: {}, rows: {}, views: {}, files: {} };

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const option = (...names) => names.map((name) => ({ name }));

// Synthetic Notion-style 32-hex IDs for fixture rows (real Notion databases currently have 0 rows).
const SRC = {
  evA: "43ef445b91ce813bb292e0e0be66a401",
  evB: "43ef445b91ce813bb292e0e0be66a402",
  evX: "43ef445b91ce813bb292e0e0be66a403", // migrated AFTER Persona row to test AC2 repair
  concept1: "43ef445b91ce813bb292e0e0be66a501",
  plan1: "43ef445b91ce813bb292e0e0be66a601",
  copy1: "43ef445b91ce813bb292e0e0be66a602",
  learning1: "43ef445b91ce813bb292e0e0be66a603",
  persona1: "43ef445b91ce813bb292e0e0be66a801",
  persona2: "43ef445b91ce813bb292e0e0be66a802",
  ref1: "43ef445b91ce818385d7fadd6662e501",
  ref2: "43ef445b91ce818385d7fadd6662e502",
  cb1: "43ef445b91ce81989fbfeea84c411801",
  cb2: "43ef445b91ce81989fbfeea84c411802",
  cb3: "43ef445b91ce81989fbfeea84c411803",
  cb4: "43ef445b91ce81989fbfeea84c411804",
  cb5: "43ef445b91ce81989fbfeea84c411805",
  cb6: "43ef445b91ce81989fbfeea84c411806",
  cb7: "43ef445b91ce81989fbfeea84c411807",
  cb8: "43ef445b91ce81989fbfeea84c411808",
  cb9: "43ef445b91ce81989fbfeea84c411809",
};
const dashed = (h) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

await run.check("K00-workspace", "Create a fresh workspace on AFFiNE 0.27.5", async (r) => {
  ({ server: run.server, workspaceId } = await freshWorkspaceServer(r, "linked-databases"));
  ids.workspace_id = workspaceId;
});

await run.check("K01-in-place-skeleton-conversion", "Mirror live AFFiNE Client Brain skeletons (hubs, linked-doc cards, empty single-paragraph docs) and convert in place keeping doc IDs, sibling block IDs, and exact Notion inline order", async (r) => {
  r.need(run.server, "MCP server");

  // 1. Create the linked docs mirroring live workspace b13c59c1-d9fd-417a-9f41-40f159679077:
  //    - Three single-empty-paragraph database skeleton docs (yhOJGZYDf4, 0Fd-ilNIeR, bZt2W9iZAi) via create_doc
  //    - Research Evidence skeleton doc (tIApoCraSu), Offer Truth doc, Nurture emails doc, and Supporting Targets doc
  const emptyPersonaDoc = r.ok(await r.call("create_doc", { workspaceId, title: "Persona Library" }), "create empty Persona Library skeleton doc");
  const evidenceDoc = r.ok(await r.call("create_doc", { workspaceId, title: "Research Evidence & Signals" }), "create Research Evidence skeleton doc");
  const emptyRefDoc = r.ok(await r.call("create_doc", { workspaceId, title: "VibeGate Creative Reference Library" }), "create empty Creative Reference skeleton doc");
  const emptyBriefsDoc = r.ok(await r.call("create_doc", { workspaceId, title: "Creative Briefs" }), "create empty Creative Briefs skeleton doc");
  const nurtureDoc = (await r.tool("affine_create_pages", {
    parent: { workspace_id: workspaceId },
    pages: [{ properties: { title: "Nurture emails" }, content_markdown: "Nurture email drafts.\n" }],
  }, SHAPES.create_pages, "create Nurture emails doc")).pages[0];
  const supportingHost = (await r.tool("affine_create_pages", {
    parent: { workspace_id: workspaceId },
    pages: [{ properties: { title: "Supporting Linked Targets" }, content_markdown: "Supporting target tables.\n" }],
  }, SHAPES.create_pages, "create Supporting Targets doc")).pages[0];

  // Confirm the three mirrored skeleton database docs start with one empty paragraph and no database.
  for (const [label, docId] of [
    ["Persona Library skeleton", emptyPersonaDoc.docId],
    ["Creative Reference skeleton", emptyRefDoc.docId],
    ["Creative Briefs skeleton", emptyBriefsDoc.docId],
  ]) {
    const kids = await collectAll(r, "affine_get_block_children", { block_id: docId });
    r.assert(
      kids.length === 1 && kids[0].type === "paragraph" && (kids[0].content?.text ?? "").trim() === "",
      `${label} expected 1 empty paragraph, got ${JSON.stringify(kids)}`,
    );
  }

  // 2. Create the two hubs mirroring live GxdeKQ6Pgq ('Client & Persona Brain') and 8UhH9CaMq5 ('Creative Briefs & Outputs'),
  //    starting with callouts, headings/paragraphs, a contract child_page ('Client, Services & Offer Truth'), and
  //    native affine:embed-linked-doc cards pointing to the skeleton docs.
  const hubs = await r.tool("affine_create_pages", {
    parent: { workspace_id: workspaceId },
    pages: [
      {
        properties: { title: "Client & Persona Brain" },
        content_markdown: [
          '<callout icon="🧠" color="blue">Client & Persona Brain hub overview.</callout>',
          "",
          "Evidence standard",
          "",
          "Offer boundary",
          "",
        ].join("\n"),
      },
      {
        properties: { title: "Creative Briefs & Outputs" },
        content_markdown: [
          '<callout icon="🎬" color="purple">Creative Briefs & Outputs workflow.</callout>',
          "",
          "Flow: Ad Concepts -> Creative Briefs -> Scripts -> Launch -> Learnings.",
          "",
        ].join("\n"),
      },
    ],
  }, SHAPES.create_pages, "create mirrored Client Brain hubs");

  const personaHub = hubs.pages[0];
  const creativeHub = hubs.pages[1];
  ids.hubs = { personaHubId: personaHub.id, creativeHubId: creativeHub.id };

  // Create 'Client, Services & Offer Truth' as a child_page of Client & Persona Brain so K01 exercises child_page.block_id live.
  const offerTruthDoc = (await r.tool("affine_create_pages", {
    parent: { page_id: personaHub.id },
    pages: [{ properties: { title: "Client, Services & Offer Truth" }, content_markdown: "Canonical offer truth.\n" }],
  }, SHAPES.create_pages, "create Offer Truth child page")).pages[0];

  ids.skeletonDocs = {
    personaDocId: emptyPersonaDoc.docId,
    evidenceDocId: evidenceDoc.docId,
    referenceDocId: emptyRefDoc.docId,
    briefsDocId: emptyBriefsDoc.docId,
    offerTruthDocId: offerTruthDoc.id,
    nurtureDocId: nurtureDoc.id,
    supportingHostId: supportingHost.id,
  };

  // Attach native affine:embed-linked-doc cards mirroring GxdeKQ6Pgq and 8UhH9CaMq5.
  const personaCard = r.ok(
    await r.call("append_block", { workspaceId, docId: personaHub.id, type: "embed_linked_doc", pageId: emptyPersonaDoc.docId }),
    "append Persona Library linked card",
  );
  const evidenceCard = r.ok(
    await r.call("append_block", { workspaceId, docId: personaHub.id, type: "embed_linked_doc", pageId: evidenceDoc.docId }),
    "append Research Evidence linked card",
  );
  const referenceCard = r.ok(
    await r.call("append_block", { workspaceId, docId: personaHub.id, type: "embed_linked_doc", pageId: emptyRefDoc.docId }),
    "append Creative Reference linked card",
  );
  await r.tool("affine_append_blocks", {
    block_id: personaHub.id,
    children: [{ type: "paragraph", text: "The rest of Client & Persona Brain." }],
  }, SHAPES.append_blocks, "append trailing block on persona hub");

  const briefsCard = r.ok(
    await r.call("append_block", { workspaceId, docId: creativeHub.id, type: "embed_linked_doc", pageId: emptyBriefsDoc.docId }),
    "append Creative Briefs linked card",
  );
  const nurtureCard = r.ok(
    await r.call("append_block", { workspaceId, docId: creativeHub.id, type: "embed_linked_doc", pageId: nurtureDoc.id }),
    "append Nurture emails linked card",
  );
  ids.cards = {
    personaCardId: `${personaHub.id}:${personaCard.blockId}`,
    evidenceCardId: `${personaHub.id}:${evidenceCard.blockId}`,
    referenceCardId: `${personaHub.id}:${referenceCard.blockId}`,
    briefsCardId: `${creativeHub.id}:${briefsCard.blockId}`,
    nurtureCardId: `${creativeHub.id}:${nurtureCard.blockId}`,
  };

  const personaBefore = await collectAll(r, "affine_get_block_children", { block_id: personaHub.id });
  const creativeBefore = await collectAll(r, "affine_get_block_children", { block_id: creativeHub.id });
  const blockByText = (list, text) => r.need(list.find((b) => (b.content?.text ?? "").trim() === text), `block "${text}"`);
  const cardByTitle = (list, title) => r.need(list.find((b) => b.type === "link_to_page" && b.content?.title === title), `card "${title}"`);
  const childPageByTitle = (list, title) =>
    r.need(list.find((b) => b.type === "child_page" && b.content?.title === title), `child_page "${title}"`);

  // Position validation guards: reject cross-page anchor and dual anchor before mutating.
  r.error(
    await r.call("affine_create_database", {
      parent: { page_id: personaHub.id },
      title: "Bad Position",
      is_inline: true,
      properties: { Name: { type: "title" } },
      position: { after_block_id: blockByText(creativeBefore, "Flow: Ad Concepts -> Creative Briefs -> Scripts -> Launch -> Learnings.").id },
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
        after_block_id: blockByText(personaBefore, "Evidence standard").id,
        before_block_id: blockByText(personaBefore, "Offer boundary").id,
      },
    }),
    "validation_error",
    "both position anchors rejected",
  );

  // 3. Create supporting target databases on Supporting Linked Targets doc so hub placement stays exact to Notion.
  const plansDb = await r.tool("affine_create_database", {
    parent: { page_id: supportingHost.id },
    title: "Market Research Plans",
    is_inline: true,
    properties: { Plan: { type: "title" } },
  }, SHAPES.create_database, "create Market Research Plans db");
  const primaryTextDb = await r.tool("affine_create_database", {
    parent: { page_id: supportingHost.id },
    title: "Primary Text & Headlines",
    is_inline: true,
    properties: { Copy: { type: "title" } },
  }, SHAPES.create_database, "create Primary Text & Headlines db");
  const learningsDb = await r.tool("affine_create_database", {
    parent: { page_id: supportingHost.id },
    title: "Verified Learnings",
    is_inline: true,
    properties: { Learning: { type: "title" } },
  }, SHAPES.create_database, "create Verified Learnings db");

  // 4. Convert Creative Briefs & Outputs in place:
  //    callout, flow paragraph, inline Ad Concepts, inline Creative Briefs, (existing card kept), page 'Nurture emails'
  const flowBlock = blockByText(creativeBefore, "Flow: Ad Concepts -> Creative Briefs -> Scripts -> Launch -> Learnings.");
  const briefsCardBlock = cardByTitle(creativeBefore, "Creative Briefs");
  const conceptsDb = await r.tool("affine_create_database", {
    parent: { page_id: creativeHub.id },
    title: "Ad Concepts",
    is_inline: true,
    properties: { Concept: { type: "title" } },
    position: { after_block_id: flowBlock.id },
  }, SHAPES.create_database, "create inline Ad Concepts");

  // 5. Convert Client & Persona Brain in place at exact Notion order:
  //    callout, 'Evidence standard', 'Offer boundary', child_page 'Client, Services & Offer Truth',
  //    then inline Persona Library, Research Evidence & Signals, VibeGate Creative Reference Library, then the rest.
  const offerTruthChild = childPageByTitle(personaBefore, "Client, Services & Offer Truth");
  r.assert(
    typeof offerTruthChild.block_id === "string" && offerTruthChild.block_id.startsWith(`${personaHub.id}:`),
    `child_page missing host block_id: ${JSON.stringify(offerTruthChild)}`,
  );

  // Place Research Evidence & Signals after the child_page's block_id, then Persona Library before it
  // and VibeGate Creative Reference Library after it (exercising both after_block_id and before_block_id).
  const evidenceDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Research Evidence & Signals",
    is_inline: true,
    properties: {
      Signal: { type: "title" },
      Kind: { type: "select", options: option("Sales Call", "Interview", "Review Mining") },
    },
    position: { after_block_id: offerTruthChild.block_id },
  }, SHAPES.create_database, "create inline Research Evidence & Signals");

  const personaBase = personaBaseProperties({
    plansId: plansDb.data_source_id,
    conceptsId: conceptsDb.data_source_id,
    evidenceId: evidenceDb.data_source_id,
  });
  const personaDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "Persona Library",
    is_inline: true,
    properties: personaBase,
    position: { before_block_id: evidenceDb.database_id },
  }, SHAPES.create_database, "create inline Persona Library");

  const referenceBase = referenceBaseProperties({
    personaId: personaDb.data_source_id,
    evidenceId: evidenceDb.data_source_id,
  });
  const referenceDb = await r.tool("affine_create_database", {
    parent: { page_id: personaHub.id },
    title: "VibeGate Creative Reference Library",
    is_inline: true,
    properties: referenceBase,
    position: { after_block_id: evidenceDb.database_id },
  }, SHAPES.create_database, "create inline VibeGate Creative Reference Library");

  r.assert(
    referenceDb.warnings?.some((w) => w.code === "color_fallback" && w.message.includes("Learning Captured")),
    `Creative Reference Library brown 'Learning Captured' expected color_fallback warning: ${JSON.stringify(referenceDb.warnings)}`,
  );

  const briefsSpec = briefsProperties({
    conceptsId: conceptsDb.data_source_id,
    primaryTextId: primaryTextDb.data_source_id,
    referenceId: referenceDb.data_source_id,
    learningsId: learningsDb.data_source_id,
    plansId: plansDb.data_source_id,
  });
  const briefsDb = await r.tool("affine_create_database", {
    parent: { page_id: creativeHub.id },
    title: "Creative Briefs",
    is_inline: true,
    properties: briefsSpec,
    initial_view: {
      name: "Default view",
      type: "table",
      properties: viewPropertiesFor(BRIEFS_ALL_COLUMNS, BRIEFS_DEFAULT_VISIBLE),
    },
    position: { before_block_id: briefsCardBlock.id },
  }, SHAPES.create_database, "create inline Creative Briefs");

  // Complete mutual dual relations and verify full schema parity (types, option names, and colors) on readback.
  const personaAdded = await r.tool("affine_update_data_source", {
    data_source_id: personaDb.data_source_id,
    add_properties: {
      "Creative Patterns & Concepts": {
        type: "relation",
        relation: { data_source_id: referenceDb.data_source_id, dual_property_name: "Persona" },
      },
    },
  }, SHAPES.update_data_source, "add Persona dual Creative Patterns & Concepts");
  r.assert(personaAdded.warnings?.some((w) => w.code === "relation_not_native"), "add relation must warn relation_not_native");

  const refAdded = await r.tool("affine_update_data_source", {
    data_source_id: referenceDb.data_source_id,
    add_properties: {
      "Creative Briefs": {
        type: "relation",
        relation: { data_source_id: briefsDb.data_source_id, dual_property_name: "VibeGate References" },
      },
    },
  }, SHAPES.update_data_source, "add Reference dual Creative Briefs");
  r.assert(refAdded.warnings?.some((w) => w.code === "relation_not_native"), "add relation must warn relation_not_native");

  const evUpdated = await r.tool("affine_update_data_source", {
    data_source_id: evidenceDb.data_source_id,
    add_properties: {
      Personas: {
        type: "relation",
        relation: { data_source_id: personaDb.data_source_id, dual_property_name: "Research Evidence & Signals" },
      },
    },
  }, SHAPES.update_data_source, "add Evidence dual Personas");
  r.assert(evUpdated.warnings?.some((w) => w.code === "relation_not_native"), "add relation must warn relation_not_native");

  const personaFetched = await r.tool("affine_fetch", { id: personaDb.database_id }, SHAPES.fetch_database, "fetch Persona Library schema");
  const referenceFetched = await r.tool("affine_fetch", { id: referenceDb.database_id }, SHAPES.fetch_database, "fetch Creative Reference schema");
  const briefsFetched = await r.tool("affine_fetch", { id: briefsDb.database_id }, SHAPES.fetch_database, "fetch Creative Briefs schema");
  assertSchemaParity(r, "Persona Library", personaFetched.properties, {
    ...personaBase,
    "Creative Patterns & Concepts": { type: "relation" },
  });
  assertSchemaParity(r, "VibeGate Creative Reference Library", referenceFetched.properties, {
    ...referenceBase,
    "Creative Briefs": { type: "relation" },
  });
  assertSchemaParity(r, "Creative Briefs", briefsFetched.properties, briefsSpec);

  // Order Default view on Persona Library (exact 18-column order) and Creative Reference Library (exact 21-column order).
  const personaViews = await r.tool("affine_list_views", { database_id: personaDb.database_id }, { results: [SHAPES.view] }, "list Persona views");
  await r.tool("affine_update_view", {
    view_id: personaViews.results[0].view_id,
    properties: PERSONA_DEFAULT_ORDER.map((name) => ({ property_id: name, visible: true })),
  }, SHAPES.update_view, "order Persona Library Default view (18 columns)");

  const refViews = await r.tool("affine_list_views", { database_id: referenceDb.database_id }, { results: [SHAPES.view] }, "list Reference views");
  await r.tool("affine_update_view", {
    view_id: refViews.results[0].view_id,
    properties: REFERENCE_DEFAULT_ORDER.map((name) => ({ property_id: name, visible: true })),
  }, SHAPES.update_view, "order Creative Reference Library Default view (21 columns)");

  // Also prove in-place conversion of one mirrored single-empty-paragraph skeleton doc (mirroring yhOJGZYDf4):
  // adding an inline database directly inside the existing empty-paragraph doc keeps its doc ID and pre-existing paragraph ID!
  const emptyDocBefore = await collectAll(r, "affine_get_block_children", { block_id: emptyPersonaDoc.docId });
  const emptyDocDb = await r.tool("affine_create_database", {
    parent: { page_id: emptyPersonaDoc.docId },
    title: "Persona Library (Skeleton Doc Conversion)",
    is_inline: true,
    properties: { Persona: { type: "title" } },
    position: { after_block_id: emptyDocBefore[0].id },
  }, SHAPES.create_database, "convert empty-paragraph skeleton doc in place");
  const emptyDocAfter = await collectAll(r, "affine_get_block_children", { block_id: emptyPersonaDoc.docId });
  r.assert(emptyDocAfter.some((b) => b.id === emptyDocBefore[0].id), "skeleton empty paragraph block ID changed");
  r.assert(emptyDocAfter.some((b) => b.id === emptyDocDb.database_id), "database missing from skeleton doc");

  // Verify every single hub doc ID and pre-existing block ID survived in exact Notion order!
  const personaAfter = await collectAll(r, "affine_get_block_children", { block_id: personaHub.id });
  const creativeAfter = await collectAll(r, "affine_get_block_children", { block_id: creativeHub.id });

  for (const oldBlock of personaBefore) {
    r.assert(
      personaAfter.some((b) => b.id === oldBlock.id),
      `persona hub block ${oldBlock.id} (${oldBlock.type}) was recreated or lost`,
    );
  }
  for (const oldBlock of creativeBefore) {
    r.assert(
      creativeAfter.some((b) => b.id === oldBlock.id),
      `creative hub block ${oldBlock.id} (${oldBlock.type}) was recreated or lost`,
    );
  }

  const labelOf = (b) =>
    b.type === "child_database"
      ? `DB:${b.content?.title ?? b.content?.text}`
      : b.type === "link_to_page"
        ? `CARD:${b.content?.title}`
        : b.type === "child_page"
          ? `CHILD:${b.content?.title}`
          : b.type === "callout"
            ? "CALLOUT"
            : (b.content?.text ?? "").trim();

  const personaOrder = personaAfter.map(labelOf);
  const creativeOrder = creativeAfter.map(labelOf);
  const expectedPersonaOrder = [
    "CALLOUT",
    "Evidence standard",
    "Offer boundary",
    "CHILD:Client, Services & Offer Truth",
    "DB:Persona Library",
    "DB:Research Evidence & Signals",
    "DB:VibeGate Creative Reference Library",
    "CARD:Persona Library",
    "CARD:Research Evidence & Signals",
    "CARD:VibeGate Creative Reference Library",
    "The rest of Client & Persona Brain.",
  ];
  const expectedCreativeOrder = [
    "CALLOUT",
    "Flow: Ad Concepts -> Creative Briefs -> Scripts -> Launch -> Learnings.",
    "DB:Ad Concepts",
    "DB:Creative Briefs",
    "CARD:Creative Briefs",
    "CARD:Nurture emails",
  ];
  r.output("persona_order", personaOrder);
  r.output("creative_order", creativeOrder);
  r.assert(same(personaOrder, expectedPersonaOrder), `persona hub order ${JSON.stringify(personaOrder)} != ${JSON.stringify(expectedPersonaOrder)}`);
  r.assert(same(creativeOrder, expectedCreativeOrder), `creative hub order ${JSON.stringify(creativeOrder)} != ${JSON.stringify(expectedCreativeOrder)}`);
  const personaCalloutChildren = await collectAll(r, "affine_get_block_children", { block_id: personaAfter[0].id });
  const creativeCalloutChildren = await collectAll(r, "affine_get_block_children", { block_id: creativeAfter[0].id });
  r.assert(
    personaCalloutChildren.some((b) => (b.content?.text ?? "").includes("Client & Persona Brain hub overview.")),
    `persona callout child text missing: ${JSON.stringify(personaCalloutChildren)}`,
  );
  r.assert(
    creativeCalloutChildren.some((b) => (b.content?.text ?? "").includes("Creative Briefs & Outputs workflow.")),
    `creative callout child text missing: ${JSON.stringify(creativeCalloutChildren)}`,
  );

  ids.databases = {
    evidence: evidenceDb,
    persona: personaDb,
    reference: referenceDb,
    plans: plansDb,
    primaryText: primaryTextDb,
    learnings: learningsDb,
    concepts: conceptsDb,
    briefs: briefsDb,
    emptyDocDb,
  };
  ids.expected = {
    personaDefaultOrder: PERSONA_DEFAULT_ORDER,
    referenceDefaultOrder: REFERENCE_DEFAULT_ORDER,
    briefsDefaultVisible: BRIEFS_DEFAULT_VISIBLE,
    briefsInProgressVisible: BRIEFS_IN_PROGRESS_VISIBLE,
    briefsCompletedVisible: BRIEFS_COMPLETED_VISIBLE,
  };
});

await run.check("K02-relations-ordered-map-warning", "Persona Library relations write ordered row-page links, warn relation_not_native, enforce atomic source_id uniqueness, and persist Notion-to-AFFiNE ID map across restarts", async (r) => {
  const { evidence, persona, plans, concepts, primaryText, learnings } = r.need(ids.databases, "databases");
  r.assert(
    (persona.warnings ?? []).filter((w) => w.code === "relation_not_native").length === 3,
    `Persona Library initial 3 relations expected 3 relation_not_native warnings, got ${JSON.stringify(persona.warnings)}`,
  );

  // Migrate target rows with Notion source_ids (leaving SRC.evX unmigrated until K03!).
  // Each side carries its own source-side relation values; deferred targets resolve per database via repair_relations.
  const evCreated = await r.tool("affine_create_pages", {
    parent: { data_source_id: evidence.data_source_id },
    pages: [
      {
        source_id: SRC.evA,
        properties: {
          Signal: writeValue("title", "Evidence A (first)"),
          Kind: writeValue("select", "Sales Call"),
          Personas: { relation: [{ source_id: SRC.persona1 }, { source_id: SRC.persona2 }] },
        },
      },
      {
        source_id: SRC.evB,
        properties: {
          Signal: writeValue("title", "Evidence B (second)"),
          Kind: writeValue("select", "Interview"),
          Personas: { relation: [{ source_id: SRC.persona1 }, { source_id: SRC.persona2 }] },
        },
      },
    ],
  }, SHAPES.create_pages, "create evidence rows");
  const conceptRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: concepts.data_source_id },
    pages: [{ source_id: SRC.concept1, properties: { Concept: writeValue("title", "Concept Hook Alpha") } }],
  }, SHAPES.create_pages, "create concept row")).pages[0];
  const planRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: plans.data_source_id },
    pages: [{ source_id: SRC.plan1, properties: { Plan: writeValue("title", "Q1 Interview Plan") } }],
  }, SHAPES.create_pages, "create plan row")).pages[0];
  const copyRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: primaryText.data_source_id },
    pages: [{ source_id: SRC.copy1, properties: { Copy: writeValue("title", "Primary Headline v1") } }],
  }, SHAPES.create_pages, "create primary text row")).pages[0];
  const learningRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: learnings.data_source_id },
    pages: [{ source_id: SRC.learning1, properties: { Learning: writeValue("title", "Specificity beats hype") } }],
  }, SHAPES.create_pages, "create verified learning row")).pages[0];

  const [evARow, evBRow] = evCreated.pages;
  ids.rows.evA = evARow.id;
  ids.rows.evB = evBRow.id;
  ids.rows.concept1 = conceptRow.id;
  ids.rows.plan1 = planRow.id;
  ids.rows.copy1 = copyRow.id;
  ids.rows.learning1 = learningRow.id;

  // Reject using a database row block ID as a position anchor on the host page.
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

  // Create Persona 1 populating real Persona Library fields + ordered non-alphabetical [SRC.evB, SRC.evA].
  const p1Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: persona.data_source_id },
    pages: [{
      source_id: SRC.persona1,
      properties: {
        Persona: writeValue("title", "Persona One"),
        "Last Reviewed": writeValue("date", { start: "2026-12-20" }),
        "Source Count": writeValue("number", 12),
        "Primary Desire": writeValue("rich_text", "Ship winning ads faster"),
        "Customer State": writeValue("rich_text", "Overwhelmed founder"),
        "Ad-Entry Moment": writeValue("rich_text", "Late-night ROAS dip"),
        "Core Problem": writeValue("rich_text", "Creative fatigue"),
        "Offer / Scope": writeValue("rich_text", "VibeGate audit + sprint"),
        "Core Argument": writeValue("rich_text", "Evidence-backed angles beat guesswork"),
        "Ad Concepts": { relation: [{ source_id: SRC.concept1 }] },
        "Market Research Plans": { relation: [{ source_id: SRC.plan1 }] },
        "Research Evidence & Signals": { relation: [{ source_id: SRC.evB }, { source_id: SRC.evA }] },
        "Creative Patterns & Concepts": { relation: [{ source_id: SRC.ref1 }] },
        Sophistication: writeValue("select", "Stage 3"),
        "Argument Status": writeValue("select", "Approved"),
        Status: writeValue("select", "Active"),
        "Evidence Status": writeValue("select", "Validated"),
        Awareness: writeValue("select", "Solution Aware"),
      },
    }],
  }, SHAPES.create_pages, "create persona 1");

  r.assert(
    p1Res.warnings.some((w) => w.code === "relation_not_native"),
    `migrated relation row must warn relation_not_native: ${JSON.stringify(p1Res.warnings)}`,
  );
  const p1 = p1Res.pages[0];
  ids.rows.persona1 = p1.id;

  // Duplicate active source_id on create_pages must fail atomically with validation_error (not partial_write).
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

await run.check("K03-missing-target-warn-and-repair", "Unmigrated relation target warns with source ID, per-database repair fills deferred links in exact original order without changing IDs, and later paired-relation edits warn dual_relation_not_synced without mutating the reverse side", async (r) => {
  const { evidence, persona } = r.need(ids.databases, "databases");
  const p2Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: persona.data_source_id },
    pages: [{
      source_id: SRC.persona2,
      properties: {
        Persona: writeValue("title", "Persona Two (Deferred Link)"),
        Status: writeValue("select", "Draft"),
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

  // Migrate missing target Evidence X with its own source-side Personas link and repair both databases in place.
  const evXRow = (await r.tool("affine_create_pages", {
    parent: { data_source_id: evidence.data_source_id },
    pages: [{
      source_id: SRC.evX,
      properties: {
        Signal: writeValue("title", "Evidence X (repaired)"),
        Kind: writeValue("select", "Review Mining"),
        Personas: { relation: [{ source_id: SRC.persona2 }] },
      },
    }],
  }, SHAPES.create_pages, "migrate missing target evX")).pages[0];
  ids.rows.evX = evXRow.id;

  const repaired = await r.tool("affine_update_data_source", {
    data_source_id: persona.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repair persona relations");
  r.output("repair_result", repaired);
  r.assert(repaired.repaired_rows === 1 && repaired.resolved_links === 1, `repair stats=${JSON.stringify(repaired)}`);
  r.assert(
    repaired.remaining_missing?.length === 1 && repaired.remaining_missing[0].source_id === dashed(SRC.ref1),
    `expected only unmigrated ref1 remaining_missing, got ${JSON.stringify(repaired.remaining_missing)}`,
  );

  const evRepaired = await r.tool("affine_update_data_source", {
    data_source_id: evidence.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repair evidence relations");
  r.assert(
    evRepaired.repaired_rows === 2 && evRepaired.resolved_links === 4 && evRepaired.remaining_missing?.length === 0,
    `evidence repair stats=${JSON.stringify(evRepaired)}`,
  );
  const evRepeat = await r.tool("affine_update_data_source", {
    data_source_id: evidence.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repeat evidence repair");
  r.assert(evRepeat.repaired_rows === 0 && evRepeat.resolved_links === 0 && evRepeat.warnings.length === 0, `evRepeat=${JSON.stringify(evRepeat)}`);

  const p2After = await r.tool("affine_fetch", { id: p2.id }, SHAPES.fetch_page, "fetch persona 2 after repair");
  const evXAfter = await r.tool("affine_fetch", { id: evXRow.id }, SHAPES.fetch_page, "fetch evidence X after repair");
  const dbAfter = await r.tool("affine_fetch", { id: persona.database_id }, SHAPES.fetch_database, "fetch persona db after repair");
  const colIdsAfter = Object.fromEntries(Object.entries(dbAfter.properties).map(([k, v]) => [k, v.id]));
  const repairedOrder = p2After.properties["Research Evidence & Signals"].relation.map((x) => x.id);
  const evXLinks = evXAfter.properties.Personas.relation.map((x) => x.id);
  r.output("repaired_order", repairedOrder);
  r.output("evX_personas", evXLinks);
  r.assert(same(repairedOrder, [ids.rows.evB, evXRow.id, ids.rows.evA]), `repaired order=${JSON.stringify(repairedOrder)}`);
  r.assert(same(evXLinks, [p2.id]), `Evidence X source-side Personas mismatch: ${JSON.stringify(evXLinks)}`);
  r.assert(dbAfter.database_id === persona.database_id, "database ID changed");
  r.assert(same(colIdsAfter, colIdsBefore), `column IDs changed: ${JSON.stringify(colIdsAfter)}`);

  // Later edit to one side of a paired relation warns dual_relation_not_synced and does NOT mutate the reverse side.
  const oneSideEdit = await r.tool("affine_update_page", {
    page_id: evXRow.id,
    command: "update_properties",
    properties: { Personas: { relation: [{ id: p2.id }, { id: ids.rows.persona1 }] } },
  }, SHAPES.update_page, "edit one side of paired relation");
  r.assert(
    oneSideEdit.warnings?.some((w) => w.code === "dual_relation_not_synced" && w.message.includes("Research Evidence & Signals")),
    `expected dual_relation_not_synced warning: ${JSON.stringify(oneSideEdit.warnings)}`,
  );
  const p1Unchanged = await r.tool("affine_fetch", { id: ids.rows.persona1 }, SHAPES.fetch_page, "confirm reverse side untouched");
  r.assert(
    same(p1Unchanged.properties["Research Evidence & Signals"].relation.map((x) => x.id), [ids.rows.evB, ids.rows.evA]),
    `reverse side must not auto-mutate on one-side edit: ${JSON.stringify(p1Unchanged.properties["Research Evidence & Signals"])}`,
  );
  // Restore Evidence X back to [persona2] so K05 relation view matches strictly 2/3 rows (evA, evB).
  const oneSideRestore = await r.tool("affine_update_page", {
    page_id: evXRow.id,
    command: "update_properties",
    properties: { Personas: { relation: [{ id: p2.id }] } },
  }, SHAPES.update_page, "restore Evidence X Personas");
  r.assert(oneSideRestore.warnings?.some((w) => w.code === "dual_relation_not_synced"), "restore edit should warn dual_relation_not_synced");
});

await run.check("K04-attachment-column-files", "VibeGate Creative Reference Library stores Reference Image files in native Attachment column, downloads cleanly on 0.27.5 with row-page embed, repairs Persona's deferred link, and warns on external/unreferenced/export limits", async (r) => {
  const { reference, persona } = r.need(ids.databases, "databases");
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

  const allBriefSrcs = [SRC.cb1, SRC.cb2, SRC.cb3, SRC.cb4, SRC.cb5, SRC.cb6, SRC.cb7, SRC.cb8, SRC.cb9];

  // Row 1: exact real Creative Reference Library fields + Attachment column + row-page embed + brown-fallback 'Learning Captured'.
  const ref1Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: reference.data_source_id },
    pages: [{
      source_id: SRC.ref1,
      properties: {
        "Creative Pattern / Reference": writeValue("title", "Hero Static Reference"),
        "One-Frame Argument": writeValue("rich_text", "Show the before/after in frame one"),
        Destination: writeValue("url", "https://example.com/landing"),
        "Test Hypothesis": writeValue("rich_text", "High-contrast proof lifts CTR"),
        "Reference Image": {
          files: [
            { name: "reference-hero.png", type: "file_upload", file_upload: { id: upPng.file_upload_id } },
            { name: "creative-spec.pdf", type: "file_upload", file_upload: { id: upPdf.file_upload_id } },
          ],
        },
        Confidence: writeValue("select", "High"),
        "Reference URL": writeValue("url", "https://example.com/ad-library/1"),
        "Record Type": writeValue("select", "Ad"),
        Priority: writeValue("select", "High"),
        Persona: { relation: [{ source_id: SRC.persona1 }] },
        "Creative Briefs": { relation: allBriefSrcs.map((s) => ({ source_id: s })) },
        "Why It Fits": writeValue("rich_text", "Matches founder time crunch"),
        Format: writeValue("select", "Static"),
        "Pain Point": writeValue("rich_text", "Wasted ad spend"),
        "Pattern Type": writeValue("multi_select", ["Hook", "Social Proof"]),
        "Research Evidence": { relation: [{ source_id: SRC.evA }] },
        "Last Reviewed": writeValue("date", { start: "2026-12-22" }),
        "Result / Learning": writeValue("rich_text", "Clear visual hook won"),
        "Performance Evidence": writeValue("select", "Strong"),
        Status: writeValue("select", "Learning Captured"),
        "Source / Creator": writeValue("rich_text", "Internal swipe file"),
      },
      content_markdown: `Reference notes.\n\n![reference-hero.png](${pngRef})\n\n<file src="${pdfRef}">creative-spec.pdf</file>\n`,
    }],
  }, SHAPES.create_pages, "create reference row 1");
  const ref1 = ref1Res.pages[0];
  ids.rows.ref1 = ref1.id;
  ids.files = { pngRef, pdfRef, pngBytes: png.length, pdfBytes: pdf.length };

  // Repair Persona Library's own deferred 'Creative Patterns & Concepts' link to newly migrated ref1 and confirm idempotency.
  const personaRefRepair = await r.tool("affine_update_data_source", {
    data_source_id: persona.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repair persona deferred ref1 link");
  r.assert(
    personaRefRepair.repaired_rows === 1 && personaRefRepair.resolved_links === 1 && personaRefRepair.remaining_missing?.length === 0,
    `personaRefRepair=${JSON.stringify(personaRefRepair)}`,
  );
  const personaRepeat = await r.tool("affine_update_data_source", {
    data_source_id: persona.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repeat persona repair");
  r.assert(personaRepeat.repaired_rows === 0 && personaRepeat.resolved_links === 0 && personaRepeat.warnings.length === 0, `personaRepeat=${JSON.stringify(personaRepeat)}`);
  const p1AfterRef = await r.tool("affine_fetch", { id: ids.rows.persona1 }, SHAPES.fetch_page, "fetch persona 1 for repaired ref link");
  r.assert(
    same(p1AfterRef.properties["Creative Patterns & Concepts"].relation.map((x) => x.id), [ref1.id]),
    `Persona.'Creative Patterns & Concepts' not repaired: ${JSON.stringify(p1AfterRef.properties["Creative Patterns & Concepts"])}`,
  );

  // Row 2: external URL + unembedded blob warns honestly on both create and update_properties.
  const upOnlyCell = await r.tool("affine_create_file_upload", { filename: "cell-only.png", content_type: "image/png" }, SHAPES.create_file_upload, "upload cell-only png");
  const postOnlyCell = await postMultipart(upOnlyCell, pngBytes(16, 16), "cell-only.png", "image/png");
  r.assert(postOnlyCell.status === 200, `cell-only upload HTTP ${postOnlyCell.status}`);
  const ref2Res = await r.tool("affine_create_pages", {
    parent: { data_source_id: reference.data_source_id },
    pages: [{
      source_id: SRC.ref2,
      properties: {
        "Creative Pattern / Reference": writeValue("title", "External + Unembedded Ref"),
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
    `expected attachment_blob_unreferenced: ${JSON.stringify(ref2Res.warnings)}`,
  );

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

  // Second server process verifies bytes, /blobs/v1/ download URLs, and export warnings.
  const reader = await startServer({ label: "linked-databases-files-reader", workspaceId });
  try {
    const dbFetch = r.ok(await r.callOn(reader, "affine_fetch", { id: reference.database_id }), "fetch reference db");
    r.assert(
      dbFetch.warnings?.some((w) => w.code === "ui_export_drops_database_attachments"),
      `database fetch should warn ui_export_drops_database_attachments: ${JSON.stringify(dbFetch.warnings)}`,
    );
    const rowFetch = r.ok(await r.callOn(reader, "affine_fetch", { id: ref1.id }), "fetch reference row 1");
    r.assert(same(rowFetch.properties["Reference Image"].files, [pngRef, pdfRef]), `files=${JSON.stringify(rowFetch.properties["Reference Image"])}`);
    r.assert(rowFetch.markdown.includes(pngRef) && rowFetch.markdown.includes(pdfRef), "markdown missing file refs");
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

await run.check("K05-creative-briefs-views", "Real 19-column Creative Briefs keeps exact 3 views (Default view, In Progress with hide_empty:true and manual Brief Status order, Completed with 4-way OR), no sorts, exact visible columns, per-side repair, and relation view filter warning", async (r) => {
  const { briefs, evidence, reference } = r.need(ids.databases, "databases");

  // 9 fixture rows covering every branch of In Progress and Completed, plus proving manual Brief Status order
  // (Idea, Upcoming, Briefing Shared, Approved, No Brief Status) != alphabetical (Approved, Briefing Shared, Idea, Upcoming)
  // AND proving hide_empty:true hides Creatives Made, Needs Review, and Archived!
  const rowsSpec = [
    // In Progress rows (5):
    { src: SRC.cb1, title: "CB1 NotLaunched Approved", idCode: "VG-001", launch: "Not Launched", briefStatus: "Approved", approval: "Approved", status: "Complete", fmt: "Video", perf: "Untested", next: "Complete", obj: "Prove Approved ranks after Idea/Upcoming/Briefing Shared", learn: "" },
    { src: SRC.cb2, title: "CB2 Empty Idea", idCode: "VG-002", launch: null, briefStatus: "Idea", approval: "Not Submitted", status: "Draft", fmt: "Static", perf: "Untested", next: "Write the Script", obj: "Prove empty Launch State + Idea ranks first manually", learn: "" },
    { src: SRC.cb3, title: "CB3 NotLaunched Upcoming", idCode: "VG-003", launch: "Not Launched", briefStatus: "Upcoming", approval: "Awaiting Review", status: "Ready for Script", fmt: "Copy", perf: "Untested", next: "Review Brief", obj: "Prove Upcoming ranks second manually", learn: "" },
    { src: SRC.cb4, title: "CB4 NotLaunched BriefingShared", idCode: "VG-004", launch: "Not Launched", briefStatus: "Briefing Shared", approval: "Approved with Changes", status: "Script in Progress", fmt: "Video", perf: "Testing", next: "Write the Script", obj: "Prove Briefing Shared ranks third manually", learn: "" },
    { src: SRC.cb5, title: "CB5 Empty Empty", idCode: "VG-005", launch: null, briefStatus: null, approval: "Hold", status: "Draft", fmt: "Static", perf: "Untested", next: "Review Brief", obj: "Prove empty Brief Status passes != Archived and ranks last manually", learn: "" },
    // Completed rows (4):
    { src: SRC.cb6, title: "CB6 Live Approved", idCode: "VG-006", launch: "Live", briefStatus: "Approved", approval: "Approved", status: "Complete", fmt: "Video", perf: "Winner", next: "Complete", obj: "Live branch of Completed", learn: "Strong 3s hook" },
    { src: SRC.cb7, title: "CB7 Paused BriefingShared", idCode: "VG-007", launch: "Paused", briefStatus: "Briefing Shared", approval: "Approved", status: "Complete", fmt: "Static", perf: "Inconclusive", next: "Complete", obj: "Paused branch of Completed", learn: "Needs fresh CTA" },
    { src: SRC.cb8, title: "CB8 Complete Approved", idCode: "VG-008", launch: "Complete", briefStatus: "Approved", approval: "Approved", status: "Complete", fmt: "Copy", perf: "Winner", next: "Complete", obj: "Complete branch of Completed", learn: "Copy beat video" },
    { src: SRC.cb9, title: "CB9 NotLaunched Archived", idCode: "VG-009", launch: "Not Launched", briefStatus: "Archived", approval: "Rejected", status: "Draft", fmt: "Video", perf: "Loser", next: "Review Brief", obj: "Archived branch of Completed (excluded from In Progress)", learn: "Retired angle" },
  ];

  const createdBriefs = await r.tool("affine_create_pages", {
    parent: { data_source_id: briefs.data_source_id },
    pages: rowsSpec.map((spec) => ({
      source_id: spec.src,
      properties: {
        "Creative Brief": writeValue("title", spec.title),
        "Originating Concept": { relation: [{ source_id: SRC.concept1 }] },
        "Approval Decision": writeValue("select", spec.approval),
        Status: writeValue("select", spec.status),
        "Primary Text & Headlines": { relation: [{ source_id: SRC.copy1 }] },
        "VibeGate References": { relation: [{ source_id: SRC.ref1 }] },
        Destination: writeValue("url", "https://example.com/lp"),
        "Asset Link": writeValue("url", `https://example.com/assets/${spec.idCode}`),
        ...(spec.briefStatus ? { "Brief Status": writeValue("select", spec.briefStatus) } : {}),
        ...(spec.launch ? { "Launch State": writeValue("select", spec.launch) } : {}),
        "Stable Creative ID": writeValue("rich_text", spec.idCode),
        "Verified Learnings": { relation: [{ source_id: SRC.learning1 }] },
        ...(spec.learn ? { Learning: writeValue("rich_text", spec.learn) } : {}),
        Format: writeValue("select", spec.fmt),
        "Brief Objective": writeValue("rich_text", spec.obj),
        "Performance Result": writeValue("select", spec.perf),
        "Next Action": writeValue("select", spec.next),
        "Market Research Plans": { relation: [{ source_id: SRC.plan1 }] },
        "Write the Script": writeValue("rich_text", `Script notes for ${spec.idCode}`),
      },
    })),
  }, SHAPES.create_pages, "create 9 Creative Briefs rows");
  ids.rows.briefs = createdBriefs.pages.map((p) => p.id);

  // Repair Creative Reference Library's own deferred Creative Briefs links and confirm all 9 resolve in order.
  const refBriefsRepair = await r.tool("affine_update_data_source", {
    data_source_id: reference.data_source_id,
    repair_relations: true,
  }, SHAPES.update_data_source, "repair reference deferred Creative Briefs links");
  r.assert(
    refBriefsRepair.repaired_rows === 1 && refBriefsRepair.resolved_links === 9 && refBriefsRepair.remaining_missing?.length === 0,
    `refBriefsRepair=${JSON.stringify(refBriefsRepair)}`,
  );
  const ref1AfterBriefs = await r.tool("affine_fetch", { id: ids.rows.ref1 }, SHAPES.fetch_page, "fetch ref 1 for repaired briefs links");
  r.assert(
    same(ref1AfterBriefs.properties["Creative Briefs"].relation.map((x) => x.id), ids.rows.briefs),
    `expected 9 repaired Creative Briefs links in exact order on ref 1, got ${JSON.stringify(ref1AfterBriefs.properties["Creative Briefs"])}`,
  );

  // View 2: In Progress (exact real Notion filter, hide_empty: true, manual Brief Status order, no sort, 8 visible columns)
  const inProgressFilter = {
    and: [
      {
        or: [
          { property: "Launch State", select: { equals: "Not Launched" } },
          { property: "Launch State", select: { is_empty: true } },
        ],
      },
      { property: "Brief Status", select: { does_not_equal: "Archived" } },
    ],
  };
  const vInProgress = await r.tool("affine_create_view", {
    database_id: briefs.database_id,
    data_source_id: briefs.data_source_id,
    name: "In Progress",
    type: "table",
    filter: inProgressFilter,
    group_by: { property: "Brief Status", hide_empty: true, sort: "manual", order: BRIEF_STATUS_MANUAL_ORDER },
    properties: viewPropertiesFor(BRIEFS_ALL_COLUMNS, BRIEFS_IN_PROGRESS_VISIBLE),
  }, SHAPES.create_view, "create real In Progress view");

  // View 3: Completed (exact real Notion 4-way OR via is_one_of + equals, no group, no sort, 7 visible columns)
  const completedFilter = {
    or: [
      { property: "Launch State", select: { is_one_of: ["Live", "Paused", "Complete"] } },
      { property: "Brief Status", select: { equals: "Archived" } },
    ],
  };
  const vCompleted = await r.tool("affine_create_view", {
    database_id: briefs.database_id,
    data_source_id: briefs.data_source_id,
    name: "Completed",
    type: "table",
    filter: completedFilter,
    properties: viewPropertiesFor(BRIEFS_ALL_COLUMNS, BRIEFS_COMPLETED_VISIBLE),
  }, SHAPES.create_view, "create real Completed view");

  // Verify Creative Briefs has EXACTLY 3 views (no extra view polluting tabs!), none has a sort,
  // every view matches all 19 visible + hidden columns in exact order, and In Progress reads back manual order.
  const briefsFetchedNow = await r.tool("affine_fetch", { id: briefs.database_id }, SHAPES.fetch_database, "fetch Creative Briefs property IDs");
  const propNameById = Object.fromEntries(Object.entries(briefsFetchedNow.properties).map(([name, spec]) => [spec.id, name]));
  const viewsList = await r.tool("affine_list_views", { database_id: briefs.database_id }, { results: [SHAPES.view] }, "list briefs views");
  r.assert(
    same(viewsList.results.map((v) => v.name), ["Default view", "In Progress", "Completed"]),
    `expected exact 3 Creative Briefs views, got ${JSON.stringify(viewsList.results.map((v) => v.name))}`,
  );
  const expectedLayouts = {
    "Default view": expectedViewLayout(BRIEFS_ALL_COLUMNS, BRIEFS_DEFAULT_VISIBLE),
    "In Progress": expectedViewLayout(BRIEFS_ALL_COLUMNS, BRIEFS_IN_PROGRESS_VISIBLE),
    Completed: expectedViewLayout(BRIEFS_ALL_COLUMNS, BRIEFS_COMPLETED_VISIBLE),
  };
  for (const v of viewsList.results) {
    r.assert((v.sorts ?? []).length === 0, `view "${v.name}" should have no sort, got ${JSON.stringify(v.sorts)}`);
    const gotLayout = (v.properties ?? []).map((p) => ({ name: propNameById[p.property_id] ?? p.property_id, visible: p.visible }));
    r.assert(
      same(gotLayout, expectedLayouts[v.name]),
      `view "${v.name}" full visible/hidden column layout mismatch: got ${JSON.stringify(gotLayout)}, want ${JSON.stringify(expectedLayouts[v.name])}`,
    );
  }
  const ipViewFetched = viewsList.results.find((v) => v.name === "In Progress");
  r.assert(
    ipViewFetched.group_by?.hide_empty === true &&
      ipViewFetched.group_by?.sort === "manual" &&
      same(ipViewFetched.group_by?.order, BRIEF_STATUS_MANUAL_ORDER),
    `In Progress group_by readback mismatch: ${JSON.stringify(ipViewFetched.group_by)}`,
  );

  // Query all 3 real views via view_id!
  const defaultView = viewsList.results[0];
  const titlesOf = (q) => q.results.map((row) => row.properties["Creative Brief"].title.map((t) => t.plain_text).join(""));
  const qDef = titlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: defaultView.view_id }, SHAPES.query_data_source, "query Default view"));
  const qIp = titlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: vInProgress.view_id }, SHAPES.query_data_source, "query In Progress"));
  const qDone = titlesOf(await r.tool("affine_query_data_source", { data_source_id: briefs.data_source_id, view_id: vCompleted.view_id }, SHAPES.query_data_source, "query Completed"));

  // Also test is_one_of query filter explicitly on Launch State (must match the 3 live/paused/complete rows).
  const qOneOf = titlesOf(await r.tool("affine_query_data_source", {
    data_source_id: briefs.data_source_id,
    filter: { property: "Launch State", select: { is_one_of: ["Live", "Paused", "Complete"] } },
  }, SHAPES.query_data_source, "query Launch State is_one_of"));

  // Test view_filter_not_native on Research Evidence & Signals (strict 2/3 subset: only Evidence A & B link Persona One, Evidence X links only Persona Two!).
  const vRelEv = await r.tool("affine_create_view", {
    database_id: evidence.database_id,
    data_source_id: evidence.data_source_id,
    name: "Persona One Signals",
    type: "table",
    filter: { property: "Personas", relation: { contains: ids.rows.persona1 } },
  }, SHAPES.create_view, "create relation-filtered view on Research Evidence");
  r.assert(
    vRelEv.warnings?.some((w) => w.code === "view_filter_not_native"),
    `expected view_filter_not_native warning: ${JSON.stringify(vRelEv.warnings)}`,
  );
  const qRelEv = (await r.tool("affine_query_data_source", {
    data_source_id: evidence.data_source_id,
    view_id: vRelEv.view_id,
  }, SHAPES.query_data_source, "query relation-filtered Evidence view")).results
    .map((row) => row.properties.Signal.title.map((t) => t.plain_text).join(""))
    .sort();

  r.output("view_rows", { default: qDef, in_progress: qIp, completed: qDone, is_one_of: qOneOf, relation_view_evidence: qRelEv });
  r.assert(qDef.length === 9, `Default view expected 9 rows, got ${qDef.length}`);
  r.assert(
    same([...qIp].sort(), [
      "CB1 NotLaunched Approved",
      "CB2 Empty Idea",
      "CB3 NotLaunched Upcoming",
      "CB4 NotLaunched BriefingShared",
      "CB5 Empty Empty",
    ]),
    `In Progress rows=${JSON.stringify(qIp)}`,
  );
  r.assert(
    same([...qDone].sort(), [
      "CB6 Live Approved",
      "CB7 Paused BriefingShared",
      "CB8 Complete Approved",
      "CB9 NotLaunched Archived",
    ]),
    `Completed rows=${JSON.stringify(qDone)}`,
  );
  r.assert(
    same([...qOneOf].sort(), ["CB6 Live Approved", "CB7 Paused BriefingShared", "CB8 Complete Approved"]),
    `is_one_of rows=${JSON.stringify(qOneOf)}`,
  );
  r.assert(
    same(qRelEv, ["Evidence A (first)", "Evidence B (second)"]),
    `relation-filtered Evidence view expected 2/3 rows, got ${JSON.stringify(qRelEv)}`,
  );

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
