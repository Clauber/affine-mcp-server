#!/usr/bin/env node
// Contract conformance: one call per affine_* tool checked against the result shapes in
// docs/notion-contract.md, plus the error, warning and schema rules from the contract, the
// AFFiNE mapping doc and the AEK-412 spec. One JSON receipt per check.
//
//   set -a; . /path/to/affine.env; set +a
//   AFFINE_MCP_ENTRY=dist/index.js RECEIPTS_DIR=/tmp/receipts node tests/contract/contract-conformance.mjs
import {
  FILE_REF, SHAPES, UUID, canonicalValueProblems, collectAll, config, createRun, freshWorkspaceServer,
  pngBytes, postMultipart, randomUuid, readValue, startServer, writeProperties, writeValue,
} from "./harness.mjs";

const run = createRun("conformance");
const f = {}; // fixture ids
let workspaceId = null;

const title = text => ({ title: writeValue("title", text) });
const page = (text, markdown) => ({ properties: title(text), content_markdown: markdown });
const mentions = (value, id) => JSON.stringify(value ?? null).includes(id);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const FIXTURE_TYPES = { Name: "title", Stage: "select", Status: "status", Score: "number", Notes: "rich_text" };

async function markdownOf(r, id) {
  return (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, `fetch ${id}`)).markdown;
}
async function dataSource(r, id) {
  return r.tool("affine_fetch", { id }, SHAPES.fetch_data_source, "fetch data source");
}
const taskIdOf = ref => (typeof ref === "string" ? ref : ref?.task_id ?? ref?.id);

// ---------- fixture ----------

await run.check("setup", "Fresh workspace and fixture pages, databases and rows", async r => {
  ({ server: run.server, workspaceId } = await freshWorkspaceServer(r, "conformance"));
  f.self = await r.tool("affine_get_self", {}, SHAPES.get_self);
  const [root] = (await r.tool("affine_create_pages", { parent: { workspace_id: workspaceId }, pages: [page("Conformance Root", "Conformance fixture root.\n")] }, SHAPES.create_pages)).pages;
  f.root = root;
  const names = ["Read Target", "Patch Target", "Move Target", "Trash Target", "Duplicate Source", "Comment Target", "Guard Host", "Doomed Host"];
  const children = (await r.tool("affine_create_pages", {
    parent: { page_id: root.id },
    pages: [
      page("Read Target", "Read target body.\n\n## Anchor heading\n\nAnchor paragraph.\n"),
      page("Patch Target", "Alpha beta gamma.\n\nThe dup token here and the dup token there.\n"),
      page("Move Target", "Moves under Read Target.\n"),
      page("Trash Target", "Goes to trash and back.\n"),
      page("Duplicate Source", "Duplicate me.\n"),
      page("Comment Target", "Comments land here.\n"),
      page("Guard Host", "Holds an inline database that replace_content must not drop.\n"),
      page("Doomed Host", "Holds a database that gets trashed and restored.\n"),
    ],
  }, SHAPES.create_pages)).pages;
  names.forEach((name, i) => { f[name] = children[i]; });

  const properties = {
    Name: { type: "title" },
    Stage: { type: "select", options: [{ name: "Alpha" }, { name: "Beta" }] },
    Status: { type: "status", options: [{ name: "Todo" }, { name: "Done" }] },
    Score: { type: "number" },
    Notes: { type: "rich_text" },
  };
  f.db = await r.tool("affine_create_database", { parent: { page_id: root.id }, title: "Fixture DB", is_inline: true, properties }, SHAPES.create_database);
  f.guardDb = await r.tool("affine_create_database", { parent: { page_id: f["Guard Host"].id }, title: "Guarded DB", is_inline: true, properties: { Name: { type: "title" } } }, SHAPES.create_database);
  f.doomedDb = await r.tool("affine_create_database", { parent: { page_id: f["Doomed Host"].id }, title: "Doomed DB", is_inline: true, properties: { Name: { type: "title" } } }, SHAPES.create_database);

  const rows = [["Row A", "Alpha", "Todo", 1], ["Row B", "Beta", "Done", 2], ["Row C", "Alpha", "Done", 3]];
  const created = await r.tool("affine_create_pages", {
    parent: { data_source_id: f.db.data_source_id },
    pages: rows.map(([Name, Stage, Status, Score]) => ({ properties: writeProperties(FIXTURE_TYPES, { Name, Stage, Status, Score, Notes: `${Name} notes` }) })),
  }, SHAPES.create_pages);
  r.assert(created.warnings.length === 0, `row warnings ${JSON.stringify(created.warnings)}`);
  [f.rowA, f.rowB, f.rowC] = created.pages;

  const [mention] = (await r.tool("affine_create_pages", {
    parent: { page_id: root.id },
    pages: [page("Mention Source", `See <mention-page url="${f["Read Target"].url}">Read Target</mention-page> for details.\n`)],
  }, SHAPES.create_pages)).pages;
  f.mentionSource = mention;
  r.output("fixture", { root: root.id, pages: Object.fromEntries(names.map(n => [n, f[n].id])), db: f.db, rows: [f.rowA.id, f.rowB.id, f.rowC.id] });
});

// ---------- A. identity and discovery ----------

await run.check("C01-get_self", "affine_get_self result shape", async r => {
  const self = await r.tool("affine_get_self", {}, SHAPES.get_self);
  r.assert(self.workspace.id === r.need(workspaceId, "workspace"), "workspace is not the configured workspace");
});

await run.check("C02-get_users", "affine_get_users result shape and user_id self", async r => {
  const users = await r.tool("affine_get_users", {}, SHAPES.get_users);
  r.assert(users.results.every(u => ["person", "bot"].includes(u.type)), `user types ${JSON.stringify(users.results.map(u => u.type))}`);
  const self = await r.tool("affine_get_users", { user_id: "self" }, SHAPES.get_users, "get_users self");
  r.assert(self.results[0]?.id === r.need(f.self, "get_self").user.id, "user_id self did not return the caller");
});

await run.check("C03-get_teams", "affine_get_teams result shape", async r => {
  const teams = await r.tool("affine_get_teams", {}, SHAPES.get_teams);
  // The shared stack can hold more than one page of workspaces, so read every page.
  const all = teams.has_more ? await collectAll(r, "affine_get_teams", {}) : teams.results;
  r.output("teams_seen", all.length);
  r.assert(all.some(t => t.id === workspaceId), "teams do not include the workspace");
});

await run.check("C04-search", "affine_search result shape, empty query lists all, title match", async r => {
  const rootId = r.need(f.root, "fixture").id;
  const first = await r.tool("affine_search", { query: "", page_size: 50 }, SHAPES.search, "search empty query");
  const all = first.has_more ? await collectAll(r, "affine_search", { query: "", page_size: 50 }) : first.results;
  r.assert(all.some(x => x.id === rootId), "empty query does not list the root page");
  const hit = await r.tool("affine_search", { query: "Conformance Root" }, SHAPES.search, "search title");
  r.assert(hit.results.some(x => x.id === rootId && x.title === "Conformance Root"), "title search missed the root page");
});

await run.check("C05-list_page_backlinks", "affine_list_page_backlinks result shape", async r => {
  const target = r.need(f["Read Target"], "fixture");
  const links = await r.tool("affine_list_page_backlinks", { page_id: target.id }, SHAPES.list_page_backlinks);
  r.assert(links.backlinks.some(b => b.source.id === r.need(f.mentionSource, "mention source").id), `backlinks ${JSON.stringify(links.backlinks.map(b => b.source.id))}`);
});

// ---------- B. read ----------

await run.check("C06-fetch", "affine_fetch page, database and data source shapes", async r => {
  const pageOut = await r.tool("affine_fetch", { id: r.need(f["Read Target"], "fixture").id }, SHAPES.fetch_page, "fetch page");
  r.assert(pageOut.markdown.includes("Anchor paragraph."), "page markdown lost its body");
  const db = await r.tool("affine_fetch", { id: r.need(f.db, "fixture db").database_id }, SHAPES.fetch_database, "fetch database");
  r.assert(db.data_sources.some(d => d.data_source_id === f.db.data_source_id), "database does not list its data source");
  const ds = await r.tool("affine_fetch", { id: f.db.data_source_id }, SHAPES.fetch_data_source, "fetch data source");
  for (const [name, property] of Object.entries(ds.properties)) r.shape(property, SHAPES.schema_property, `property ${name}`);
  r.assert(ds.database_id === f.db.database_id, "data source database_id mismatch");
  r.output("same_id_for_database_and_data_source", f.db.database_id === f.db.data_source_id);
});

await run.check("C07-get_block_children", "affine_get_block_children result shape", async r => {
  const out = await r.tool("affine_get_block_children", { block_id: r.need(f.root, "fixture").id }, SHAPES.get_block_children);
  const all = out.has_more ? await collectAll(r, "affine_get_block_children", { block_id: f.root.id }) : out.results;
  r.assert(all.some(b => b.child_database_id === f.db.database_id), "root children do not include the inline Fixture DB");
});

await run.check("C08-get_page_property", "affine_get_page_property result shape by id and by name", async r => {
  const row = r.need(f.rowA, "row");
  const ds = await dataSource(r, f.db.data_source_id);
  const byId = await r.tool("affine_get_page_property", { page_id: row.id, property_id: ds.properties.Stage.id }, SHAPES.get_page_property, "by property_id");
  const byName = await r.tool("affine_get_page_property", { page_id: row.id, name: "Stage" }, SHAPES.get_page_property, "by name");
  r.assert(byId.type === "select" && readValue("select", byId.value) === "Alpha", `by id ${JSON.stringify(byId)}`);
  r.assert(readValue("select", byName.value) === "Alpha", `by name ${JSON.stringify(byName)}`);
});

// ---------- C. pages ----------

await run.check("C09-create_pages", "affine_create_pages result shape", async r => {
  const out = await r.tool("affine_create_pages", { parent: { page_id: r.need(f.root, "fixture").id }, pages: [page("Create Probe", "Created by conformance.\n")] }, SHAPES.create_pages);
  r.assert(out.pages.length === 1 && out.warnings.length === 0, `pages ${out.pages.length}, warnings ${JSON.stringify(out.warnings)}`);
  f.createProbe = out.pages[0];
});

await run.check("C10-update_page", "affine_update_page update_properties result shape and effect", async r => {
  const row = r.need(f.rowA, "row");
  const out = await r.tool("affine_update_page", { page_id: row.id, command: "update_properties", properties: { Score: writeValue("number", 5) } }, SHAPES.update_page);
  r.assert(out.page_id === row.id && out.warnings.length === 0, JSON.stringify(out));
  const fetched = await r.tool("affine_fetch", { id: row.id }, SHAPES.fetch_page, "fetch row");
  r.assert(readValue("number", fetched.properties.Score) === 5, `Score is ${JSON.stringify(fetched.properties.Score)}`);
});

await run.check("C11-append_blocks", "affine_append_blocks result shape and effect", async r => {
  const target = r.need(f.createProbe, "create probe page");
  const children = [{ type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "Appended paragraph." } }] } }];
  r.input("block_format", "Notion API block objects (the contract does not define the block shape)");
  const out = await r.tool("affine_append_blocks", { block_id: target.id, children }, SHAPES.append_blocks);
  r.assert(out.results.length === 1, `results ${out.results.length}`);
  r.assert((await markdownOf(r, target.id)).includes("Appended paragraph."), "appended text is not on the page");
});

await run.check("C12-move_pages", "affine_move_pages result shape and effect", async r => {
  const moving = r.need(f["Move Target"], "fixture");
  const dest = f["Read Target"];
  const out = await r.tool("affine_move_pages", { page_ids: [moving.id], new_parent: { page_id: dest.id } }, SHAPES.move_pages);
  r.assert(out.moved[0]?.id === moving.id && mentions(out.moved[0].parent, dest.id), JSON.stringify(out.moved));
});

await run.check("C13-duplicate_page", "affine_duplicate_page returns an async task that yields {id,url}", async r => {
  const source = r.need(f["Duplicate Source"], "fixture");
  const out = await r.tool("affine_duplicate_page", { page_id: source.id }, SHAPES.async_task_ref);
  const taskId = taskIdOf(out.async_task);
  r.assert(typeof taskId === "string", `no task id in ${JSON.stringify(out.async_task)}`);
  let task;
  for (let i = 0; i < 60; i += 1) {
    task = await r.tool("affine_get_async_task", { task_id: taskId }, SHAPES.get_async_task);
    if (["succeeded", "failed"].includes(task.status)) break;
    await sleep(Math.min(2000, Math.max(250, task.poll_after_seconds * 1000)));
  }
  r.assert(task.status === "succeeded", `task ended ${task.status}: ${JSON.stringify(task.error ?? null)}`);
  r.shape(task.result, { id: "string", url: "string" }, "task result");
  r.assert((await markdownOf(r, task.result.id)).includes("Duplicate me."), "duplicate lost the body");
  f.duplicateTask = taskId;
});

await run.check("C14-delete_pages", "affine_delete_pages result shape and trash", async r => {
  const target = r.need(f["Trash Target"], "fixture");
  const out = await r.tool("affine_delete_pages", { page_ids: [target.id], user_confirmed: true }, SHAPES.trashed);
  r.assert(out.trashed.includes(target.id), JSON.stringify(out));
  r.error(await r.call("affine_fetch", { id: target.id }), "object_not_found", "fetch trashed page");
  f.trashed = target;
});

await run.check("C15-restore_pages", "affine_restore_pages result shape and restore", async r => {
  const target = r.need(f.trashed, "trashed page");
  const out = await r.tool("affine_restore_pages", { page_ids: [target.id], user_confirmed: true }, SHAPES.restored);
  r.assert(out.restored.includes(target.id), JSON.stringify(out));
  r.assert((await markdownOf(r, target.id)).includes("Goes to trash and back."), "restored page lost its body");
});

await run.check("C16-get_async_task", "affine_get_async_task result shape, terminal poll, unknown task", async r => {
  const task = await r.tool("affine_get_async_task", { task_id: r.need(f.duplicateTask, "duplicate task") }, SHAPES.get_async_task);
  r.assert(task.status === "succeeded" && task.poll_after_seconds === 0, JSON.stringify(task));
  r.error(await r.call("affine_get_async_task", { task_id: randomUuid() }), "object_not_found", "unknown task");
});

// ---------- D. databases, schema and views ----------

await run.check("C17-create_database", "affine_create_database result shape", async r => {
  const out = await r.tool("affine_create_database", {
    parent: { page_id: r.need(f.createProbe, "create probe").id }, title: "Probe DB", is_inline: true,
    properties: { Title: { type: "title" }, Kind: { type: "select", options: [{ name: "One" }] } },
  }, SHAPES.create_database);
  r.assert(out.properties.Title && out.properties.Kind, `properties ${JSON.stringify(Object.keys(out.properties))}`);
  f.probeDb = out;
});

await run.check("C18-update_data_source", "affine_update_data_source result shape (title)", async r => {
  const db = r.need(f.probeDb, "probe db");
  const out = await r.tool("affine_update_data_source", { data_source_id: db.data_source_id, title: "Probe DB renamed" }, SHAPES.update_data_source);
  r.assert(out.data_source_id === db.data_source_id, JSON.stringify(out));
  r.assert((await dataSource(r, db.data_source_id)).title === "Probe DB renamed", "title not updated");
});

await run.check("C19-query_data_source", "affine_query_data_source shape, canonical values, two-level and/or filter, sort", async r => {
  const ds = r.need(f.db, "fixture db").data_source_id;
  const all = await r.tool("affine_query_data_source", { data_source_id: ds }, SHAPES.query_data_source);
  r.assert(all.results.length === 3, `expected 3 rows, got ${all.results.length}`);
  for (const row of all.results) {
    const problems = canonicalValueProblems(row.properties, FIXTURE_TYPES);
    r.assert(problems.length === 0, `row ${row.id} values not canonical: ${problems.join("; ")}`);
  }
  const filter = { or: [
    { property: "Stage", select: { equals: "Beta" } },
    { and: [{ property: "Status", status: { equals: "Done" } }, { property: "Name", title: { contains: "C" } }] },
  ] };
  r.input("filter", filter);
  const filtered = await r.tool("affine_query_data_source", { data_source_id: ds, filter, sorts: [{ property: "Name", direction: "descending" }] }, SHAPES.query_data_source, "filtered");
  const names = filtered.results.map(row => readValue("title", row.properties.Name));
  r.assert(JSON.stringify(names) === '["Row C","Row B"]', `filter+sort returned ${JSON.stringify(names)}`);
});

await run.check("C20-list_views", "affine_list_views result shape", async r => {
  const out = await r.tool("affine_list_views", { database_id: r.need(f.db, "fixture db").database_id }, { results: [SHAPES.view] });
  r.assert(out.results.length >= 1, "no views");
  f.firstView = out.results[0];
});

await run.check("C21-fetch_view", "affine_fetch_view result shape", async r => {
  const view = r.need(f.firstView, "a view");
  const out = await r.tool("affine_fetch_view", { view_id: view.view_id });
  const got = Array.isArray(out.results) ? out.results[0] : out;
  r.output("wrapped_in_results", Array.isArray(out.results));
  r.shape(got, SHAPES.view, "fetch_view");
  r.assert(got.view_id === view.view_id, "fetched a different view");
});

await run.check("C22-create_view", "affine_create_view result shape, filter and sort take effect", async r => {
  const db = r.need(f.db, "fixture db");
  const out = await r.tool("affine_create_view", {
    database_id: db.database_id, data_source_id: db.data_source_id, name: "Done only", type: "table",
    filter: { property: "Status", status: { equals: "Done" } }, sorts: [{ property: "Score", direction: "descending" }],
  }, SHAPES.create_view);
  const rows = await r.tool("affine_query_data_source", { data_source_id: db.data_source_id, view_id: out.view_id }, SHAPES.query_data_source, "query view");
  const names = rows.results.map(row => readValue("title", row.properties.Name));
  r.assert(JSON.stringify(names) === '["Row C","Row B"]', `view returned ${JSON.stringify(names)}`);
  f.doneView = out.view_id;
});

await run.check("C23-update_view", "affine_update_view result shape and partial update", async r => {
  const viewId = r.need(f.doneView, "created view");
  const out = await r.tool("affine_update_view", { view_id: viewId, name: "Done (renamed)" }, SHAPES.update_view);
  r.assert(out.view_id === viewId, JSON.stringify(out));
  const fetched = await r.tool("affine_fetch_view", { view_id: viewId });
  const view = Array.isArray(fetched.results) ? fetched.results[0] : fetched;
  r.assert(view.name === "Done (renamed)", `name is ${view.name}`);
  r.assert(JSON.stringify(view.filter ?? null).includes("Done"), `partial update dropped the filter: ${JSON.stringify(view.filter)}`);
  r.assert(JSON.stringify(view.sorts ?? null).includes("Score"), `partial update dropped the sorts: ${JSON.stringify(view.sorts)}`);
});

await run.check("C24-delete_databases", "affine_delete_databases result shape, trash and restore", async r => {
  const db = r.need(f.doomedDb, "doomed db");
  const out = await r.tool("affine_delete_databases", { database_ids: [db.database_id], user_confirmed: true }, SHAPES.trashed);
  r.assert(out.trashed.includes(db.database_id), JSON.stringify(out));
  r.error(await r.call("affine_fetch", { id: db.database_id }), "object_not_found", "fetch trashed database");
  const restored = await r.tool("affine_restore_pages", { page_ids: [db.database_id], user_confirmed: true }, SHAPES.restored, "restore database");
  r.assert(restored.restored.includes(db.database_id), JSON.stringify(restored));
  const blocks = await collectAll(r, "affine_get_block_children", { block_id: f["Doomed Host"].id });
  r.assert(blocks.some(b => b.child_database_id === db.database_id), "restored database is not back on its host page with the same id");
});

// ---------- E. files ----------

const png = pngBytes();

await run.check("C25-create_file_upload", "affine_create_file_upload result shape and multipart POST", async r => {
  const upload = await r.tool("affine_create_file_upload", { filename: "conformance.png", content_type: "image/png" }, SHAPES.create_file_upload);
  const posted = await postMultipart(upload, png, "conformance.png", "image/png");
  r.output("multipart_post", posted);
  r.assert(posted.status >= 200 && posted.status < 300, `multipart POST returned ${posted.status}`);
  f.pngRef = upload.suggested_markdown.match(FILE_REF)?.[0];
  r.assert(f.pngRef, `no file:// ref in ${upload.suggested_markdown}`);
});

const attachmentText = "Conformance attachment text.";
await run.check("C26-create_attachment", "affine_create_attachment result shape (text_content)", async r => {
  const out = await r.tool("affine_create_attachment", { text_content: attachmentText, filename: "conformance.txt" }, SHAPES.create_attachment);
  f.textRef = out.suggested_markdown.match(FILE_REF)?.[0];
  r.assert(f.textRef, `no file:// ref in ${out.suggested_markdown}`);
});

await run.check("C27-get_file_content", "affine_get_file_content returns the uploaded bytes", async r => {
  const contentOf = payload => (typeof payload === "string" ? payload : payload.content ?? payload.text ?? payload.base64 ?? payload.data);
  const text = await r.tool("affine_get_file_content", { file_ref: r.need(f.textRef, "text attachment") }, null, "text file");
  r.assert(contentOf(text) === attachmentText, `text content ${JSON.stringify(text).slice(0, 200)}`);
  const binary = await r.tool("affine_get_file_content", { file_ref: r.need(f.pngRef, "png upload") }, null, "png file");
  r.assert(Buffer.from(String(contentOf(binary)), "base64").equals(png), "png content is not the uploaded bytes as base64");
});

await run.check("C28-get_file_download_urls", "affine_get_file_download_urls result shape and unresolved", async r => {
  const bogus = "file://does-not-exist-conformance";
  const pngRef = r.need(f.pngRef, "png upload");
  await r.tool("affine_create_pages", {
    parent: { page_id: r.need(f.root, "fixture").id },
    pages: [page("File URL Host", `![conformance](${pngRef})\n`)],
  }, SHAPES.create_pages, "embed png for source-scoped download url");
  const out = await r.tool("affine_get_file_download_urls", { references: [pngRef, bogus] }, SHAPES.get_file_download_urls);
  r.assert(out.files.some(x => x.reference === pngRef && /^https?:\/\//.test(x.url)), JSON.stringify(out.files));
  r.assert(JSON.stringify(out.unresolved).includes(bogus), `unresolved ${JSON.stringify(out.unresolved)}`);
});

// ---------- F. comments ----------

await run.check("C29-create_comment", "affine_create_comment result shape, page and reply", async r => {
  const target = r.need(f["Comment Target"], "fixture");
  const first = await r.tool("affine_create_comment", { page_id: target.id, markdown: "Sample comment from conformance." }, SHAPES.create_comment);
  const reply = await r.tool("affine_create_comment", { discussion_id: first.discussion_id, markdown: "Sample reply." }, SHAPES.create_comment, "reply");
  r.assert(reply.discussion_id === first.discussion_id, "reply landed in another discussion");
  f.discussion = first.discussion_id;
});

await run.check("C30-get_comments", "affine_get_comments result shape and content", async r => {
  const out = await r.tool("affine_get_comments", { page_id: r.need(f["Comment Target"], "fixture").id }, SHAPES.get_comments);
  const discussion = out.discussions.find(d => d.id === r.need(f.discussion, "discussion"));
  r.assert(discussion, "discussion not returned");
  const texts = discussion.comments.map(c => c.markdown);
  r.assert(texts.some(t => t.includes("Sample comment")) && texts.some(t => t.includes("Sample reply")), `comments ${JSON.stringify(texts)}`);
});

// ---------- errors ----------

await run.check("E01-object_not_found", "Unknown ID is object_not_found", async r => {
  r.error(await r.call("affine_fetch", { id: randomUuid() }), "object_not_found", "fetch random uuid");
});

await run.check("E02-validation_error-bad-id", "Malformed ID is validation_error", async r => {
  r.error(await r.call("affine_fetch", { id: "not a valid id!" }), "validation_error", "fetch malformed id");
});

await run.check("E03-validation_error-bad-type", "Wrong argument type is validation_error with {code,message}", async r => {
  r.error(await r.call("affine_search", { query: "x", page_size: "ten" }), "validation_error", "search page_size string");
});

await run.check("E04-validation_error-unknown-option", "Unknown select option is validation_error and no option is created", async r => {
  const ds = r.need(f.db, "fixture db").data_source_id;
  const before = (await dataSource(r, ds)).properties.Stage.options;
  const err = r.error(await r.call("affine_create_pages", {
    parent: { data_source_id: ds }, pages: [{ properties: writeProperties(FIXTURE_TYPES, { Name: "Bad option row", Stage: "Not An Option" }) }],
  }), "validation_error", "unknown option");
  r.assert(err.message.includes("Stage"), `message does not name the property: ${err.message}`);
  const after = (await dataSource(r, ds)).properties.Stage.options;
  r.assert(JSON.stringify(after) === JSON.stringify(before), "options changed after a rejected write");
  const rows = await collectAll(r, "affine_query_data_source", { data_source_id: ds });
  r.assert(!rows.some(row => readValue("title", row.properties.Name) === "Bad option row"), "rejected row was created");
});

await run.check("E05-validation_error-user_confirmed", "Deletes without user_confirmed:true are validation_error and change nothing", async r => {
  const target = r.need(f.createProbe, "create probe");
  r.error(await r.call("affine_delete_pages", { page_ids: [target.id] }), "validation_error", "delete_pages missing flag");
  r.error(await r.call("affine_delete_pages", { page_ids: [target.id], user_confirmed: false }), "validation_error", "delete_pages false");
  r.error(await r.call("affine_delete_databases", { database_ids: [r.need(f.probeDb, "probe db").database_id] }), "validation_error", "delete_databases missing flag");
  await r.tool("affine_fetch", { id: target.id }, SHAPES.fetch_page, "page still readable");
  await r.tool("affine_fetch", { id: f.probeDb.database_id }, null, "database still readable");
});

await run.check("E06-validation_error-view-types", "list, calendar, gallery and timeline views are validation_error", async r => {
  const db = r.need(f.db, "fixture db");
  const before = (await r.tool("affine_list_views", { database_id: db.database_id })).results.length;
  for (const type of ["list", "calendar", "gallery", "timeline"]) {
    r.error(await r.call("affine_create_view", { database_id: db.database_id, data_source_id: db.data_source_id, name: `${type} view`, type }), "validation_error", `view type ${type}`);
  }
  const after = (await r.tool("affine_list_views", { database_id: db.database_id })).results.length;
  r.assert(after === before, `view count changed ${before} -> ${after}`);
});

await run.check("E07-unauthorized", "Server started with bad credentials returns unauthorized", async r => {
  r.input("credentials", "unknown email at example.com with a random password, login at start async");
  const bad = await startServer({ label: "bad-credentials", email: "nobody-contract@example.com", password: `wrong-${randomUuid()}`, loginAtStart: "async" });
  try {
    r.error(await r.callOn(bad, "affine_get_self", {}), "unauthorized", "get_self");
    r.error(await r.callOn(bad, "affine_search", { query: "" }), "unauthorized", "search");
  } finally {
    await bad.close();
  }
});

await run.check("E08-rate_limited", "rate_limited with retry_after_seconds", async r => {
  r.notTestable("Forcing a 429 needs a request burst against the shared disposable AFFiNE stack. That would throttle the other runs that share the stack, and this suite has no way to inject a 429 between the server and AFFiNE. The {code:\"rate_limited\", retry_after_seconds} mapping needs a unit test that stubs a 429 response.");
});

// ---------- warnings and write rules ----------

await run.check("W01-no_match", "update_content with no match returns a no_match warning and leaves the page unchanged", async r => {
  const target = r.need(f["Patch Target"], "fixture");
  const before = await markdownOf(r, target.id);
  const out = await r.tool("affine_update_page", {
    page_id: target.id, command: "update_content", content_updates: [{ old_str: "text that is not on the page", new_str: "x" }],
  }, SHAPES.update_page);
  r.assert(out.warnings.some(w => w.code === "no_match"), `warnings ${JSON.stringify(out.warnings)}`);
  r.assert((await markdownOf(r, target.id)) === before, "page changed");
});

await run.check("W02-ambiguous-match", "update_content with an ambiguous match is rejected unless replace_all_matches", async r => {
  const target = r.need(f["Patch Target"], "fixture");
  const before = await markdownOf(r, target.id);
  r.error(await r.call("affine_update_page", {
    page_id: target.id, command: "update_content", content_updates: [{ old_str: "dup token", new_str: "single token" }],
  }), "validation_error", "ambiguous old_str");
  r.assert((await markdownOf(r, target.id)) === before, "page changed after a rejected update");
  await r.tool("affine_update_page", {
    page_id: target.id, command: "update_content", content_updates: [{ old_str: "dup token", new_str: "single token", replace_all_matches: true }],
  }, SHAPES.update_page, "replace_all_matches");
  const after = await markdownOf(r, target.id);
  r.assert(!after.includes("dup token") && after.split("single token").length === 3, "replace_all_matches did not replace both");
});

await run.check("W03-replace_content-guard", "replace_content refuses to drop a database without allow_deleting_content", async r => {
  const host = r.need(f["Guard Host"], "fixture");
  const before = await markdownOf(r, host.id);
  r.error(await r.call("affine_update_page", { page_id: host.id, command: "replace_content", new_str: "Only text now.\n" }), "validation_error", "replace_content");
  r.assert((await markdownOf(r, host.id)) === before, "page changed after a refused replace");
  const blocks = await collectAll(r, "affine_get_block_children", { block_id: host.id });
  r.assert(blocks.some(b => b.child_database_id === r.need(f.guardDb, "guard db").database_id), "inline database is gone");
});

await run.check("W04-markdown-roundtrip", "fetch, write the same Markdown back, fetch again gives identical Markdown", async r => {
  const target = r.need(f.createProbe, "page");
  const [roundtrip] = (await r.tool("affine_create_pages", {
    parent: { page_id: f.root.id },
    pages: [page("Round Trip", [
      "# Heading one", "", "## Heading two", "", "### Heading three", "",
      "- bullet", "  - nested bullet", "", "1. first", "2. second", "",
      "- [ ] open task", "- [x] done task", "",
      "<details><summary>Toggle title</summary>", "", "Toggle body.", "", "</details>", "",
      '<callout icon="💡" color="blue">Callout text.</callout>', "", "---", "",
      "<columns><column>", "", "Left column.", "", "</column><column>", "", "Right column.", "", "</column></columns>", "",
      "| A | B |", "| --- | --- |", "| 1 | 2 |", "",
      "```ts", "const x = 1;", "```", "", "> Quoted line.", "",
      f.pngRef ? `![chart](${f.pngRef})` : "", "",
      f.textRef ? `<file src="${f.textRef}">conformance.txt</file>` : "", "",
      `<mention-page url="${target.url}">Create Probe</mention-page>`, "",
    ].join("\n"))],
  }, SHAPES.create_pages)).pages;
  const first = await markdownOf(r, roundtrip.id);
  await r.tool("affine_update_page", { page_id: roundtrip.id, command: "replace_content", new_str: first }, SHAPES.update_page, "write back");
  const second = await markdownOf(r, roundtrip.id);
  r.output("first", first);
  r.assert(second === first, `markdown changed on round trip; second fetch:\n${second}`);
  f.roundtrip = { id: roundtrip.id, markdown: first };
});

// A page edited outside the affine_* tools (a person in AFFiNE, or the legacy tools) is rendered from its blocks.
await run.check("W05-markdown-render-after-outside-edit", "fetch after a non-contract edit renders every block and the edit", async r => {
  const { id, markdown } = r.need(f.roundtrip, "round-trip page from W04");
  await r.tool("append_block", { docId: id, type: "paragraph", text: "Added outside the contract." }, undefined, "legacy append_block");
  const rendered = await markdownOf(r, id);
  r.output("rendered", rendered);
  const expected = `${markdown.trimEnd()}\n\nAdded outside the contract.`;
  r.assert(rendered.trimEnd() === expected, `rendered Markdown differs from the round-trip Markdown plus the edit; got:\n${rendered}`);
});

await run.check("P01-option-ids-preserved", "update_data_source keeps select option IDs when listing every option", async r => {
  const ds = r.need(f.db, "fixture db").data_source_id;
  const before = (await dataSource(r, ds)).properties.Stage.options;
  const options = [...before.map(o => ({ id: o.id, name: o.name })), { name: "Gamma" }];
  await r.tool("affine_update_data_source", { data_source_id: ds, update_properties: { Stage: { type: "select", options } } }, SHAPES.update_data_source);
  const after = (await dataSource(r, ds)).properties.Stage.options;
  for (const option of before) {
    r.assert(after.find(o => o.name === option.name)?.id === option.id, `option ${option.name} id changed`);
  }
  r.assert(after.some(o => o.name === "Gamma"), "new option missing");
  r.assert(readValue("select", (await r.tool("affine_fetch", { id: f.rowB.id })).properties.Stage) === "Beta", "a row lost its option value");
});

await run.check("P02-add-properties-isolated", "add_properties leaves every other property identical; existing name is rejected", async r => {
  const ds = r.need(f.db, "fixture db").data_source_id;
  const before = (await dataSource(r, ds)).properties;
  await r.tool("affine_update_data_source", { data_source_id: ds, add_properties: { "Extra Note": { type: "rich_text" } } }, SHAPES.update_data_source);
  const after = (await dataSource(r, ds)).properties;
  const changed = Object.keys(before).filter(name => JSON.stringify(after[name]) !== JSON.stringify(before[name]));
  r.assert(changed.length === 0 && after["Extra Note"]?.type === "rich_text", `changed: ${changed.join(", ")}`);
  r.error(await r.call("affine_update_data_source", { data_source_id: ds, add_properties: { Stage: { type: "rich_text" } } }), "validation_error", "add existing name");
  r.assert(JSON.stringify((await dataSource(r, ds)).properties) === JSON.stringify(after), "rejected add changed the schema");
});

await run.check("G01-pagination", "page_size 1 pages with has_more and next_cursor", async r => {
  const ds = r.need(f.db, "fixture db").data_source_id;
  const seen = [];
  let cursor;
  for (let i = 0; i < 5; i += 1) {
    const out = await r.tool("affine_query_data_source", { data_source_id: ds, page_size: 1, ...(cursor ? { start_cursor: cursor } : {}) }, SHAPES.query_data_source, `page ${i + 1}`);
    r.assert(out.results.length === 1, `page ${i + 1} has ${out.results.length} rows`);
    seen.push(out.results[0].id);
    if (!out.has_more) { r.assert(out.next_cursor === null, "last page has a next_cursor"); break; }
    r.assert(typeof out.next_cursor === "string", "has_more without next_cursor");
    cursor = out.next_cursor;
  }
  r.assert(seen.length === 3 && new Set(seen).size === 3, `query pages ${JSON.stringify(seen)}`);
  const search = await r.tool("affine_search", { query: "", page_size: 1 }, SHAPES.search, "search page_size 1");
  r.assert(search.results.length === 1 && search.has_more === true && typeof search.next_cursor === "string", "search did not paginate");
  const blocks = await r.tool("affine_get_block_children", { block_id: f.root.id, page_size: 1 }, SHAPES.get_block_children, "block children page_size 1");
  r.assert(blocks.results.length === 1 && blocks.has_more === true, "get_block_children did not paginate");
});

await run.check("I01-id-forms", "IDs accepted as full URL and as dashless UUID; foreign workspace URL rejected", async r => {
  const target = r.need(f["Read Target"], "fixture");
  const byUrl = await r.tool("affine_fetch", { id: target.url }, SHAPES.fetch_page, "page by url");
  r.assert(byUrl.id === target.id, `url resolved to ${byUrl.id}`);
  const dbByUrl = await r.tool("affine_fetch", { id: r.need(f.db, "fixture db").url }, null, "database by url");
  r.assert(dbByUrl.id === f.db.database_id || dbByUrl.database_id === f.db.database_id, "database url resolved elsewhere");

  const dashless = r.need(workspaceId, "workspace").replaceAll("-", "");
  const viaWorkspace = await r.tool("affine_create_pages", { parent: { workspace_id: dashless }, pages: [page("Dashless parent", "Created with a dashless workspace id.\n")] }, SHAPES.create_pages, "dashless workspace_id");
  r.assert(viaWorkspace.pages.length === 1, "dashless workspace id rejected");
  if (UUID.test(target.id)) {
    const byDashless = await r.tool("affine_fetch", { id: target.id.replaceAll("-", "") }, SHAPES.fetch_page, "page by dashless uuid");
    r.assert(byDashless.id === target.id, "dashless page id resolved elsewhere");
  } else {
    r.note(`page ids are not UUIDs (${target.id}), so the dashless form was tested on workspace_id only`);
  }
  const foreign = `${config.baseUrl}/workspace/${randomUuid()}/${target.id}`;
  r.error(await r.call("affine_fetch", { id: foreign }), "validation_error", "foreign workspace url");
});


process.exit(await run.finish({ workspaceId }));
