#!/usr/bin/env node
// Client Brain acceptance test: the 7 steps from docs/notion-contract.md, driven only through
// affine_* tools over MCP stdio, in one fresh workspace. One JSON receipt per step.
//
//   set -a; . /path/to/affine.env; set +a
//   AFFINE_MCP_ENTRY=dist/index.js RECEIPTS_DIR=/tmp/receipts node tests/contract/client-brain-acceptance.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { clientBrainTemplate, salesCallRow } from "./client-brain-template.mjs";
import {
  FILE_REF, SHAPES, canonicalValueProblems, collectAll, createRun, freshWorkspaceServer, pngBytes,
  postMultipart, readValue, testTempPath, writeProperties, writeValue,
} from "./harness.mjs";

const run = createRun("acceptance");
const template = clientBrainTemplate();
const s = { db: {}, rows: {}, hubs: {} }; // state shared between steps
let workspaceId = null;

const schemaOf = dataSource => Object.fromEntries(Object.entries(dataSource.properties).map(([name, p]) => [name, p.type]));
const mentions = (value, id) => JSON.stringify(value ?? null).includes(id);

async function fetchOk(r, id, label, spec = SHAPES.fetch_page) {
  return await r.tool("affine_fetch", { id }, spec, `fetch ${label}`);
}

await run.check("step-0", "Create one fresh workspace with create_workspace", async r => {
  ({ server: run.server, workspaceId } = await freshWorkspaceServer(r, "acceptance"));
});

await run.check("step-1", "Build a full Client Brain from the template", async r => {
  r.need(run.server, "MCP server");
  r.input("root", template.root.title);
  r.input("hubs", template.hubs.map(h => h.title));
  r.input("databases", template.databases.map(d => ({ title: d.title, hub: d.hub, properties: d.properties, views: d.views ?? [], initial_view: d.initialView ?? null, rows: d.rows.length })));

  const self = await r.tool("affine_get_self", {}, SHAPES.get_self, "affine_get_self");
  r.assert(self.workspace.id === workspaceId, `get_self workspace ${self.workspace.id} is not the fresh workspace ${workspaceId}`);
  s.userId = self.user.id;

  const root = await r.tool("affine_create_pages", {
    parent: { workspace_id: workspaceId },
    pages: [{ properties: { title: writeValue("title", template.root.title) }, content_markdown: template.root.markdown }],
  }, SHAPES.create_pages, "create root");
  s.root = root.pages[0];

  const hubs = await r.tool("affine_create_pages", {
    parent: { page_id: s.root.id },
    pages: template.hubs.map(hub => ({ properties: { title: writeValue("title", hub.title) }, content_markdown: hub.markdown })),
  }, SHAPES.create_pages, "create hubs");
  r.assert(hubs.pages.length === 6, `expected 6 hub pages, got ${hubs.pages.length}`);
  template.hubs.forEach((hub, i) => { s.hubs[hub.key] = hubs.pages[i]; });

  for (const db of template.databases) {
    const properties = Object.fromEntries(Object.entries(db.properties).map(([name, p]) => [name, p.relationTo
      ? { type: "relation", relation: { data_source_id: r.need(s.db[p.relationTo]?.data_source_id, `${p.relationTo} data source`) } }
      : p]));
    const created = await r.tool("affine_create_database", {
      parent: { page_id: s.hubs[db.hub].id },
      title: db.title,
      is_inline: true,
      properties,
      ...(db.initialView ? { initial_view: db.initialView } : {}),
    }, SHAPES.create_database, `create ${db.title}`);
    s.db[db.key] = { ...created, title: db.title, types: Object.fromEntries(Object.entries(db.properties).map(([n, p]) => [n, p.type])), views: {} };
    for (const view of db.views ?? []) {
      const made = await r.tool("affine_create_view", {
        database_id: created.database_id, data_source_id: created.data_source_id, ...view,
      }, SHAPES.create_view, `create view ${db.title}/${view.name}`);
      s.db[db.key].views[view.name] = made.view_id;
    }
  }

  for (const db of template.databases) {
    const pages = db.rows.map(row => {
      const values = Object.fromEntries(Object.entries(row.values).map(([name, value]) => [name,
        db.properties[name].type === "relation" ? value.map(key => r.need(s.rows[key], `row ${key}`)) : value]));
      return { properties: writeProperties(s.db[db.key].types, values) };
    });
    const created = await r.tool("affine_create_pages", { parent: { data_source_id: s.db[db.key].data_source_id }, pages }, SHAPES.create_pages, `rows ${db.title}`);
    r.assert(created.warnings.length === 0, `rows ${db.title} returned warnings ${JSON.stringify(created.warnings)}`);
    db.rows.forEach((row, i) => { s.rows[row.key] = created.pages[i].id; });
  }

  // Root: callout and Client Info.
  const rootPage = await fetchOk(r, s.root.id, "root");
  r.assert(rootPage.title === template.root.title, `root title is ${rootPage.title}`);
  r.assert(rootPage.markdown.includes("<callout"), "root markdown has no callout");
  r.assert(rootPage.markdown.includes("Client Info"), "root markdown has no Client Info section");

  // Six hubs under the root.
  for (const hub of template.hubs) {
    const page = await fetchOk(r, s.hubs[hub.key].id, hub.title);
    r.assert(page.title === hub.title, `hub title ${page.title} != ${hub.title}`);
    r.assert(mentions(page.parent, s.root.id), `hub ${hub.title} parent ${JSON.stringify(page.parent)} is not the root`);
  }

  // Inline databases on their hubs.
  const expected = { persona_brain: ["personas", "evidence", "references", "offers", "research_plans"], creative: ["ad_concepts", "briefs"], learnings: ["learnings"] };
  for (const [hubKey, dbKeys] of Object.entries(expected)) {
    const blocks = await collectAll(r, "affine_get_block_children", { block_id: s.hubs[hubKey].id });
    const inline = blocks.map(b => b.child_database_id).filter(Boolean);
    for (const key of dbKeys) r.assert(inline.includes(s.db[key].database_id), `${s.db[key].title} is not an inline block on hub ${hubKey}`);
  }

  // Creative Briefs views, and that the status filters select the right rows.
  const briefViews = await r.tool("affine_list_views", { database_id: s.db.briefs.database_id }, { results: [SHAPES.view] }, "list_views briefs");
  const byName = Object.fromEntries(briefViews.results.map(v => [v.name, v]));
  for (const name of ["Default", "In Progress", "Completed"]) r.assert(byName[name], `Creative Briefs has no ${name} view (has ${Object.keys(byName).join(", ")})`);
  for (const name of ["In Progress", "Completed"]) {
    const rows = await r.tool("affine_query_data_source", { data_source_id: s.db.briefs.data_source_id, view_id: byName[name].view_id }, null, `query view ${name}`);
    const statuses = rows.results.map(row => readValue("status", row.properties.Status));
    r.assert(statuses.length === 1 && statuses[0] === name, `view ${name} returned statuses ${JSON.stringify(statuses)}`);
  }

  // Verified Learnings sorted by Rank.
  const learnViews = await r.tool("affine_list_views", { database_id: s.db.learnings.database_id }, null, "list_views learnings");
  const byRank = learnViews.results.find(v => v.view_id === s.db.learnings.views["By Rank"]);
  r.assert(byRank && JSON.stringify(byRank.sorts).includes("Rank"), `By Rank view sorts: ${JSON.stringify(byRank?.sorts)}`);
  const ranked = await r.tool("affine_query_data_source", { data_source_id: s.db.learnings.data_source_id, view_id: byRank.view_id }, null, "query By Rank");
  const ranks = ranked.results.map(row => readValue("number", row.properties.Rank));
  r.assert(JSON.stringify(ranks) === "[1,2,3]", `By Rank order is ${JSON.stringify(ranks)}`);

  r.output("root", s.root);
  r.output("hubs", Object.fromEntries(Object.entries(s.hubs).map(([k, v]) => [k, v.id])));
  r.output("databases", Object.fromEntries(Object.entries(s.db).map(([k, v]) => [k, { database_id: v.database_id, data_source_id: v.data_source_id, views: v.views }])));
  r.output("rows", s.rows);
});

await run.check("step-2", "Find the Client Brain by title search and walk block children to Research Evidence & Signals", async r => {
  const title = r.need(s.root?.id && template.root.title, "Client Brain root");
  const found = await r.tool("affine_search", { query: title, filter_type: "page" }, SHAPES.search, "search");
  const hit = found.results.find(item => item.title === title);
  r.assert(hit, `search "${title}" did not return it: ${JSON.stringify(found.results.map(x => x.title))}`);
  r.assert(hit.id === s.root.id, `search hit ${hit.id} is not the root ${s.root.id}`);

  // Breadth-first walk from the root, descending into every block that has children.
  const target = "Research Evidence & Signals";
  const queue = [{ id: hit.id, depth: 0 }];
  const walked = [];
  let databaseId;
  while (queue.length && !databaseId && walked.length < 200) {
    const { id, depth } = queue.shift();
    const blocks = await collectAll(r, "affine_get_block_children", { block_id: id });
    for (const block of blocks) {
      walked.push({ parent: id, id: block.id, type: block.type, has_children: block.has_children, child_database_id: block.child_database_id ?? null });
      if (block.child_database_id) {
        const db = await r.tool("affine_fetch", { id: block.child_database_id }, null, "fetch child database");
        if (db.title === target) { databaseId = block.child_database_id; break; }
      }
      if (block.has_children && depth < 3) queue.push({ id: block.id, depth: depth + 1 });
    }
  }
  r.output("walk", walked);
  r.assert(databaseId, `walking block children from the root never reached ${target}`);

  const db = await r.tool("affine_fetch", { id: databaseId }, SHAPES.fetch_database, "fetch database");
  const dataSourceId = db.data_sources[0]?.data_source_id;
  r.assert(dataSourceId, "database has no data source");
  r.assert(databaseId === s.db.evidence.database_id, `walk found ${databaseId}, created ${s.db.evidence.database_id}`);
  r.assert(dataSourceId === s.db.evidence.data_source_id, `data source ${dataSourceId}, created ${s.db.evidence.data_source_id}`);
  s.evidence = { database_id: databaseId, data_source_id: dataSourceId };
  r.output("database_id", databaseId);
  r.output("data_source_id", dataSourceId);
});

await run.check("step-3", "Read schema, query recent rows, create a typed Sales Call row with a Markdown body, read it back", async r => {
  const dsId = r.need(s.evidence?.data_source_id, "Research Evidence & Signals data source");
  const before = await fetchOk(r, dsId, "data source", SHAPES.fetch_data_source);
  for (const [name, property] of Object.entries(before.properties)) r.shape(property, SHAPES.schema_property, `schema ${name}`);
  const types = schemaOf(before);
  r.assert(before.properties.Type?.options?.some(o => o.name === "Sales Call"), "Type has no Sales Call option");
  r.output("schema_property_count", Object.keys(types).length);

  const recent = await r.tool("affine_query_data_source", {
    data_source_id: dsId, sorts: [{ timestamp: "created_time", direction: "descending" }], page_size: 10,
  }, SHAPES.query_data_source, "query recent");
  r.assert(recent.results.length >= 2, `expected the 2 seeded rows, got ${recent.results.length}`);
  r.output("recent_rows", recent.results.map(row => ({ id: row.id, title: readValue("title", row.properties.Signal) })));

  const attachment = await r.tool("affine_create_attachment", {
    text_content: "Sample call transcript. Invented content for acceptance testing.", filename: "call-transcript.txt",
  }, SHAPES.create_attachment, "create_attachment");
  const row = salesCallRow({ ownerId: s.userId, personaId: s.rows.busy_parent, attachment: { name: "call-transcript.txt", file_upload_id: attachment.file_upload_id } });
  r.input("row_values", row.values);
  r.input("row_markdown", row.markdown);

  const writable = Object.fromEntries(Object.entries(types).filter(([, t]) => !["created_time", "last_edited_time", "unique_id", "formula", "rollup"].includes(t)));
  r.assert(Object.keys(row.values).length === Object.keys(writable).length, `row sets ${Object.keys(row.values).length} of ${Object.keys(writable).length} writable properties`);
  const created = await r.tool("affine_create_pages", {
    parent: { data_source_id: dsId },
    pages: [{ properties: writeProperties(types, row.values), content_markdown: row.markdown }],
  }, SHAPES.create_pages, "create Sales Call row");
  r.assert(
    JSON.stringify(created.warnings.map((w) => w.code)) === JSON.stringify(["attachment_blob_unreferenced"]),
    `row write expected only attachment_blob_unreferenced on 0.27.5 (Attachments cell without row-page embed), got ${JSON.stringify(created.warnings)}`,
  );
  s.salesRow = created.pages[0];

  const page = await fetchOk(r, s.salesRow.id, "Sales Call row");
  const missing = row.fragments.filter(fragment => !page.markdown.includes(fragment));
  r.assert(missing.length === 0, `row markdown lost: ${JSON.stringify(missing)}`);
  const canonical = canonicalValueProblems(page.properties, types);
  r.assert(canonical.length === 0, `row properties not canonical: ${canonical.slice(0, 6).join("; ")}`);

  const got = name => readValue(types[name], page.properties[name]);
  const expectations = [
    ["Signal", got("Signal") === row.values.Signal],
    ["Summary", got("Summary") === row.values.Summary],
    ["Strength", got("Strength") === 8],
    ["Type", got("Type") === "Sales Call"],
    ["Themes", JSON.stringify(got("Themes")) === JSON.stringify(["Speed", "Trust"])],
    ["Review Status", got("Review Status") === "Not started"],
    ["Observed", String(got("Observed")?.start).startsWith("2026-11-03") && String(got("Observed")?.end).startsWith("2026-11-04")],
    ["Actionable", got("Actionable") === true],
    ["Source URL", got("Source URL") === row.values["Source URL"]],
    ["Contact Email", got("Contact Email") === "buyer@example.com"],
    ["Contact Phone", got("Contact Phone") === "+1 555 0100"],
    ["Owner", JSON.stringify(got("Owner")) === JSON.stringify([s.userId])],
    ["Persona", JSON.stringify(got("Persona")) === JSON.stringify([s.rows.busy_parent])],
    ["Attachments", FILE_REF.test(JSON.stringify(page.properties.Attachments))],
    ["Created", page.properties.Created?.created_time != null],
    ["Last Edited", page.properties["Last Edited"]?.last_edited_time != null],
    ["Signal ID", page.properties["Signal ID"]?.unique_id != null],
  ];
  const wrong = expectations.filter(([, ok]) => !ok).map(([name]) => `${name}=${JSON.stringify(page.properties[name])}`);
  r.assert(wrong.length === 0, `read-back mismatch: ${wrong.join("; ").slice(0, 900)}`);

  const after = await fetchOk(r, dsId, "data source after", SHAPES.fetch_data_source);
  r.assert(Object.keys(after.properties).length === Object.keys(before.properties).length,
    `schema property count changed ${Object.keys(before.properties).length} -> ${Object.keys(after.properties).length}`);
  r.assert(Object.keys(page.properties).length === Object.keys(before.properties).length,
    `row has ${Object.keys(page.properties).length} properties, schema has ${Object.keys(before.properties).length}`);
  r.output("row", s.salesRow);
});

await run.check("step-4", "Add one property with an additive update; every other property is identical", async r => {
  const dsId = r.need(s.evidence?.data_source_id, "Research Evidence & Signals data source");
  const before = await fetchOk(r, dsId, "data source before", SHAPES.fetch_data_source);
  const add = { "Follow-up Priority": { type: "select", options: [{ name: "High" }, { name: "Low" }] } };
  r.input("add_properties", add);
  const updated = await r.tool("affine_update_data_source", { data_source_id: dsId, add_properties: add }, SHAPES.update_data_source, "update_data_source");
  r.assert(updated.properties["Follow-up Priority"], "result properties lack the new property");
  const after = await fetchOk(r, dsId, "data source after", SHAPES.fetch_data_source);
  r.assert(Object.keys(after.properties).length === Object.keys(before.properties).length + 1, "property count did not grow by exactly one");
  r.assert(after.properties["Follow-up Priority"]?.type === "select", "new property missing or wrong type");
  const changed = Object.keys(before.properties).filter(name => JSON.stringify(after.properties[name]) !== JSON.stringify(before.properties[name]));
  r.assert(changed.length === 0, `properties changed by an additive update: ${changed.join(", ")}`);
  r.output("unchanged_properties", Object.keys(before.properties));
});

await run.check("step-5", "Search-and-replace patch a page, then insert a page mention on Owner HQ", async r => {
  const row = r.need(s.salesRow, "Sales Call row");
  const ownerHq = r.need(s.hubs.owner_hq, "Owner HQ");
  const replacement = "The buyer wants weekly restock and a shared forecast.";
  const patched = await r.tool("affine_update_page", {
    page_id: row.id, command: "update_content", content_updates: [{ old_str: "PLACEHOLDER_SUMMARY", new_str: replacement }],
  }, SHAPES.update_page, "update_content");
  r.assert(patched.warnings.length === 0, `update_content warnings ${JSON.stringify(patched.warnings)}`);
  const page = await fetchOk(r, row.id, "row after patch");
  r.assert(page.markdown.includes(replacement) && !page.markdown.includes("PLACEHOLDER_SUMMARY"), "replace did not apply");

  const mention = `<mention-page url="${row.url}">Sales call row</mention-page>`;
  r.input("mention", mention);
  const inserted = await r.tool("affine_update_page", {
    page_id: ownerHq.id, command: "insert_content_after", selection: "## Key links", new_str: mention,
  }, SHAPES.update_page, "insert_content_after");
  r.assert(inserted.warnings.length === 0, `insert warnings ${JSON.stringify(inserted.warnings)}`);
  const hq = await fetchOk(r, ownerHq.id, "Owner HQ");
  const at = hq.markdown.indexOf("<mention-page");
  r.assert(at >= 0 && hq.markdown.slice(at).split("</mention-page>")[0].includes(row.id), "Owner HQ has no mention of the row");
  r.assert(at > hq.markdown.indexOf("Key links"), "mention is not after the Key links anchor");
  r.output("owner_hq_markdown", hq.markdown);
});

await run.check("step-6", "Upload a local PNG, embed it in a page, fetch to confirm the image block", async r => {
  const row = r.need(s.salesRow, "Sales Call row");
  const file = path.join(testTempPath("png"), "evidence-chart.png");
  writeFileSync(file, pngBytes());
  const bytes = readFileSync(file);
  r.input("local_file", { path: file, bytes: bytes.length });

  const upload = await r.tool("affine_create_file_upload", { filename: "evidence-chart.png", content_type: "image/png" }, SHAPES.create_file_upload, "create_file_upload");
  const posted = await postMultipart(upload, bytes, "evidence-chart.png", "image/png");
  r.output("multipart_post", posted);
  r.assert(posted.status >= 200 && posted.status < 300, `multipart POST returned ${posted.status}`);

  const ref = upload.suggested_markdown.match(FILE_REF)?.[0];
  r.assert(ref, `suggested_markdown has no file:// reference: ${upload.suggested_markdown}`);
  const embedded = await r.tool("affine_update_page", {
    page_id: row.id, command: "insert_content_after", selection: "## Context", new_str: upload.suggested_markdown,
  }, SHAPES.update_page, "embed image");
  r.assert(embedded.warnings.length === 0, `embed warnings ${JSON.stringify(embedded.warnings)}`);
  const page = await fetchOk(r, row.id, "row with image");
  const image = page.markdown.match(/!\[[^\]]*\]\((file:\/\/[^)\s]+)\)/);
  r.assert(image, "fetched markdown has no image block");
  r.assert(image[1] === ref, `image ref ${image[1]} is not the uploaded ${ref}`);
  s.imageRef = ref;
  r.output("image_markdown", image[0]);

  // The stored blocks must hold an image block, not only the fetched Markdown text.
  const blocks = await collectAll(r, "affine_get_block_children", { block_id: row.id });
  const imageBlock = blocks.find(b => b.type === "image");
  r.assert(imageBlock, `no image block among the page's children: ${JSON.stringify(blocks.map(b => b.type))}`);
  r.output("image_block", imageBlock);
  const content = await r.tool("affine_get_file_content", { file_ref: ref }, undefined, "get_file_content");
  const stored = typeof content === "string" ? content : content.content ?? content.data ?? content.base64 ?? content.text;
  r.assert(Buffer.from(stored, "base64").equals(bytes), "stored file bytes differ from the uploaded PNG");
});

await run.check("step-7", "Move a row from its database to a page, trash it, restore it", async r => {
  const row = r.need(s.salesRow, "Sales Call row");
  const dest = r.need(s.hubs.learnings, "Verified Learnings hub");
  const moved = await r.tool("affine_move_pages", { page_ids: [row.id], new_parent: { page_id: dest.id } }, SHAPES.move_pages, "move_pages");
  r.assert(moved.moved[0]?.id === row.id && mentions(moved.moved[0].parent, dest.id), `moved: ${JSON.stringify(moved.moved)}`);
  const remaining = await collectAll(r, "affine_query_data_source", { data_source_id: s.evidence.data_source_id });
  r.assert(!remaining.some(x => x.id === row.id), "row is still in Research Evidence & Signals after the move");
  r.assert(mentions((await fetchOk(r, row.id, "moved row")).parent, dest.id), "fetched parent is not the destination page");

  const trashed = await r.tool("affine_delete_pages", { page_ids: [row.id], user_confirmed: true }, SHAPES.trashed, "delete_pages");
  r.assert(trashed.trashed.includes(row.id), `trashed: ${JSON.stringify(trashed.trashed)}`);
  r.error(await r.call("affine_fetch", { id: row.id }), "object_not_found", "fetch trashed row");

  const restored = await r.tool("affine_restore_pages", { page_ids: [row.id], user_confirmed: true }, SHAPES.restored, "restore_pages");
  r.assert(restored.restored.includes(row.id), `restored: ${JSON.stringify(restored.restored)}`);
  const back = await fetchOk(r, row.id, "restored row");
  r.assert(mentions(back.parent, dest.id), "restored row lost its parent");
  r.assert(back.markdown.includes("# Call notes") && (!s.imageRef || back.markdown.includes(s.imageRef)), "restored row lost content");
});

process.exit(await run.finish({ workspaceId }));
