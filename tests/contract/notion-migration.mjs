#!/usr/bin/env node
// Notion migration fidelity (AEK-415): one black-box check per ticket criterion and spec item, run
// against a fresh workspace with the real VibeGate feature database from
// fixtures/notion-vibegate-features.json (schema, Notion colors, one pilot row, pilot legacy shape).
// Checks assert what a user observes through the affine_* tools. Native state those tools do not
// expose (the title column, view headers, stored option colors, row text) is read with the legacy
// read_database_columns / read_database_cells tools of the same server. A second server process
// stands in for a reload. The database IDs and the expected UI state go to
// notion-migration-ids.json in RECEIPTS_DIR for notion-migration-ui.mjs.
//
//   set -a; . /path/to/affine.env; set +a
//   AFFINE_MCP_ENTRY=dist/index.js RECEIPTS_DIR=/tmp/receipts node tests/contract/notion-migration.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { FILE_REF, SHAPES, collectAll, config, createRun, freshWorkspaceServer, pngBytes, postMultipart, readValue, startServer, writeProperties, writeValue } from "./harness.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/notion-vibegate-features.json", import.meta.url), "utf8"));
const run = createRun("notion-migration");
const f = {}; // fixture ids and results later checks build on
let workspaceId = null;

// Spec item 1: Notion color name -> AFFiNE 0.27.5 tag color. brown has no AFFiNE color and falls back to gray.
const AFFINE_TAG = { default: "white", gray: "gray", brown: "gray", orange: "orange", yellow: "yellow", green: "green", blue: "blue", purple: "purple", pink: "pink", red: "red" };
const tagVar = notion => `var(--affine-tag-${AFFINE_TAG[notion]})`;
const readBack = notion => (notion === "brown" ? "gray" : notion);
const LEGACY_TYPE = { title: "rich-text", rich_text: "rich-text", select: "select", multi_select: "multi-select" };
const ZERO_WIDTH = "\u200b";

const props = fixture.properties;
const names = props.map(p => p.name);
const types = Object.fromEntries(props.map(p => [p.name, p.type]));
const optionProps = props.filter(p => p.options);
const sourceRow = fixture.rows[0];
// AC3: the migrated view is renamed, these columns move to the front in this order, and Media is hidden.
const VIEW_EDIT = { name: "Features by release", first: ["Name", "Release status", "Marketing status", "Media"], hidden: ["Media"] };
const editedOrder = [...VIEW_EDIT.first, ...names.filter(n => !VIEW_EDIT.first.includes(n))];

const title = text => ({ title: writeValue("title", text) });
const page = (text, markdown) => ({ properties: title(text), content_markdown: markdown });
const same = (a, b) => {
  if (a === undefined || b === undefined) return a === b;
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
};
const legacyRef = id => { const [docId, databaseBlockId] = String(id).split(":"); return { docId, databaseBlockId }; };
const sortedIfList = (type, value) => (type === "multi_select" ? [...value].sort() : value);

async function schemaOf(r, id) {
  return (await r.tool("affine_fetch", { id }, SHAPES.fetch_data_source, `fetch ${id}`)).properties;
}
async function nativeColumns(r, id, server = run.server) {
  return r.ok(await r.callOn(server, "read_database_columns", legacyRef(id)), "read_database_columns");
}
async function nativeRows(r, id) {
  return r.ok(await r.call("read_database_cells", legacyRef(id)), "read_database_cells").rows;
}
const rowsOf = (r, id) => collectAll(r, "affine_query_data_source", { data_source_id: id });
const viewsOf = (r, id) => collectAll(r, "affine_list_views", { database_id: id });
const viewNames = (view, schema) => {
  const byId = Object.fromEntries(Object.entries(schema).map(([name, p]) => [p.id, name]));
  return view.properties.map(p => byId[p.property_id] ?? p.property_id);
};
const linkedPageIds = deltas => (deltas ?? []).filter(d => d.attributes?.reference?.type === "LinkedPage").map(d => d.attributes.reference.pageId);
// A fresh server process reads only what AFFiNE stored, as a reload does.
async function afterReload(r, fn) {
  const server = await startServer({ label: "notion-migration-reload", workspaceId });
  try {
    return await fn(async (tool, args) => r.ok(await r.callOn(server, tool, args), `${tool} after reload`), server);
  } finally {
    await server.close();
  }
}
// Builds a database with the old tools only, the way the pilot was built.
async function legacyDatabase(r, docTitle, columns) {
  const host = r.ok(await r.call("create_doc", { title: docTitle, content: "Built with the old database tools." }), "create_doc host");
  const docId = r.need(host.docId, "create_doc docId");
  const block = r.ok(await r.call("append_block", { docId, type: "database", text: docTitle }), "append_block database");
  const databaseBlockId = r.need(block.blockId, "append_block blockId");
  for (const c of columns)
    r.ok(await r.call("add_database_column", { docId, databaseBlockId, name: c.name, type: LEGACY_TYPE[c.type], ...(c.options ? { options: c.options.map(o => o.name) } : {}) }), `add_database_column ${c.name}`);
  return { docId, databaseBlockId, id: `${docId}:${databaseBlockId}` };
}
async function legacyRow(r, db, cells, linkedDocTitle) {
  const added = r.ok(await r.call("add_database_row", { docId: db.docId, databaseBlockId: db.databaseBlockId, cells }), "add_database_row");
  const rowBlockId = r.need(added.rowBlockId, "add_database_row rowBlockId");
  if (linkedDocTitle === undefined) return { rowBlockId, docId: null };
  const doc = r.ok(await r.call("create_doc", { title: linkedDocTitle }), "create_doc row doc");
  r.ok(await r.call("update_database_row", { docId: db.docId, databaseBlockId: db.databaseBlockId, rowBlockId, cells: {}, linkedDocId: doc.docId }), "update_database_row linkedDocId");
  return { rowBlockId, docId: doc.docId };
}
// Opens the stored doc over the workspace socket, as the AFFiNE web app does. `edit` runs in one
// transaction, its changes are pushed, and its return value is returned.
// AFFiNE rate-limits sign-in, so every call reuses one session cookie.
let storedDocCookie;
// A module from the checkout that holds the server under test.
const repoModule = file => import(pathToFileURL(path.join(path.resolve(path.dirname(config.entry), ".."), file)).href);
async function withStoredDoc(docId, edit) {
  const [Y, { loginWithPassword }, ws] = await Promise.all([repoModule("node_modules/yjs/dist/yjs.mjs"), repoModule("dist/auth.js"), repoModule("dist/ws.js")]);
  storedDocCookie ??= (await loginWithPassword(config.baseUrl, config.email, config.password)).cookieHeader;
  const cookieHeader = storedDocCookie;
  const socket = await ws.connectWorkspaceSocket(ws.wsUrlFromGraphQLEndpoint(`${config.baseUrl}/graphql`), cookieHeader);
  try {
    await ws.joinWorkspace(socket, workspaceId);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from((await ws.loadDoc(socket, workspaceId, docId)).missing, "base64"));
    const updates = [];
    doc.on("update", update => updates.push(update));
    let result;
    doc.transact(() => { result = edit(doc, Y); });
    if (updates.length) await ws.pushDocUpdate(socket, workspaceId, docId, Buffer.from(Y.mergeUpdates(updates)).toString("base64"));
    return result;
  } finally {
    socket.disconnect();
  }
}
// The live pilot as the web app left it (read 2026-12-23), which the old tools cannot write: no database
// title, a null header, the {id: "title", width: 260} stand-in the app appends to each view on first open
// while no column is the title, and U+200B as each row's LinkedPage text.
const PILOT_STAND_IN = { id: "title", width: 260 };
const asTheWebAppLeftIt = db => withStoredDoc(db.docId, (doc, Y) => {
  const blocks = doc.getMap("blocks"), block = blocks.get(db.databaseBlockId);
  block.delete("prop:title");
  for (const view of block.get("prop:views")) {
    view.set("header", new Y.Map(Object.entries({ titleColumn: null, iconColumn: null })));
    view.get("columns").push([new Y.Map(Object.entries(PILOT_STAND_IN))]);
  }
  for (const rowId of block.get("sys:children")) {
    const text = blocks.get(rowId).get("prop:text");
    const reference = text.toDelta().find(d => d.attributes?.reference?.type === "LinkedPage")?.attributes.reference;
    if (!reference) throw new Error(`row ${rowId} has no LinkedPage text`);
    text.delete(0, text.length);
    text.insert(0, ZERO_WIDTH, { reference });
  }
});
// The stored doc's Yjs state vector moves on any write, even one that reads back the same.
const storedClock = docId => withStoredDoc(docId, (doc, Y) => Buffer.from(Y.encodeStateVector(doc)).toString("base64"));
const promoteName = id => ({ data_source_id: id, update_properties: { Name: { type: "title" } } });
// The live pilot repair in one call: the database title, Name as the title, and every option recolored by id.
const PILOT_TITLE = "Product Bible: VibeGate features";
const pilotRepair = (id, columns) => ({
  data_source_id: id,
  title: PILOT_TITLE,
  update_properties: {
    Name: { type: "title" },
    ...Object.fromEntries(optionProps.map(p => [p.name, {
      options: columns.find(c => c.name === p.name).options.map(o => ({ id: o.id, name: o.value, color: p.options.find(x => x.name === o.value).color })),
    }])),
  },
});
async function snapshot(r, id) {
  const { title, columns, views } = await nativeColumns(r, id);
  return { title, columns, views, rows: await nativeRows(r, id) };
}
// Everything a reader sees, through both tool sets, with no edit timestamps.
async function fullRead(r, id) {
  const rows = await rowsOf(r, id);
  const docTitles = [];
  for (const row of rows) docTitles.push((await r.tool("affine_fetch", { id: row.id }, SHAPES.fetch_page, `fetch ${row.id}`)).title);
  return {
    native: await snapshot(r, id),
    data_source: await r.tool("affine_fetch", { id }, SHAPES.fetch_data_source, `fetch ${id}`),
    views: await viewsOf(r, id),
    rows: rows.map(row => ({ id: row.id, properties: row.properties })),
    docTitles,
  };
}
const optionIds = columns => Object.fromEntries(columns.filter(c => c.options?.length).map(c => [c.name, c.options.map(o => o.id)]));

await run.check("setup", "Fresh workspace with host pages for the migrated, scratch and page-content cases", async r => {
  ({ server: run.server, workspaceId } = await freshWorkspaceServer(r, "notion-migration"));
  const tools = await run.server.toolNames();
  const legacy = ["create_doc", "append_block", "add_database_column", "add_database_row", "update_database_row", "read_database_columns", "read_database_cells"];
  r.output("missing_legacy_tools", legacy.filter(t => !tools.includes(t)));
  r.assert(legacy.every(t => tools.includes(t)), "the server does not expose every legacy database tool this suite uses");
  [f.root] = (await r.tool("affine_create_pages", { parent: { workspace_id: workspaceId }, pages: [page("Notion Migration Root", "AEK-415 fixture root.\n")] }, SHAPES.create_pages)).pages;
  [f.sourceHost, f.scratchHost] = (await r.tool("affine_create_pages", {
    parent: { page_id: f.root.id },
    pages: [page("VibeGate features (migrated)", "Migrated from Notion through the MCP.\n"), page("Scratch databases", "Edge cases.\n")],
  }, SHAPES.create_pages)).pages;
});

// ---------- AC1-AC3: the Notion shape created through the MCP ----------

await run.check("S01-create-source", "create_database with the Notion schema, colors and view name, then the pilot row through create_pages", async r => {
  r.need(f.sourceHost, "source host page");
  const properties = Object.fromEntries(props.map(p => [p.name, { type: p.type, ...(p.options ? { options: p.options.map(({ name, color }) => ({ name, color })) } : {}) }]));
  r.input("properties", properties);
  f.source = await r.tool("affine_create_database", {
    parent: { page_id: f.sourceHost.id }, title: "VibeGate features", is_inline: true, properties, initial_view: { ...fixture.view },
  }, SHAPES.create_database);
  f.sourceWarnings = f.source.warnings ?? [];
  r.output("create_warnings", f.sourceWarnings);
  [f.sourceRow] = (await r.tool("affine_create_pages", { parent: { data_source_id: f.source.data_source_id }, pages: [{ properties: writeProperties(types, sourceRow) }] }, SHAPES.create_pages)).pages;
  r.output("row", f.sourceRow);
});

await run.check("N01-native-title", "AC1: one title property, Name, and AFFiNE's title column and every view header point at it", async r => {
  const db = r.need(f.source, "migrated database");
  const schema = await schemaOf(r, db.data_source_id);
  const titles = Object.entries(schema).filter(([, p]) => p.type === "title").map(([name]) => name);
  r.output("title_properties", titles);
  r.assert(same(titles, ["Name"]), `title properties are ${JSON.stringify(titles)}, expected ["Name"]`);
  const native = await nativeColumns(r, db.data_source_id);
  r.output("native", { titleColumnId: native.titleColumnId, headers: native.views.map(v => ({ view: v.name, header: v.header })) });
  r.assert(native.titleColumnId === schema.Name.id, `native titleColumnId is ${native.titleColumnId}, Name is ${schema.Name.id}`);
  for (const v of native.views) r.assert(v.header?.titleColumn === schema.Name.id, `view "${v.name}" header.titleColumn is ${v.header?.titleColumn}, expected ${schema.Name.id}`);
});

await run.check("N02-row-linked-page", "AC1: the row is a linked page whose title is the Name value", async r => {
  const db = r.need(f.source, "migrated database"), created = r.need(f.sourceRow, "migrated row");
  const rows = await rowsOf(r, db.data_source_id);
  r.output("row_ids", rows.map(x => x.id));
  r.assert(rows.length === 1 && rows[0].id === created.id, `query returned ${JSON.stringify(rows.map(x => x.id))}, expected [${created.id}]`);
  r.assert(!rows[0].id.includes(":"), `row ${rows[0].id} is a database-only row, not a page`);
  const fetched = await r.tool("affine_fetch", { id: rows[0].id }, SHAPES.fetch_page, "fetch row page");
  r.output("row_page_title", fetched.title);
  r.assert(fetched.title === sourceRow.Name, `row page title is ${JSON.stringify(fetched.title)}, expected ${JSON.stringify(sourceRow.Name)}`);
  const [native] = await nativeRows(r, db.data_source_id);
  r.output("native_row", { linkedDocId: native.linkedDocId, titleDeltas: native.titleDeltas });
  r.assert(native.linkedDocId === created.id, `row block links to ${native.linkedDocId}, expected ${created.id}`);
});

await run.check("N03-schema-order-types", "AC1/spec 2: all 16 properties keep the Notion type and order in the schema and in AFFiNE's columns", async r => {
  const db = r.need(f.source, "migrated database");
  const schema = await schemaOf(r, db.data_source_id);
  const got = Object.entries(schema).map(([name, p]) => `${name}:${p.type}`);
  r.output("schema", got);
  r.assert(same(got, props.map(p => `${p.name}:${p.type}`)), `schema is ${JSON.stringify(got)}`);
  const native = (await nativeColumns(r, db.data_source_id)).columns.map(c => c.name);
  r.output("native_columns", native);
  r.assert(same(native, names), `AFFiNE column order is ${JSON.stringify(native)}`);
});

await run.check("N04-default-view-order", "AC1/spec 2: the default view lists every property in schema order, all visible", async r => {
  const db = r.need(f.source, "migrated database");
  const schema = await schemaOf(r, db.data_source_id);
  const [view] = await viewsOf(r, db.database_id);
  r.need(view, "default view");
  const order = viewNames(view, schema);
  r.output("view", { name: view.name, order, hidden: view.properties.filter(p => !p.visible).map(p => p.property_id) });
  r.assert(same(order, names), `default view order is ${JSON.stringify(order)}`);
  r.assert(view.properties.every(p => p.visible), "the default view hides a property");
});

await run.check("N05-row-values", "AC1: every one of the row's 16 values reads back as the Notion source", async r => {
  const db = r.need(f.source, "migrated database");
  const [row] = await rowsOf(r, db.data_source_id);
  r.need(row, "migrated row");
  const wrong = names.filter(name => !same(readValue(types[name], row.properties[name]), sortedIfList(types[name], sourceRow[name])))
    .map(name => `${name}=${JSON.stringify(readValue(types[name], row.properties[name]))}`);
  r.output("wrong_values", wrong);
  r.assert(!wrong.length, `values differ from the source: ${wrong.join("; ")}`);
});

await run.check("N06-option-colors-read-back", "AC2: each option reads back with its Notion color, brown as gray, in schema and in row values", async r => {
  const db = r.need(f.source, "migrated database");
  const schema = await schemaOf(r, db.data_source_id);
  const wrong = [];
  for (const p of optionProps) {
    const got = (schema[p.name].options ?? []).map(o => `${o.name}:${o.color}`);
    const want = p.options.map(o => `${o.name}:${readBack(o.color)}`);
    if (!same(got, want)) wrong.push(`${p.name} ${JSON.stringify(got)}`);
  }
  const [row] = await rowsOf(r, db.data_source_id);
  for (const p of optionProps) {
    const value = row?.properties?.[p.name]?.[p.type];
    for (const o of [value].flat().filter(Boolean)) {
      const want = readBack(p.options.find(x => x.name === o.name)?.color);
      if (o.color !== want) wrong.push(`row ${p.name}.${o.name} color ${o.color}, expected ${want}`);
    }
  }
  r.output("wrong", wrong);
  r.assert(!wrong.length, `colors differ: ${wrong.join("; ")}`);
});

await run.check("N07-option-colors-native", "AC2: each option is stored as the matching AFFiNE tag color (default as white, brown as gray)", async r => {
  const db = r.need(f.source, "migrated database");
  const columns = (await nativeColumns(r, db.data_source_id)).columns;
  const wrong = [];
  for (const p of optionProps) {
    const column = columns.find(c => c.name === p.name);
    for (const o of p.options) {
      const stored = column?.options?.find(x => x.value === o.name)?.color;
      if (stored !== tagVar(o.color)) wrong.push(`${p.name}.${o.name}: ${o.color} stored ${stored}, expected ${tagVar(o.color)}`);
    }
  }
  r.output("wrong", wrong);
  r.assert(!wrong.length, `${wrong.length} options stored with the wrong color: ${wrong.slice(0, 6).join("; ")}`);
});

await run.check("N08-brown-warning", "AC2/spec 1: the brown option returns one color_fallback warning naming the property, option and both colors", async r => {
  r.need(f.source, "migrated database");
  const brown = optionProps.flatMap(p => p.options.filter(o => o.color === "brown").map(o => ({ property: p.name, option: o.name })));
  const warnings = f.sourceWarnings.filter(w => w.code === "color_fallback");
  r.output("color_fallback", warnings);
  r.assert(warnings.length === brown.length, `${warnings.length} color_fallback warnings for ${brown.length} brown options; all warnings ${JSON.stringify(f.sourceWarnings)}`);
  for (const b of brown) {
    const hit = warnings.find(w => [b.property, b.option, "brown", "gray"].every(part => w.message.includes(part)));
    r.assert(hit, `no color_fallback warning names ${b.property} / ${b.option} / brown / gray`);
  }
});

await run.check("N09-view-created-name", "AC3/spec 3: the initial view is named Default view after a reload", async r => {
  const db = r.need(f.source, "migrated database");
  const views = await afterReload(r, async call => (await call("affine_list_views", { database_id: db.database_id })).results);
  r.output("views", views.map(v => ({ name: v.name, type: v.type })));
  r.assert(same(views.map(v => v.name), [fixture.view.name]), `views are ${JSON.stringify(views.map(v => v.name))}, expected ["${fixture.view.name}"]`);
  r.assert(views[0].type === fixture.view.type, `view type is ${views[0].type}`);
});

await run.check("N10-view-rename-reorder-hide", "AC3/spec 2-3: renaming, reordering and hiding one property in the view shows after a reload", async r => {
  const db = r.need(f.source, "migrated database");
  const schema = await schemaOf(r, db.data_source_id);
  const [view] = await viewsOf(r, db.database_id);
  r.need(view, "migrated view");
  const properties = VIEW_EDIT.first.map(name => ({ property_id: schema[name].id, visible: !VIEW_EDIT.hidden.includes(name) }));
  r.input("update_view", { name: VIEW_EDIT.name, properties });
  await r.tool("affine_update_view", { view_id: view.view_id, name: VIEW_EDIT.name, properties }, SHAPES.update_view);
  f.viewEdited = true;
  const { fetched, native } = await afterReload(r, async (call, server) => ({
    fetched: await call("affine_fetch_view", { view_id: view.view_id }),
    native: await nativeColumns(r, db.data_source_id, server),
  }));
  const order = viewNames(fetched, schema);
  const hidden = fetched.properties.filter(p => !p.visible).map(p => viewNames({ properties: [p] }, schema)[0]);
  const nativeOrder = native.views[0].columns.map(c => c.name);
  r.output("after_reload", { name: fetched.name, order, hidden, native_order: nativeOrder, header: native.views[0].header });
  const problems = [
    fetched.name !== VIEW_EDIT.name && `name is ${JSON.stringify(fetched.name)}`,
    !same(order, editedOrder) && `order is ${JSON.stringify(order)}`,
    !same(nativeOrder, editedOrder) && "AFFiNE view column order differs",
    !same(hidden, VIEW_EDIT.hidden) && `hidden is ${JSON.stringify(hidden)}`,
    native.views[0].header?.titleColumn !== schema.Name.id && `header.titleColumn is ${native.views[0].header?.titleColumn}`,
  ].filter(Boolean);
  r.assert(!problems.length, `after reload: ${problems.join("; ")}; expected order ${JSON.stringify(editedOrder)}`);
});

// ---------- spec 1-3 edges on a scratch database ----------

await run.check("S02-create-scratch", "a scratch database: Title, Stage (one option without a color, one with an AFFiNE var), Notes, and one row", async r => {
  r.need(f.scratchHost, "scratch host page");
  f.scratch = await r.tool("affine_create_database", {
    parent: { page_id: f.scratchHost.id }, title: "Scratch", is_inline: true,
    properties: { Title: { type: "title" }, Stage: { type: "select", options: [{ name: "Idea" }, { name: "Live", color: "var(--affine-tag-teal)" }] }, Notes: { type: "rich_text" } },
  }, SHAPES.create_database);
  [f.scratchRow] = (await r.tool("affine_create_pages", { parent: { data_source_id: f.scratch.data_source_id }, pages: [{ properties: title("Scratch row") }] }, SHAPES.create_pages)).pages;
});

await run.check("N11-default-view-name", "spec 3: a database created without initial_view gets a view named Default view", async r => {
  const db = r.need(f.scratch, "scratch database");
  const views = await viewsOf(r, db.database_id);
  r.output("views", views.map(v => v.name));
  r.assert(same(views.map(v => v.name), ["Default view"]), `views are ${JSON.stringify(views.map(v => v.name))}`);
});

await run.check("N12-option-color-defaults", "spec 1: an option without a color is stored white and reads default; an AFFiNE var is stored as given", async r => {
  const db = r.need(f.scratch, "scratch database");
  const stage = (await nativeColumns(r, db.data_source_id)).columns.find(c => c.name === "Stage");
  const stored = Object.fromEntries((stage?.options ?? []).map(o => [o.value, o.color]));
  const read = Object.fromEntries(((await schemaOf(r, db.data_source_id)).Stage.options ?? []).map(o => [o.name, o.color]));
  r.output("stored", stored); r.output("read_back", read);
  const problems = [
    stored.Idea !== "var(--affine-tag-white)" && `Idea (no color) stored ${stored.Idea}, expected var(--affine-tag-white)`,
    read.Idea !== "default" && `Idea reads back ${read.Idea}, expected default`,
    stored.Live !== "var(--affine-tag-teal)" && `Live (AFFiNE var) stored ${stored.Live}`,
  ].filter(Boolean);
  r.assert(!problems.length, problems.join("; "));
});

await run.check("N13-unknown-color-rejected", "spec 1: an unknown color name is a validation_error, not a silent blue", async r => {
  r.need(f.scratchHost, "scratch host page");
  const res = await r.call("affine_create_database", {
    parent: { page_id: f.scratchHost.id }, title: "Bad color", is_inline: true,
    properties: { Title: { type: "title" }, Stage: { type: "select", options: [{ name: "Idea", color: "chartreuse" }] } },
  });
  r.output("result", res.payload);
  r.error(res, "validation_error", "create_database with color chartreuse");
});

await run.check("N14-color-update-keeps-id", "spec 1: changing an option color by id or by name keeps its option ID", async r => {
  const db = r.need(f.scratch, "scratch database");
  const before = (await schemaOf(r, db.data_source_id)).Stage.options;
  const idea = before.find(o => o.name === "Idea"), live = before.find(o => o.name === "Live");
  await r.tool("affine_update_data_source", { data_source_id: db.data_source_id, update_properties: { Stage: { options: [{ id: idea.id, name: "Idea", color: "green" }, { name: "Live", color: "red" }] } } }, SHAPES.update_data_source);
  const after = (await schemaOf(r, db.data_source_id)).Stage.options;
  const stored = (await nativeColumns(r, db.data_source_id)).columns.find(c => c.name === "Stage").options;
  r.output("before", before); r.output("after", after); r.output("stored", stored);
  const problems = [
    !same(after.map(o => o.id), [idea.id, live.id]) && `option ids changed: ${JSON.stringify(after.map(o => o.id))}`,
    !same(after.map(o => o.color), ["green", "red"]) && `colors read back ${JSON.stringify(after.map(o => o.color))}`,
    !same(stored.map(o => o.color), [tagVar("green"), tagVar("red")]) && `stored colors ${JSON.stringify(stored.map(o => o.color))}`,
  ].filter(Boolean);
  r.assert(!problems.length, problems.join("; "));
});

await run.check("N15-create-view-order", "spec 2-3: create_view's property order sets the view's column order and hides a column; its header names the title", async r => {
  const db = r.need(f.scratch, "scratch database");
  const schema = await schemaOf(r, db.data_source_id);
  const created = await r.tool("affine_create_view", {
    database_id: db.database_id, data_source_id: db.data_source_id, name: "Reordered", type: "table",
    properties: [{ property_id: schema.Title.id, visible: true }, { property_id: schema.Notes.id, visible: true }, { property_id: schema.Stage.id, visible: false }],
  }, SHAPES.create_view);
  f.scratchView = created.view_id;
  const view = await r.tool("affine_fetch_view", { view_id: created.view_id }, SHAPES.view);
  const native = (await nativeColumns(r, db.data_source_id)).views.find(v => v.name === "Reordered");
  r.output("view", { order: viewNames(view, schema), properties: view.properties, header: native?.header });
  r.assert(same(viewNames(view, schema), ["Title", "Notes", "Stage"]), `view order is ${JSON.stringify(viewNames(view, schema))}`);
  r.assert(view.properties.find(p => p.property_id === schema.Stage.id)?.visible === false, "Stage is not hidden");
  r.assert(native?.header?.titleColumn === schema.Title.id, `header.titleColumn is ${native?.header?.titleColumn}`);
});

await run.check("N16-title-not-hideable", "spec 2: hiding the title column is a validation_error and leaves the view unchanged", async r => {
  const db = r.need(f.scratch, "scratch database"), viewId = r.need(f.scratchView, "scratch view");
  const schema = await schemaOf(r, db.data_source_id);
  const before = await r.tool("affine_fetch_view", { view_id: viewId }, SHAPES.view);
  const res = await r.call("affine_update_view", { view_id: viewId, properties: [{ property_id: schema.Title.id, visible: false }] });
  const after = await r.tool("affine_fetch_view", { view_id: viewId }, SHAPES.view);
  r.output("after", after.properties);
  r.error(res, "validation_error", "hide the title column");
  r.assert(same(before.properties, after.properties), "the refused call changed the view");
});

await run.check("N17-unknown-reorder-rejected", "spec edge: reordering with an unknown property is a validation_error and leaves the view unchanged", async r => {
  const viewId = r.need(f.scratchView, "scratch view");
  const before = await r.tool("affine_fetch_view", { view_id: viewId }, SHAPES.view);
  const res = await r.call("affine_update_view", { view_id: viewId, properties: [{ property_id: "No such property", visible: true }] });
  const after = await r.tool("affine_fetch_view", { view_id: viewId }, SHAPES.view);
  r.error(res, "validation_error", "reorder with an unknown property");
  r.assert(same(before.properties, after.properties), "the refused call changed the view");
});

await run.check("N18-hide-all-but-title", "spec edge: hiding every column but the title is allowed", async r => {
  const db = r.need(f.scratch, "scratch database"), viewId = r.need(f.scratchView, "scratch view");
  const schema = await schemaOf(r, db.data_source_id);
  const properties = [{ property_id: schema.Title.id, visible: true }, { property_id: schema.Stage.id, visible: false }, { property_id: schema.Notes.id, visible: false }];
  await r.tool("affine_update_view", { view_id: viewId, properties }, SHAPES.update_view);
  const view = await r.tool("affine_fetch_view", { view_id: viewId }, SHAPES.view);
  const visible = view.properties.filter(p => p.visible).map(p => p.property_id);
  r.output("visible", visible);
  r.assert(same(visible, [schema.Title.id]), `visible properties are ${JSON.stringify(visible)}`);
});

// ---------- AC4: repair in place of a database built with the old tools ----------

await run.check("L00-legacy-pilot-shape", "AC4: the old tools plus the web app's first open build the live pilot's exact shape (Name rich-text, no title column, null database title and header, Table View with the 16 columns and the title stand-in, rotated colors, U+200B row text and doc title)", async r => {
  r.need(workspaceId, "workspace");
  const shape = fixture.pilot_legacy_shape;
  f.legacy = await legacyDatabase(r, "VibeGate features (legacy copy)", props);
  f.legacyRow = await legacyRow(r, f.legacy, sourceRow, ZERO_WIDTH);
  await asTheWebAppLeftIt(f.legacy);
  f.legacyBefore = await snapshot(r, f.legacy.id);
  const native = await nativeColumns(r, f.legacy.id);
  const row = f.legacyBefore.rows[0];
  const doc = await r.tool("affine_fetch", { id: f.legacyRow.docId }, SHAPES.fetch_page, "fetch legacy row doc");
  r.output("before", { title: native.title, titleColumnId: native.titleColumnId, views: native.views, row, doc_title: doc.title });
  r.assert(native.title === null, `legacy copy has a database title ${JSON.stringify(native.title)}`);
  r.assert(native.titleColumnId === null, `legacy copy has a title column ${native.titleColumnId}`);
  r.assert(native.columns.find(c => c.name === "Name")?.type === "rich-text", "legacy Name is not rich-text");
  r.assert(same(native.views.map(v => v.name), [shape.view_name]), `legacy views are ${JSON.stringify(native.views.map(v => v.name))}`);
  for (const v of native.views) {
    r.assert(same(v.header, { titleColumn: null, iconColumn: null }), `view "${v.name}" header is ${JSON.stringify(v.header)}`);
    r.assert(same(v.columns.slice(0, -1).map(x => x.id), native.columns.map(c => c.id)), `view "${v.name}" does not list the ${native.columns.length} columns in order first`);
    const last = v.columns.at(-1);
    r.assert(v.columns.length === props.length + 1 && last?.id === PILOT_STAND_IN.id && last?.width === PILOT_STAND_IN.width, `view "${v.name}" does not end with the title stand-in ${JSON.stringify(PILOT_STAND_IN)}: ${JSON.stringify(last)}`);
  }
  for (const c of native.columns.filter(c => c.options?.length))
    c.options.forEach((o, i) => r.assert(o.color === `var(--affine-tag-${shape.rotation[i % shape.rotation.length]})`, `${c.name}.${o.value} color ${o.color} does not follow the pilot rotation`));
  r.assert(row?.linkedDocId === f.legacyRow.docId, `legacy row links to ${row?.linkedDocId}`);
  r.assert(row?.titleDeltas?.length === 1 && row.titleDeltas[0].insert === ZERO_WIDTH && same(linkedPageIds(row.titleDeltas), [f.legacyRow.docId]), `legacy row text is not one U+200B LinkedPage: ${JSON.stringify(row?.titleDeltas)}`);
  r.assert(doc.title === ZERO_WIDTH, `legacy row doc title is ${JSON.stringify(doc.title)}, not U+200B`);
});

await run.check("N19-legacy-title-on-linked-row", "AC6/spec 5: update_database_row cells.title on a row linked to a doc succeeds and keeps the LinkedPage (pilot shape)", async r => {
  const db = await legacyDatabase(r, "Legacy title bug", [{ name: "Name", type: "title" }, { name: "Stage", type: "select", options: [{ name: "Idea" }] }]);
  const row = await legacyRow(r, db, { Name: "Sales analytics", Stage: "Idea" }, ZERO_WIDTH);
  const res = await r.call("update_database_row", { docId: db.docId, databaseBlockId: db.databaseBlockId, rowBlockId: row.rowBlockId, cells: { title: "Sales analytics" } });
  const [after] = await nativeRows(r, db.id);
  r.output("update_database_row", { isError: res.isError, payload: res.payload });
  r.output("row_after", { linkedDocId: after?.linkedDocId, titleDeltas: after?.titleDeltas });
  r.assert(!res.isError, `update_database_row failed: ${JSON.stringify(res.payload).slice(0, 300)}`);
  r.assert(same(linkedPageIds(after?.titleDeltas), [row.docId]), `row text lost its LinkedPage to ${row.docId}: ${JSON.stringify(after?.titleDeltas)}`);
});

await run.check("N20-legacy-title-on-native-row", "AC6/spec 5: update_database_row cells.title on a contract row (native title, linked page) keeps the LinkedPage", async r => {
  const db = r.need(f.scratch, "scratch database"), row = r.need(f.scratchRow, "scratch row");
  const [before] = (await nativeRows(r, db.data_source_id)).filter(x => x.linkedDocId === row.id);
  r.need(before, "scratch row block");
  const { docId, databaseBlockId } = legacyRef(db.data_source_id);
  const res = await r.call("update_database_row", { docId, databaseBlockId, rowBlockId: before.rowBlockId, cells: { title: "Sales analytics" } });
  const [after] = (await nativeRows(r, db.data_source_id)).filter(x => x.rowBlockId === before.rowBlockId);
  r.output("update_database_row", { isError: res.isError, payload: res.payload });
  r.output("row_after", { linkedDocId: after?.linkedDocId, titleDeltas: after?.titleDeltas });
  r.assert(!res.isError, `update_database_row failed: ${JSON.stringify(res.payload).slice(0, 300)}`);
  r.assert(same(linkedPageIds(after?.titleDeltas), [row.id]), `row text lost its LinkedPage to ${row.id}: ${JSON.stringify(after?.titleDeltas)}`);
});

await run.check("L10-repair-pilot-one-call", "AC4: one update_data_source call (title, Name as title, option colors by id) repairs the pilot shape: database title, the 16 real view entries unchanged, every header on Name, only color_fallback, row and doc IDs kept, doc titles from Name", async r => {
  const db = r.need(f.legacy, "legacy copy"), before = r.need(f.legacyBefore, "legacy snapshot");
  f.pilotRepair = pilotRepair(db.id, before.columns);
  r.input("repair", f.pilotRepair);
  const res = await r.call("affine_update_data_source", f.pilotRepair);
  r.output("result", res.payload);
  f.repair = r.ok(res, "one-call pilot repair");
  const after = await snapshot(r, db.id);
  const nameId = before.columns.find(c => c.name === "Name").id;
  const codes = (f.repair.warnings ?? []).map(w => w.code);
  const docTitles = [];
  for (const row of after.rows) docTitles.push((await r.tool("affine_fetch", { id: row.linkedDocId }, SHAPES.fetch_page, "fetch row doc")).title);
  r.output("after", { title: after.title, views: after.views, warning_codes: codes, doc_titles: docTitles });
  r.assert(after.title === PILOT_TITLE, `database title reads ${JSON.stringify(after.title)}, expected ${JSON.stringify(PILOT_TITLE)}`);
  for (const v of after.views) {
    const was = before.views.find(x => x.id === v.id);
    r.assert(same(v.columns, was?.columns.filter(x => x.id !== PILOT_STAND_IN.id)), `view "${v.name}" entries are not the ${props.length} real ones with unchanged order, width and visibility: ${JSON.stringify(v.columns).slice(0, 600)}`);
    r.assert(v.header?.titleColumn === nameId, `view "${v.name}" header.titleColumn is ${v.header?.titleColumn}, expected Name ${nameId}`);
  }
  r.assert(same(codes, ["color_fallback"]), `warnings are ${JSON.stringify(codes)}, expected only color_fallback`);
  r.assert(same(after.rows.map(x => x.rowBlockId), before.rows.map(x => x.rowBlockId)), "row block ids changed");
  r.assert(same(after.rows.map(x => x.linkedDocId), before.rows.map(x => x.linkedDocId)), `linked doc ids changed: ${JSON.stringify(after.rows.map(x => x.linkedDocId))}`);
  before.rows.forEach((was, i) => r.assert(docTitles[i] === was.cells?.Name?.value, `row ${was.rowBlockId} doc title is ${JSON.stringify(docTitles[i])}, expected its old Name ${JSON.stringify(was.cells?.Name?.value)}`));
});

await run.check("L01-repair-promotes-title", "AC4/spec 4: update_properties Name type title makes Name the native title column and every view header", async r => {
  const db = r.need(f.legacy, "legacy copy");
  r.need(f.repair, "repair result");
  const schema = await schemaOf(r, db.id);
  const native = await nativeColumns(r, db.id);
  const nameId = f.legacyBefore.columns.find(c => c.name === "Name").id;
  r.output("after", { titles: Object.keys(schema).filter(n => schema[n].type === "title"), titleColumnId: native.titleColumnId, headers: native.views.map(v => v.header) });
  r.assert(same(Object.keys(schema).filter(n => schema[n].type === "title"), ["Name"]), "Name is not the only title property");
  r.assert(schema.Name.id === nameId, `Name column id changed from ${nameId} to ${schema.Name.id}`);
  r.assert(native.titleColumnId === nameId, `native titleColumnId is ${native.titleColumnId}`);
  for (const v of native.views) r.assert(v.header?.titleColumn === nameId, `view "${v.name}" header.titleColumn is ${v.header?.titleColumn}`);
});

await run.check("L02-repair-keeps-ids", "AC4/spec 4: the repair keeps the database, column, option, row and linked doc IDs", async r => {
  const db = r.need(f.legacy, "legacy copy");
  r.need(f.repair, "repair result");
  const before = f.legacyBefore, after = await snapshot(r, db.id);
  r.output("after", after);
  r.assert(f.repair.data_source_id === db.id, `repair returned data_source_id ${f.repair.data_source_id}, expected ${db.id}`);
  r.assert(same(after.columns.map(c => `${c.name}:${c.id}`), before.columns.map(c => `${c.name}:${c.id}`)), "column ids or order changed");
  r.assert(same(optionIds(after.columns), optionIds(before.columns)), "option ids changed or an option was lost");
  r.assert(same(after.rows.map(x => x.rowBlockId), before.rows.map(x => x.rowBlockId)), "row block ids changed");
  r.assert(same(after.rows.map(x => x.linkedDocId), before.rows.map(x => x.linkedDocId)), `linked doc ids changed: ${JSON.stringify(after.rows.map(x => x.linkedDocId))}`);
});

await run.check("L03-repair-row-linked-page", "AC4/spec 4: the repaired row is a linked page titled with the old Name cell", async r => {
  const db = r.need(f.legacy, "legacy copy");
  r.need(f.repair, "repair result");
  const rows = await rowsOf(r, db.id);
  const doc = await r.tool("affine_fetch", { id: f.legacyRow.docId }, SHAPES.fetch_page, "fetch repaired row doc");
  const [native] = await nativeRows(r, db.id);
  r.output("after", { row_ids: rows.map(x => x.id), doc_title: doc.title, titleDeltas: native?.titleDeltas });
  r.assert(same(rows.map(x => x.id), [f.legacyRow.docId]), `query returned ${JSON.stringify(rows.map(x => x.id))}, expected the linked doc`);
  r.assert(doc.title === sourceRow.Name, `row doc title is ${JSON.stringify(doc.title)}, expected ${JSON.stringify(sourceRow.Name)}`);
  r.assert(same(linkedPageIds(native?.titleDeltas), [f.legacyRow.docId]), `row text is not the LinkedPage reference: ${JSON.stringify(native?.titleDeltas)}`);
});

await run.check("L04-repair-values-intact", "AC4: after the repair every one of the row's 16 values reads back as the source", async r => {
  const db = r.need(f.legacy, "legacy copy");
  r.need(f.repair, "repair result");
  const [row] = await rowsOf(r, db.id);
  r.need(row, "repaired row");
  const wrong = names.filter(name => !same(readValue(types[name], row.properties[name]), sortedIfList(types[name], sourceRow[name])))
    .map(name => `${name}=${JSON.stringify(row.properties[name])}`.slice(0, 200));
  r.output("wrong_values", wrong);
  r.assert(!wrong.length, `values differ from the source: ${wrong.join("; ")}`);
});

await run.check("L05-repair-colors", "AC2/AC4/spec 4: option colors repaired by id keep every option id and store the AFFiNE color", async r => {
  const db = r.need(f.legacy, "legacy copy");
  const schema = await schemaOf(r, db.id);
  const update_properties = Object.fromEntries(optionProps.map(p => [p.name, {
    options: p.options.map(o => ({ id: schema[p.name].options.find(x => x.name === o.name)?.id, name: o.name, color: o.color })),
  }]));
  r.input("update_properties", update_properties);
  const out = await r.tool("affine_update_data_source", { data_source_id: db.id, update_properties }, SHAPES.update_data_source);
  r.output("warnings", out.warnings);
  const columns = (await nativeColumns(r, db.id)).columns;
  const read = await schemaOf(r, db.id);
  const wrong = [];
  for (const p of optionProps)
    for (const o of p.options) {
      const stored = columns.find(c => c.name === p.name)?.options.find(x => x.value === o.name);
      const back = read[p.name].options.find(x => x.name === o.name);
      if (stored?.color !== tagVar(o.color)) wrong.push(`${p.name}.${o.name} stored ${stored?.color}`);
      if (back?.color !== readBack(o.color)) wrong.push(`${p.name}.${o.name} reads ${back?.color}`);
    }
  r.assert(same(optionIds(columns), optionIds(f.legacyBefore.columns)), "option ids changed or an option was lost");
  r.output("wrong", wrong);
  r.assert(!wrong.length, `${wrong.length} colors wrong: ${wrong.slice(0, 6).join("; ")}`);
  r.assert((out.warnings ?? []).some(w => w.code === "color_fallback" && w.message.includes("Door & offline")), "no color_fallback warning for the brown option");
});

await run.check("L06-repair-view-rename", "AC3/AC4: the legacy Table View renamed through update_view shows Default view after a reload", async r => {
  const db = r.need(f.legacy, "legacy copy");
  const [view] = await viewsOf(r, db.id);
  r.need(view, "legacy view");
  await r.tool("affine_update_view", { view_id: view.view_id, name: fixture.view.name }, SHAPES.update_view);
  const views = await afterReload(r, async call => (await call("affine_list_views", { database_id: db.id })).results);
  r.output("views", views.map(v => v.name));
  r.assert(same(views.map(v => v.name), [fixture.view.name]), `views are ${JSON.stringify(views.map(v => v.name))}`);
});

await run.check("L07-repair-idempotent", "spec 4: running the one-call repair again, title included, changes nothing in the full read-back, writes nothing to the stored doc and warns only color_fallback", async r => {
  const db = r.need(f.legacy, "legacy copy");
  const repair = r.need(f.pilotRepair, "one-call repair");
  const before = await fullRead(r, db.id), clockBefore = await storedClock(db.docId);
  const out = await r.tool("affine_update_data_source", repair, SHAPES.update_data_source, "repeat the repair");
  const after = await fullRead(r, db.id), clockAfter = await storedClock(db.docId);
  r.output("warnings", out.warnings);
  r.output("stored_clock", { before: clockBefore, after: clockAfter });
  r.assert(same((out.warnings ?? []).map(w => w.code), ["color_fallback"]), `second run warned: ${JSON.stringify(out.warnings)}`);
  r.assert(same(before, after), "second run changed the full read-back");
  r.assert(clockBefore === clockAfter, "second run wrote to the stored doc");
});

await run.check("L08-repair-edge-rows", "spec 4 edges: an unlinked row gets a new page, an empty Name becomes Untitled with a warning, a differing doc title is kept with a warning", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy edge rows", [{ name: "Name", type: "title" }, { name: "Stage", type: "select", options: [{ name: "Idea" }, { name: "Live" }] }]);
  const unlinked = await legacyRow(r, db, { Name: "Draft feature", Stage: "Idea" });
  const empty = await legacyRow(r, db, { Name: "", Stage: "Live" });
  const differs = await legacyRow(r, db, { Name: "Kept name", Stage: "Idea" }, "Doc title differs");
  const res = await r.call("affine_update_data_source", promoteName(db.id));
  r.output("result", res.payload);
  const out = r.ok(res, "promote Name on the edge database");
  const warnings = out.warnings ?? [];
  const rows = await nativeRows(r, db.id);
  const byBlock = Object.fromEntries(rows.map(x => [x.rowBlockId, x]));
  const titleOf = async id => (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, `fetch ${id}`)).title;
  r.assert(rows.length === 3 && [unlinked, empty, differs].every(x => byBlock[x.rowBlockId]), "a row block was lost or replaced");
  const newDoc = r.need(byBlock[unlinked.rowBlockId].linkedDocId, "unlinked row's new page");
  r.assert((await titleOf(newDoc)) === "Draft feature", "the unlinked row's new page is not titled Draft feature");
  const emptyDoc = r.need(byBlock[empty.rowBlockId].linkedDocId, "empty-name row's new page");
  r.assert((await titleOf(emptyDoc)) === "Untitled", "the empty-name row's page is not titled Untitled");
  r.assert(warnings.some(w => w.message.includes(empty.rowBlockId) || w.message.includes(emptyDoc)), `no warning names the empty-name row: ${JSON.stringify(warnings)}`);
  r.assert(byBlock[differs.rowBlockId].linkedDocId === differs.docId, "the linked row lost its doc");
  r.assert((await titleOf(differs.docId)) === "Doc title differs", "the existing doc title was overwritten");
  r.assert(warnings.some(w => w.message.includes(differs.rowBlockId) || w.message.includes(differs.docId)), `no warning names the row whose title differs: ${JSON.stringify(warnings)}`);
  const stages = (await rowsOf(r, db.id)).map(x => readValue("select", x.properties.Stage)).sort();
  r.assert(same(stages, ["Idea", "Idea", "Live"]), `Stage values changed: ${JSON.stringify(stages)}`);
  f.edge = db;
});

await run.check("L09-repair-guards", "spec 4 edges: promotion with a title already present, promotion of a select, and any other type change are validation_error", async r => {
  const scratch = r.need(f.scratch, "scratch database");
  const db = await legacyDatabase(r, "Legacy guards", [{ name: "Name", type: "title" }, { name: "Stage", type: "select", options: [{ name: "Idea" }] }]);
  r.error(await r.call("affine_update_data_source", { data_source_id: scratch.data_source_id, update_properties: { Notes: { type: "title" } } }), "validation_error", "promote with a title present");
  r.error(await r.call("affine_update_data_source", { data_source_id: db.id, update_properties: { Stage: { type: "title" } } }), "validation_error", "promote a select");
  r.error(await r.call("affine_update_data_source", { data_source_id: db.id, update_properties: { Name: { type: "number" } } }), "validation_error", "rich_text to number");
  const native = await nativeColumns(r, db.id);
  r.assert(native.titleColumnId === null && native.columns.find(c => c.name === "Stage").type === "select", "a refused promotion changed the database");
});

// ---------- AC5: pages ----------

const NESTED = "- Level one\n  - Level two\n    - Level three\n";
const HTML_LINE = '<div class="note">Hello <b>world</b></div>';
const PAGE_MD = `Intro paragraph.\n\n${NESTED}\n${HTML_LINE}\n\nTail paragraph.\n`;
const indentOf = (markdown, text) => markdown.split("\n").find(line => line.includes(text))?.match(/^\s*/)[0].length ?? null;
async function pageChecks(r, id, warnings) {
  const markdown = (await r.tool("affine_fetch", { id }, SHAPES.fetch_page)).markdown;
  r.output("markdown", markdown);
  r.output("warnings", warnings);
  const levels = ["Level one", "Level two", "Level three"].map(text => indentOf(markdown, text));
  return { markdown, levels };
}

await run.check("P01-nested-list-levels", "AC5/spec 6: create_pages keeps a three-level nested list as native nesting", async r => {
  r.need(f.root, "root page");
  const out = await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Nested and HTML", PAGE_MD)] }, SHAPES.create_pages);
  f.mixedPage = out.pages[0]; f.mixedWarnings = out.warnings;
  const { levels } = await pageChecks(r, f.mixedPage.id, out.warnings);
  r.assert(levels.every(n => n !== null) && levels[0] < levels[1] && levels[1] < levels[2], `list indents are ${JSON.stringify(levels)}, expected three increasing levels`);
  const kids = id => collectAll(r, "affine_get_block_children", { block_id: id });
  const find = (blocks, text) => blocks.find(b => JSON.stringify(b.content ?? b).includes(text));
  const one = find(await kids(f.mixedPage.id), "Level one");
  const two = one && find(await kids(one.id), "Level two");
  const three = two && find(await kids(two.id), "Level three");
  r.assert(three, `native nesting stops at ${three ? 3 : two ? 2 : one ? 1 : 0} levels`);
});

await run.check("P02-html-block-warning", "AC5/spec 6: an HTML block is kept as an html code block with one unsupported_markdown warning naming it", async r => {
  const pg = r.need(f.mixedPage, "nested and HTML page");
  const { markdown } = await pageChecks(r, pg.id, f.mixedWarnings);
  const hits = (f.mixedWarnings ?? []).filter(w => w.code === "unsupported_markdown");
  r.assert(hits.length === 1 && hits[0].message.includes("HTML block") && hits[0].message.includes(HTML_LINE), `unsupported_markdown warnings: ${JSON.stringify(f.mixedWarnings)}`);
  r.assert(markdown.includes(`\`\`\`html\n${HTML_LINE}\n\`\`\``), "the HTML block is not kept as an html code block");
  r.assert(markdown.includes("Tail paragraph."), "content after the HTML block was dropped");
});

await run.check("P03-update-page-same", "AC5/spec 6: update_page replace_content keeps the three levels and warns for the HTML block", async r => {
  r.need(f.root, "root page");
  const [pg] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Replaced page", "Placeholder.\n")] }, SHAPES.create_pages)).pages;
  const out = await r.tool("affine_update_page", { page_id: pg.id, command: "replace_content", new_str: PAGE_MD }, SHAPES.update_page);
  const { markdown, levels } = await pageChecks(r, pg.id, out.warnings);
  r.assert(levels.every(n => n !== null) && levels[0] < levels[1] && levels[1] < levels[2], `list indents are ${JSON.stringify(levels)}`);
  r.assert((out.warnings ?? []).filter(w => w.code === "unsupported_markdown" && w.message.includes("HTML block")).length === 1, `warnings: ${JSON.stringify(out.warnings)}`);
  r.assert(markdown.includes(`\`\`\`html\n${HTML_LINE}\n\`\`\``), "the HTML block is not kept as an html code block");
});

// ---------- round 3: edits keep native state the contract cannot express ----------

await run.check("W42-add-keeps-title-stand-in", "an additive update_data_source on the pilot shape keeps the web app's title stand-in view entry with its width and visibility", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy add property", [{ name: "Name", type: "title" }, { name: "Stage", type: "select", options: [{ name: "Idea" }] }]);
  await legacyRow(r, db, { Name: "Sales analytics", Stage: "Idea" }, ZERO_WIDTH);
  await asTheWebAppLeftIt(db);
  const standIn = view => view.columns.find(c => c.id === PILOT_STAND_IN.id);
  const before = await nativeColumns(r, db.id);
  r.assert(before.views.every(v => standIn(v)?.width === PILOT_STAND_IN.width), `the pilot shape has no title stand-in: ${JSON.stringify(before.views.map(v => v.columns))}`);
  await r.tool("affine_update_data_source", { data_source_id: db.id, add_properties: { Notes: { type: "rich_text" } } }, SHAPES.update_data_source, "add Notes");
  const after = await nativeColumns(r, db.id);
  const notesId = r.need(after.columns.find(c => c.name === "Notes")?.id, "new Notes column");
  r.output("views", { before: before.views.map(v => v.columns), after: after.views.map(v => v.columns) });
  r.assert(after.titleColumnId === null, `an additive call set the title column to ${after.titleColumnId}`);
  for (const v of after.views) {
    const was = before.views.find(x => x.id === v.id);
    r.assert(same(standIn(v), standIn(was)), `view "${v.name}" title stand-in is ${JSON.stringify(standIn(v))}, was ${JSON.stringify(standIn(was))}`);
    r.assert(same(v.columns.filter(c => c.id !== notesId), was.columns), `view "${v.name}" changed its existing entries: ${JSON.stringify(v.columns)}`);
    r.assert(v.columns.some(c => c.id === notesId), `view "${v.name}" has no entry for the new Notes column`);
  }
});

// The smallest MP4 a sniffer recognizes: one ftyp box (isom) and an empty mdat box.
const MP4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d70343100000008" + "6d646174", "hex");
const CAPTION = "Caption with a comment";

await run.check("W43-caption-keeps-native-paragraph", "repair_media move_captions keeps a next paragraph that has a comment and center alignment, and warns native_state_preserved", async r => {
  r.need(f.root, "root page");
  const upload = await r.tool("affine_create_file_upload", { filename: "clip.mp4", content_type: "video/mp4" }, SHAPES.create_file_upload);
  const posted = await postMultipart(upload, MP4, "clip.mp4", "video/mp4");
  r.assert(posted.status >= 200 && posted.status < 300, `multipart POST returned ${posted.status}`);
  const ref = r.need(upload.suggested_markdown.match(FILE_REF)?.[0], `file:// ref in ${upload.suggested_markdown}`);
  const [pg] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Video caption", `<file src="${ref}">clip.mp4</file>\n\n${CAPTION}\n`)] }, SHAPES.create_pages)).pages;
  // The web app stores a comment thread and an alignment on the block itself.
  const paragraphOf = blocks => [...blocks.values()].find(b => b.get("prop:text")?.toString?.() === CAPTION);
  const paragraphId = await withStoredDoc(pg.id, (doc, Y) => {
    const paragraph = paragraphOf(doc.getMap("blocks"));
    const comments = new Y.Map();
    paragraph.set("prop:comments", comments);
    comments.set("comment-w43", true);
    paragraph.set("prop:textAlign", "center");
    return paragraph.get("sys:id");
  });
  const res = await r.call("affine_update_page", { page_id: pg.id, command: "repair_media", move_captions: true });
  r.output("result", res.payload);
  const out = r.ok(res, "repair_media");
  const stored = await withStoredDoc(pg.id, doc => {
    const blocks = doc.getMap("blocks"), paragraph = blocks.get(paragraphId);
    const note = [...blocks.values()].find(b => b.get("sys:children")?.toArray().includes(paragraphId));
    const order = note?.get("sys:children").toArray().map(id => blocks.get(id)?.get("sys:flavour"));
    return { text: paragraph?.get("prop:text")?.toString(), comments: paragraph?.get("prop:comments")?.toJSON(), textAlign: paragraph?.get("prop:textAlign"), order };
  });
  const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page)).markdown;
  r.output("stored_paragraph", stored);
  r.output("markdown", markdown);
  const codes = (out.warnings ?? []).map(w => w.code);
  r.assert(out.repaired?.length === 1 && out.repaired[0].embed === true && out.repaired[0].caption === "", `repaired is ${JSON.stringify(out.repaired)}, expected one inline video with no caption`);
  r.assert(same(codes, ["native_state_preserved"]), `warnings are ${JSON.stringify(out.warnings)}, expected one native_state_preserved`);
  r.assert(out.warnings[0].message.includes(paragraphId), "the warning does not name the kept paragraph");
  r.assert(stored.text === CAPTION, `the paragraph after the video was ${stored.text === undefined ? "deleted" : `changed to ${JSON.stringify(stored.text)}`}`);
  r.assert(same(stored.comments, { "comment-w43": true }) && stored.textAlign === "center", `the paragraph lost its comment or alignment: ${JSON.stringify(stored)}`);
  r.assert(same(stored.order, ["affine:attachment", "affine:paragraph"]), `the note holds ${JSON.stringify(stored.order)}`);
  r.assert(!markdown.includes("caption=") && markdown.includes(CAPTION), `fetched Markdown moved the paragraph into the caption:\n${markdown}`);
});

await run.check("W44-board-keeps-hidden-groups", "update_view on a board keeps its stored hidden group when group_by names the same property, and resets it when grouping moves to another property", async r => {
  r.need(f.scratchHost, "scratch host page");
  const db = await r.tool("affine_create_database", {
    parent: { page_id: f.scratchHost.id }, title: "Board groups", is_inline: true,
    properties: { Name: { type: "title" }, Stage: { type: "select", options: [{ name: "Open" }, { name: "Done" }] }, Area: { type: "select", options: [{ name: "Door" }] } },
  }, SHAPES.create_database);
  const board = await r.tool("affine_create_view", { database_id: db.database_id, data_source_id: db.data_source_id, name: "Board", type: "board", group_by: "Stage" }, SHAPES.create_view);
  const schema = await schemaOf(r, db.data_source_id);
  const open = r.need(schema.Stage.options.find(o => o.name === "Open")?.id, "Open option id");
  const viewId = r.need((await nativeColumns(r, db.data_source_id)).views.find(v => v.name === "Board")?.id, "native board view id");
  const { docId, databaseBlockId } = legacyRef(db.data_source_id);
  // Reads the board's stored groupProperties; `edit` first changes the view as the web app does.
  const groups = edit => withStoredDoc(docId, (doc, Y) => {
    const view = doc.getMap("blocks").get(databaseBlockId).get("prop:views").toArray().find(v => v.get("id") === viewId);
    edit?.(view, Y);
    return view.get("groupProperties")?.toJSON() ?? null;
  });
  const hidden = await groups((view, Y) => {
    const entry = new Y.Map();
    entry.set("key", open);
    entry.set("hide", true);
    entry.set("manuallyCardSort", new Y.Array());
    view.set("groupProperties", Y.Array.from([entry]));
  });
  r.output("hidden_group", hidden);
  r.assert(same(hidden, [{ key: open, hide: true, manuallyCardSort: [] }]), `the hidden group was not stored: ${JSON.stringify(hidden)}`);
  await r.tool("affine_update_view", { view_id: board.view_id, group_by: { property: "Stage", sort: "descending" } }, SHAPES.update_view, "regroup on Stage");
  const same_property = await groups();
  await r.tool("affine_update_view", { view_id: board.view_id, group_by: "Area" }, SHAPES.update_view, "regroup on Area");
  const other_property = await groups();
  const fetched = await r.tool("affine_fetch_view", { view_id: board.view_id }, SHAPES.view);
  r.output("group_properties", { same_property, other_property, group_by: fetched.group_by });
  r.assert(same(same_property, hidden), `group_by on the same property dropped the hidden group: ${JSON.stringify(same_property)}`);
  r.assert(same(other_property, []), `group_by on another property kept Stage's groups: ${JSON.stringify(other_property)}`);
  r.assert(fetched.group_by?.property === schema.Area.id, `the board groups by ${JSON.stringify(fetched.group_by)}, expected Area ${schema.Area.id}`);
});

await run.check("W45-legacy-empty-title-refused", "legacy update_database_row with cells.title \"\" on a linked row is an error and writes nothing: row text and doc title read back unchanged", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy empty title", [{ name: "Name", type: "title" }]);
  const row = await legacyRow(r, db, { Name: "Sales analytics" }, "Sales analytics");
  const read = async () => ({
    row: (await nativeRows(r, db.id)).find(x => x.rowBlockId === row.rowBlockId),
    doc_title: (await r.tool("affine_fetch", { id: row.docId }, SHAPES.fetch_page, "fetch row doc")).title,
    clocks: [await storedClock(db.docId), await storedClock(row.docId)],
  });
  const before = await read();
  const res = await r.call("update_database_row", { docId: db.docId, databaseBlockId: db.databaseBlockId, rowBlockId: row.rowBlockId, cells: { title: "" } });
  const after = await read();
  r.output("update_database_row", { isError: res.isError, payload: res.payload });
  r.output("read_back", { before: { ...before, clocks: undefined }, after: { ...after, clocks: undefined } });
  r.assert(res.isError, `an empty title on a linked row succeeded: ${JSON.stringify(res.payload).slice(0, 300)}`);
  r.assert(same(after.row?.titleDeltas, before.row?.titleDeltas), `row text changed from ${JSON.stringify(before.row?.titleDeltas)} to ${JSON.stringify(after.row?.titleDeltas)}`);
  r.assert(after.doc_title === before.doc_title, `doc title changed from ${JSON.stringify(before.doc_title)} to ${JSON.stringify(after.doc_title)}`);
  r.assert(same(after.clocks, before.clocks), "the refused call wrote to the database doc or the row doc");
});

// ---------- round 4: promotion, column cleanup and view edits keep native state ----------

// The web app stores underline, highlight and comment marks as attributes on the text they cover.
const UNIFORM = { underline: true, background: "var(--affine-text-highlight-yellow)", "comment-w51": true };

await run.check("W51-promotion-keeps-row-formatting", "title promotion moves underline, background and a comment covering a row's whole text onto its linked-page reference with no warning; mixed formatting warns native_state_dropped naming the row and attribute", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy formatted rows", [{ name: "Name", type: "title" }]);
  const uniform = await legacyRow(r, db, { Name: "Sales analytics" });
  const mixed = await legacyRow(r, db, { Name: "Mixed row" });
  await withStoredDoc(db.docId, (doc, Y) => {
    const blocks = doc.getMap("blocks");
    for (const [rowId, text, length, attributes] of [[uniform.rowBlockId, "Sales analytics", 15, UNIFORM], [mixed.rowBlockId, "Mixed row", 5, { underline: true }]]) {
      const value = new Y.Text();
      blocks.get(rowId).set("prop:text", value);
      value.insert(0, text);
      value.format(0, length, attributes);
    }
  });
  const res = await r.call("affine_update_data_source", promoteName(db.id));
  r.output("result", res.payload);
  const out = r.ok(res, "promote Name");
  const rows = Object.fromEntries((await nativeRows(r, db.id)).map(x => [x.rowBlockId, x]));
  const kept = rows[uniform.rowBlockId]?.titleDeltas, lost = rows[mixed.rowBlockId]?.titleDeltas;
  r.output("row_text", { uniform: kept, mixed: lost });
  const warnings = out.warnings ?? [];
  r.assert(kept?.length === 1 && linkedPageIds(kept).length === 1, `the uniform row text is not one LinkedPage reference: ${JSON.stringify(kept)}`);
  const carried = Object.fromEntries(Object.keys(UNIFORM).map(key => [key, kept[0].attributes?.[key]]));
  r.assert(same(carried, UNIFORM), `the reference carries ${JSON.stringify(carried)}, expected ${JSON.stringify(UNIFORM)}`);
  r.assert(linkedPageIds(lost).length === 1, `the mixed row text is not its LinkedPage reference: ${JSON.stringify(lost)}`);
  r.assert(same(warnings.map(w => w.code), ["native_state_dropped"]), `warnings are ${JSON.stringify(warnings)}, expected one native_state_dropped for the mixed row`);
  r.assert(warnings[0].message.includes(mixed.rowBlockId) && warnings[0].message.includes("underline"), `the warning does not name row ${mixed.rowBlockId} and underline: ${warnings[0].message}`);
});

const CONTINUATION = "prop:contractColumnContinuation";

await run.check("W52-column-removal-keeps-commented-note", "removing a column group whose continuation note has comments keeps the note and its comments, warns native_state_preserved naming it, and fetch returns the text before and after", async r => {
  r.need(f.root, "root page");
  const [pg] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Commented continuation", "Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter\n")] }, SHAPES.create_pages)).pages;
  // The web app stores a note's comment threads on the note block.
  const noteId = await withStoredDoc(pg.id, (doc, Y) => {
    const note = [...doc.getMap("blocks").values()].find(b => b.get(CONTINUATION));
    if (!note) return null;
    const comments = new Y.Map();
    note.set("prop:comments", comments);
    comments.set("comment-w52", true);
    return note.get("sys:id");
  });
  r.need(noteId, "continuation note after the column group");
  const fetched = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch before removal")).markdown;
  const group = r.need(fetched.match(/<columns>[\s\S]*<\/columns>/)?.[0], `column group in:\n${fetched}`);
  const res = await r.call("affine_update_page", { page_id: pg.id, command: "update_content", content_updates: [{ old_str: `${group}\n\n`, new_str: "" }] });
  r.output("result", res.payload);
  const out = r.ok(res, "remove the column group");
  const stored = await withStoredDoc(pg.id, doc => {
    const blocks = doc.getMap("blocks"), note = blocks.get(noteId);
    return note && { comments: note.get("prop:comments")?.toJSON(), continuation: note.get(CONTINUATION) ?? null, text: note.get("sys:children").toArray().map(id => blocks.get(id)?.get("prop:text")?.toString()) };
  });
  const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch after removal")).markdown;
  r.output("stored_note", stored ?? null);
  r.output("markdown", markdown);
  r.assert(stored, `note ${noteId} was deleted`);
  r.assert(same(stored.comments, { "comment-w52": true }), `note ${noteId} lost its comments: ${JSON.stringify(stored.comments)}`);
  r.assert(same(stored.text, ["After"]), `note ${noteId} holds ${JSON.stringify(stored.text)}, expected After`);
  r.assert((out.warnings ?? []).some(w => w.code === "native_state_preserved" && w.message.includes(noteId)), `no native_state_preserved warning names note ${noteId}: ${JSON.stringify(out.warnings)}`);
  r.assert(!markdown.includes("<columns>") && /Before[\s\S]*After/.test(markdown), `fetch after removal is not Before then After:\n${markdown}`);
});

await run.check("W53-update-view-keeps-title-stand-in", "affine_update_view with properties on the unpromoted pilot shape keeps the title stand-in's position, width and visibility", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy view edit", [{ name: "Name", type: "title" }, { name: "Stage", type: "select", options: [{ name: "Idea" }] }, { name: "Notes", type: "rich_text" }]);
  await legacyRow(r, db, { Name: "Sales analytics", Stage: "Idea" }, ZERO_WIDTH);
  await asTheWebAppLeftIt(db);
  const schema = await schemaOf(r, db.id);
  const [view] = await viewsOf(r, db.id);
  r.need(view, "legacy view");
  const before = await nativeColumns(r, db.id);
  const at = v => v.columns.findIndex(c => c.id === PILOT_STAND_IN.id);
  r.assert(before.views.every(v => at(v) >= 0 && v.columns[at(v)].width === PILOT_STAND_IN.width), `the pilot shape has no title stand-in: ${JSON.stringify(before.views.map(v => v.columns))}`);
  await r.tool("affine_update_view", { view_id: view.view_id, properties: [{ property_id: schema.Notes.id, visible: true }, { property_id: schema.Stage.id, visible: false }] }, SHAPES.update_view);
  const after = await nativeColumns(r, db.id);
  const fetched = await r.tool("affine_fetch_view", { view_id: view.view_id }, SHAPES.view);
  r.output("views", { before: before.views.map(v => v.columns), after: after.views.map(v => v.columns) });
  r.assert(after.titleColumnId === null, `a view edit set the title column to ${after.titleColumnId}`);
  for (const v of after.views) {
    const was = before.views.find(x => x.id === v.id);
    r.assert(at(v) === at(was) && same(v.columns[at(v)], was.columns[at(was)]), `view "${v.name}" title stand-in is ${JSON.stringify(v.columns[at(v)])} at ${at(v)}, was ${JSON.stringify(was.columns[at(was)])} at ${at(was)}`);
  }
  const order = after.views.find(v => v.id === before.views[0].id).columns.filter(c => c.id !== PILOT_STAND_IN.id).map(c => c.name);
  r.assert(same(order, ["Notes", "Stage", "Name"]), `view order is ${JSON.stringify(order)}`);
  r.assert(fetched.properties.find(p => p.property_id === schema.Stage.id)?.visible === false, "Stage is not hidden");
});

// ---------- round 5: the native-state guard reports whatever a rewrite drops ----------

await run.check("W55-promotion-keeps-own-reference", "title promotion keeps an existing reference's alias, params, underline, background and comment beside plain text equal to the title, with no warning; a reference to another page warns native_state_dropped naming the reference attribute", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy referenced rows", [{ name: "Name", type: "title" }]);
  const own = await legacyRow(r, db, { Name: "Sales analytics" }, "Sales analytics");
  const other = await legacyRow(r, db, { Name: "Other row" }, "Other row");
  // The web app stores an alias as the reference's title and the link mode in its params.
  const OWN = { underline: true, background: "var(--affine-text-highlight-yellow)", "comment-w55": true, reference: { type: "LinkedPage", pageId: own.docId, title: "Alias", params: { mode: "edgeless" } } };
  await withStoredDoc(db.docId, (doc, Y) => {
    const blocks = doc.getMap("blocks");
    const write = (rowId, deltas) => {
      const value = new Y.Text();
      blocks.get(rowId).set("prop:text", value);
      value.applyDelta(deltas);
    };
    write(own.rowBlockId, [{ insert: "Sales analytics" }, { insert: " ", attributes: OWN }]);
    // The row keeps its own page, recorded as the contract records it, while its text links another page.
    blocks.get(other.rowBlockId).set("prop:contractDocId", other.docId);
    write(other.rowBlockId, [{ insert: " ", attributes: { reference: { type: "LinkedPage", pageId: own.docId } } }]);
  });
  const res = await r.call("affine_update_data_source", promoteName(db.id));
  r.output("result", res.payload);
  const out = r.ok(res, "promote Name");
  const rows = Object.fromEntries((await nativeRows(r, db.id)).map(x => [x.rowBlockId, x]));
  const kept = rows[own.rowBlockId]?.titleDeltas, moved = rows[other.rowBlockId]?.titleDeltas;
  r.output("row_text", { own: kept, other: moved });
  const warnings = out.warnings ?? [];
  r.assert(kept?.length === 1 && same(linkedPageIds(kept), [own.docId]), `the own row text is not one reference to ${own.docId}: ${JSON.stringify(kept)}`);
  const carried = Object.fromEntries(Object.keys(OWN).map(key => [key, kept[0].attributes?.[key]]));
  r.assert(same(carried, OWN) && Object.keys(kept[0].attributes).length === Object.keys(OWN).length, `the reference carries ${JSON.stringify(kept[0].attributes)}, expected ${JSON.stringify(OWN)}`);
  r.assert(same(linkedPageIds(moved), [other.docId]), `the other row text is not its reference to ${other.docId}: ${JSON.stringify(moved)}`);
  r.assert(same(warnings.map(w => w.code), ["native_state_dropped"]), `warnings are ${JSON.stringify(warnings)}, expected one native_state_dropped for row ${other.rowBlockId}`);
  r.assert(warnings[0].message.includes(other.rowBlockId) && warnings[0].message.includes("text attribute reference"), `the warning does not name row ${other.rowBlockId} and its reference attribute: ${warnings[0].message}`);
});

await run.check("W56-column-removal-keeps-note-background", "removing a column group keeps a continuation note with a red or light and dark background and warns native_state_preserved naming prop:background; a background equal to the previous note's merges with no warning", async r => {
  r.need(f.root, "root page");
  for (const [name, background] of [["red", "var(--affine-note-background-red)"], ["light and dark", { light: "#ffe5e5", dark: "#4d1f1f" }], ["previous", undefined]]) {
    const [pg] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page(`Note background ${name}`, "Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter\n")] }, SHAPES.create_pages)).pages;
    // The web app stores a note's background on the note block; "previous" copies the note before it.
    const noteId = await withStoredDoc(pg.id, doc => {
      const blocks = doc.getMap("blocks"),
        values = [...blocks.values()],
        note = values.find(b => b.get(CONTINUATION));
      if (!note) return null;
      const previous = values.find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().some(id => blocks.get(id)?.get("prop:text")?.toString() === "Before"));
      if (!previous) return null;
      const value = background ?? previous.get("prop:background");
      if (value === undefined) note.delete("prop:background");
      else note.set("prop:background", value?.toJSON?.() ?? value);
      return note.get("sys:id");
    });
    r.need(noteId, `continuation note after the column group (${name})`);
    const fetched = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch before removal")).markdown;
    const group = r.need(fetched.match(/<columns>[\s\S]*<\/columns>/)?.[0], `column group in:\n${fetched}`);
    const res = await r.call("affine_update_page", { page_id: pg.id, command: "update_content", content_updates: [{ old_str: `${group}\n\n`, new_str: "" }] });
    r.output(`${name}_result`, res.payload);
    const out = r.ok(res, `remove the column group (${name})`);
    const stored = await withStoredDoc(pg.id, doc => {
      const blocks = doc.getMap("blocks"), note = blocks.get(noteId), value = note?.get("prop:background");
      return note ? { background: value?.toJSON?.() ?? value ?? null, text: note.get("sys:children").toArray().map(id => blocks.get(id)?.get("prop:text")?.toString()) } : null;
    });
    const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch after removal")).markdown;
    const nativeWarnings = (out.warnings ?? []).filter(w => /^native_state/.test(w.code));
    r.output(`${name}_stored_note`, stored);
    r.output(`${name}_markdown`, markdown);
    r.assert(!markdown.includes("<columns>") && /Before[\s\S]*After/.test(markdown), `fetch after removal is not Before then After (${name}):\n${markdown}`);
    if (background === undefined) {
      r.assert(stored === null, `note ${noteId} with the previous note's background was kept: ${JSON.stringify(stored)}`);
      r.assert(!nativeWarnings.length, `merging an equal background warned: ${JSON.stringify(nativeWarnings)}`);
      continue;
    }
    r.assert(stored, `note ${noteId} with a ${name} background was merged and its background dropped`);
    r.assert(same(stored.background, background) && same(stored.text, ["After"]), `note ${noteId} holds ${JSON.stringify(stored)}, expected the ${name} background and After`);
    r.assert(nativeWarnings.some(w => w.code === "native_state_preserved" && w.message.includes(noteId) && w.message.includes("prop:background")), `no native_state_preserved warning names note ${noteId} and prop:background: ${JSON.stringify(out.warnings)}`);
  }
});

// ---------- round 6: legacy replace, note backgrounds, repeated references and edgeless notes ----------

const exported = async (r, docId) => (await r.tool("export_doc_markdown", { docId }, undefined, "legacy export")).markdown;
const NOTE_DEFAULT = "var(--affine-background-primary-color)";
// The web app stores a comment as a mark on the text it covers, and alignment and a background on the block.
const PARAGRAPH_STATE = { textAlign: "center", background: "red", text: [{ insert: "Retained", attributes: { "comment-w62": true } }, { insert: " text" }] };
const paragraphState = docId => withStoredDoc(docId, doc => {
  const p = [...doc.getMap("blocks").values()].find(b => b.get("sys:flavour") === "affine:paragraph" && /^\w+ text$/.test(b.get("prop:text")?.toString?.() ?? ""));
  return p ? { textAlign: p.get("prop:textAlign") ?? null, background: p.get("prop:background") ?? null, text: p.get("prop:text").toDelta() } : null;
});
// A legacy page holding one paragraph "Retained text" with PARAGRAPH_STATE.
async function statePage(r, docTitle) {
  r.need(workspaceId, "workspace");
  const docId = r.need(r.ok(await r.call("create_doc", { title: docTitle, content: "Retained text" }), "create_doc").docId, "create_doc docId");
  await withStoredDoc(docId, doc => {
    const p = [...doc.getMap("blocks").values()].find(b => b.get("prop:text")?.toString?.() === "Retained text");
    p?.get("prop:text").format(0, 8, { "comment-w62": true });
    p?.set("prop:textAlign", "center");
    p?.set("prop:background", "red");
  });
  const state = await paragraphState(docId);
  r.assert(same(state, PARAGRAPH_STATE), `the paragraph state was not stored: ${JSON.stringify(state)}`);
  return docId;
}

await run.check("W62-legacy-identical-replace-keeps-state", "legacy replace_doc_with_markdown strict with identical Markdown on a paragraph with a comment range, a background and center alignment returns lossy false and no warnings, and the stored paragraph keeps all three", async r => {
  const docId = await statePage(r, "Legacy identical replace");
  const out = await r.tool("replace_doc_with_markdown", { docId, markdown: "Retained text", strict: true }, undefined, "identical strict replace");
  const state = await paragraphState(docId);
  r.output("result", { lossy: out.lossy, warnings: out.warnings, stored_paragraph: state });
  r.assert(out.lossy === false && same(out.warnings, []), `lossy ${out.lossy}, warnings ${JSON.stringify(out.warnings)}, expected false and []`);
  r.assert(same(state, PARAGRAPH_STATE), `the stored paragraph is ${JSON.stringify(state)}, expected ${JSON.stringify(PARAGRAPH_STATE)}`);
});

await run.check("W63-legacy-changed-replace-reports-state", "legacy replace_doc_with_markdown with changed text: strict is refused with the export and paragraph unchanged; without strict it is lossy, warns native_state_dropped naming the comment on the deleted characters, and the stored paragraph keeps center alignment and the red background", async r => {
  const docId = await statePage(r, "Legacy changed replace");
  const read = async () => ({ markdown: await exported(r, docId), paragraph: await paragraphState(docId) });
  const before = await read();
  const refused = await r.call("replace_doc_with_markdown", { docId, markdown: "Changed text", strict: true });
  const after = await read();
  r.output("strict", { isError: refused.isError, payload: refused.payload, after });
  r.assert(refused.isError, `strict replace succeeded: ${JSON.stringify(refused.payload).slice(0, 300)}`);
  r.assert(same(after, before), `the refused replace changed the page: ${JSON.stringify(after)}`);
  const out = await r.tool("replace_doc_with_markdown", { docId, markdown: "Changed text" }, undefined, "changed replace");
  const stored = await paragraphState(docId);
  r.output("not_strict", { lossy: out.lossy, warnings: out.warnings, stored_paragraph: stored });
  r.assert(out.lossy === true, `lossy is ${out.lossy}, expected true`);
  r.assert((out.warnings ?? []).some(w => /^native_state_dropped: .*comment-w62/.test(w)), `no native_state_dropped warning names the comment comment-w62: ${JSON.stringify(out.warnings)}`);
  r.assert(stored?.textAlign === "center" && stored?.background === "red", `the edited paragraph is ${JSON.stringify(stored)}, expected center alignment and a red background`);
});

await run.check("W64-column-removal-default-after-red", "removing a column group after a red first note keeps After in its own default-background continuation note and warns native_state_preserved naming prop:background; equal default backgrounds merge with no warning", async r => {
  r.need(f.root, "root page");
  for (const [name, first] of [["red", "var(--affine-note-background-red)"], ["default", NOTE_DEFAULT]]) {
    const [pg] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page(`Default note after ${name}`, "Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter\n")] }, SHAPES.create_pages)).pages;
    // The web app leaves a default note's background unset.
    const noteId = await withStoredDoc(pg.id, doc => {
      const blocks = doc.getMap("blocks"),
        values = [...blocks.values()],
        note = values.find(b => b.get(CONTINUATION)),
        previous = values.find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().some(id => blocks.get(id)?.get("prop:text")?.toString() === "Before"));
      if (!note || !previous) return null;
      previous.set("prop:background", first);
      note.delete("prop:background");
      return note.get("sys:id");
    });
    r.need(noteId, `continuation note after the column group (${name})`);
    const fetched = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch before removal")).markdown;
    const group = r.need(fetched.match(/<columns>[\s\S]*<\/columns>/)?.[0], `column group in:\n${fetched}`);
    const res = await r.call("affine_update_page", { page_id: pg.id, command: "update_content", content_updates: [{ old_str: `${group}\n\n`, new_str: "" }] });
    r.output(`${name}_result`, res.payload);
    const out = r.ok(res, `remove the column group (${name})`);
    const stored = await withStoredDoc(pg.id, doc => {
      const blocks = doc.getMap("blocks"), note = blocks.get(noteId), value = note?.get("prop:background");
      return note ? { background: value?.toJSON?.() ?? value ?? null, text: note.get("sys:children").toArray().map(id => blocks.get(id)?.get("prop:text")?.toString()) } : null;
    });
    const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch after removal")).markdown;
    const nativeWarnings = (out.warnings ?? []).filter(w => /^native_state/.test(w.code));
    r.output(`${name}_stored_note`, stored);
    r.output(`${name}_markdown`, markdown);
    r.assert(!markdown.includes("<columns>") && /Before[\s\S]*After/.test(markdown), `fetch after removal is not Before then After (${name}):\n${markdown}`);
    if (first === NOTE_DEFAULT) {
      r.assert(stored === null, `note ${noteId} with the same default background was kept: ${JSON.stringify(stored)}`);
      r.assert(!nativeWarnings.length, `merging equal default backgrounds warned: ${JSON.stringify(nativeWarnings)}`);
      continue;
    }
    r.assert(stored, `note ${noteId} was merged into the red note`);
    r.assert([null, NOTE_DEFAULT].includes(stored.background) && same(stored.text, ["After"]), `note ${noteId} holds ${JSON.stringify(stored)}, expected a default background and After`);
    r.assert(nativeWarnings.some(w => w.code === "native_state_preserved" && w.message.includes(noteId) && w.message.includes("prop:background")), `no native_state_preserved warning names note ${noteId} and prop:background: ${JSON.stringify(out.warnings)}`);
  }
});

await run.check("W67-promotion-reports-repeated-reference", "title promotion of a row whose text holds two identical aliased references to its page warns native_state_dropped naming the row", async r => {
  r.need(workspaceId, "workspace");
  const db = await legacyDatabase(r, "Legacy repeated references", [{ name: "Name", type: "title" }]);
  const row = await legacyRow(r, db, { Name: "Sales analytics" }, "Sales analytics");
  const REF = { reference: { type: "LinkedPage", pageId: row.docId, title: "Alias" } };
  await withStoredDoc(db.docId, (doc, Y) => {
    const value = new Y.Text();
    doc.getMap("blocks").get(row.rowBlockId).set("prop:text", value);
    // A space keeps the two references separate runs, as two mentions typed in the web app are.
    value.applyDelta([{ insert: " ", attributes: REF }, { insert: " " }, { insert: " ", attributes: REF }]);
  });
  const res = await r.call("affine_update_data_source", promoteName(db.id));
  r.output("result", res.payload);
  const out = r.ok(res, "promote Name");
  const text = (await nativeRows(r, db.id)).find(x => x.rowBlockId === row.rowBlockId)?.titleDeltas;
  r.output("row_text", text);
  r.assert(linkedPageIds(text).includes(row.docId), `the row text no longer links its page ${row.docId}: ${JSON.stringify(text)}`);
  r.assert((out.warnings ?? []).some(w => w.code === "native_state_dropped" && w.message.includes(row.rowBlockId)), `no native_state_dropped warning names row ${row.rowBlockId}: ${JSON.stringify(out.warnings)}`);
});

await run.check("W68-edgeless-note-keeps-index", "an edgeless-only note with index z9 on a column page keeps z9 after legacy append_markdown and append_block", async r => {
  r.need(f.root, "root page");
  const [pg] = (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page("Edgeless note index", "Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n")] }, SHAPES.create_pages)).pages;
  // The web app adds an edgeless-only note as a page child with displayMode edgeless and its own z-order index.
  const noteId = await withStoredDoc(pg.id, (doc, Y) => {
    const blocks = doc.getMap("blocks"),
      pageBlock = [...blocks.values()].find(b => b.get("sys:flavour") === "affine:page"),
      paragraph = new Y.Map(),
      note = new Y.Map(),
      [paragraphId, id] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [key, value] of Object.entries({ "sys:id": paragraphId, "sys:flavour": "affine:paragraph", "sys:version": 1, "sys:children": new Y.Array(), "prop:type": "text", "prop:text": new Y.Text("Edgeless only") }))
      paragraph.set(key, value);
    for (const [key, value] of Object.entries({ "sys:id": id, "sys:flavour": "affine:note", "sys:version": 1, "sys:children": Y.Array.from([paragraphId]), "prop:xywh": "[900,0,400,100]", "prop:index": "z9", "prop:displayMode": "edgeless", "prop:background": NOTE_DEFAULT, "prop:hidden": false }))
      note.set(key, value);
    blocks.set(paragraphId, paragraph);
    blocks.set(id, note);
    pageBlock.get("sys:children").push([id]);
    return id;
  });
  const indexOf = () => withStoredDoc(pg.id, doc => doc.getMap("blocks").get(noteId)?.get("prop:index") ?? null);
  r.assert((await indexOf()) === "z9", "the edgeless note was not stored with index z9");
  await r.tool("append_markdown", { docId: pg.id, markdown: "Tail" }, undefined, "legacy append_markdown");
  const afterMarkdown = await indexOf();
  await r.tool("append_block", { docId: pg.id, type: "paragraph", text: "Block tail" }, undefined, "legacy append_block");
  const afterBlock = await indexOf();
  r.output("edgeless_index", { afterMarkdown, afterBlock });
  r.assert(afterMarkdown === "z9", `append_markdown moved the edgeless note to index ${afterMarkdown}`);
  r.assert(afterBlock === "z9", `append_block moved the edgeless note to index ${afterBlock}`);
});

// Round 7: a page-body replacement keeps each block's state on its own block, or a warning names the block.
async function eachCase(r, cases, check) {
  const failed = [];
  for (const c of cases)
    try { await check(c); } catch (error) { failed.push(`${JSON.stringify(c)}: ${error.message}`); }
  r.assert(!failed.length, failed.join("\n"));
}
// The old tool's warnings are strings; the affine_* tools' are { code, message }.
const warningTexts = payload => (payload?.warnings ?? []).map(w => (typeof w === "string" ? w : `${w.code}: ${w.message}`));
// The two page-body replacements. replace_content has no strict flag; checks that need strict demand no warnings.
const REPLACERS = {
  legacy: (r, id, markdown, strict = true) => r.call("replace_doc_with_markdown", { docId: id, markdown, ...(strict && { strict: true }) }),
  replace_content: (r, id, markdown) => r.call("affine_update_page", { page_id: id, command: "replace_content", new_str: markdown }),
};
const textOf = b => b?.get("prop:text")?.toString?.() ?? "";
// The blocks of the page's notes in page order.
const noteBlocks = doc => {
  const blocks = doc.getMap("blocks"), kids = b => b?.get("sys:children")?.toArray().map(id => blocks.get(id)).filter(Boolean) ?? [];
  return kids([...blocks.values()].find(b => b.get("sys:flavour") === "affine:page")).filter(b => b.get("sys:flavour") === "affine:note").flatMap(kids);
};
// [heading, block] for each non-empty block under an h2; Markdown cannot hold an empty paragraph.
const sections = doc => {
  let heading = null;
  return noteBlocks(doc).flatMap(b => (b.get("prop:type") === "h2" ? ((heading = textOf(b)), []) : textOf(b) ? [[heading, b]] : []));
};
const sectionState = id => withStoredDoc(id, doc => sections(doc).map(([heading, b]) => [heading, b.get("prop:text").toDelta()]));
const newPage = async (r, name, markdown) => (await r.tool("affine_create_pages", { parent: { page_id: f.root.id }, pages: [page(name, markdown)] }, SHAPES.create_pages)).pages[0];
const REPEATED = "Repeated text";
const repeatedSections = names => `${names.map(n => `## ${n}\n\n${REPEATED}`).join("\n\n")}\n`;
const PLAIN = [{ insert: REPEATED }];
const commented = name => [{ insert: "Repeated", attributes: { [`comment-${name}`]: true } }, { insert: " text" }];

await run.check("W69-duplicate-paragraphs-keep-their-state", "legacy replace_doc_with_markdown strict and replace_content: an identical replace keeps the comment under the second of two identical paragraphs with no warnings, dropping the first section keeps it under the remaining one, and reversing three identical sections leaves each paragraph with its own section's comment or a warning names the block", async r => {
  r.need(f.root, "root page");
  // A page of identical paragraphs, each under its own h2; the named ones carry the web app's comment mark.
  const duplicates = async (name, names, marked) => {
    const pg = await newPage(r, name, repeatedSections(names));
    const ids = await withStoredDoc(pg.id, doc => Object.fromEntries(sections(doc).map(([heading, b]) => {
      if (marked.includes(heading)) b.get("prop:text").format(0, 8, { [`comment-${heading}`]: true });
      return [heading, b.get("sys:id")];
    })));
    r.assert(same(Object.keys(ids), names), `the page does not hold one paragraph per section: ${JSON.stringify(ids)}`);
    return { id: pg.id, ids };
  };
  await eachCase(r, Object.keys(REPLACERS), async writer => {
    const replace = async (id, markdown, label) => {
      const out = r.ok(await REPLACERS[writer](r, id, markdown), `${writer} ${label}`);
      return { lossy: out.lossy, warnings: warningTexts(out) };
    };
    const two = await duplicates(`Duplicates ${writer}`, ["First", "Second"], ["Second"]);
    const identical = await replace(two.id, repeatedSections(["First", "Second"]), "identical replace");
    const afterIdentical = await sectionState(two.id);
    r.output(`${writer}_identical`, { ...identical, sections: afterIdentical });
    r.assert(identical.lossy !== true && !identical.warnings.length, `the identical replace was lossy ${identical.lossy} with warnings ${JSON.stringify(identical.warnings)}`);
    r.assert(same(afterIdentical, [["First", PLAIN], ["Second", commented("Second")]]), `the identical replace left ${JSON.stringify(afterIdentical)}, expected the comment under Second only`);
    const dropped = await replace(two.id, repeatedSections(["Second"]), "drop the first section");
    const afterDrop = await sectionState(two.id);
    r.output(`${writer}_drop_first`, { ...dropped, sections: afterDrop });
    r.assert(same(afterDrop, [["Second", commented("Second")]]), `dropping First left ${JSON.stringify(afterDrop)}, expected the comment under Second`);

    const three = await duplicates(`Reversed duplicates ${writer}`, ["A", "B", "C"], ["A", "B", "C"]);
    const before = await sectionState(three.id);
    const res = await REPLACERS[writer](r, three.id, repeatedSections(["C", "B", "A"]));
    const after = await sectionState(three.id), warnings = warningTexts(res.payload);
    r.output(`${writer}_reverse`, { isError: res.isError, payload: res.payload, sections: after });
    const warned = id => warnings.some(w => w.includes(id)) || (res.isError && JSON.stringify(res.payload).includes(id));
    if (res.isError) {
      r.assert(same(after, before), `the refused reverse changed the page: ${JSON.stringify(after)}`);
      r.assert(Object.values(three.ids).some(warned), `the refusal names no paragraph: ${JSON.stringify(res.payload).slice(0, 400)}`);
      return;
    }
    r.assert(same(after.map(([heading]) => heading), ["C", "B", "A"]), `the reverse left the sections ${JSON.stringify(after.map(([heading]) => heading))}`);
    const moved = after.filter(([heading, delta]) => !same(delta, commented(heading)) && !warned(three.ids[heading]));
    r.assert(!moved.length, `paragraphs hold another section's state with no warning naming them: ${JSON.stringify(moved)}; warnings ${JSON.stringify(warnings)}`);
  });
});

await run.check("W70-block-link-keeps-target", "a block link to another block keeps its target ID through an identical strict replace (legacy replace_doc_with_markdown and replace_content); removing the target is lossy and a native_state_dropped warning names the target ID", async r => {
  r.need(f.root, "root page");
  await eachCase(r, Object.keys(REPLACERS), async writer => {
    const pg = await newPage(r, `Block link ${writer}`, "Target paragraph\n\nLink holder\n");
    const targetId = r.need(await withStoredDoc(pg.id, doc => {
      const [target, holder] = ["Target paragraph", "Link holder"].map(text => noteBlocks(doc).find(b => textOf(b) === text));
      if (!target || !holder) return null;
      // The web app links a block as a page reference whose params name the block.
      holder.get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: pg.id, params: { blockIds: [target.get("sys:id")] } } });
      return target.get("sys:id");
    }), "target paragraph");
    const links = () => withStoredDoc(pg.id, doc => ({
      target: doc.getMap("blocks").has(targetId),
      linked: noteBlocks(doc).flatMap(b => b.get("prop:text")?.toDelta?.() ?? []).flatMap(d => d.attributes?.reference?.params?.blockIds ?? []),
    }));
    const current = writer === "legacy" ? await exported(r, pg.id) : (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown;
    const identical = r.ok(await REPLACERS[writer](r, pg.id, current), `${writer} identical replace`);
    const kept = await links();
    r.output(`${writer}_identical`, { markdown: current, lossy: identical.lossy, warnings: identical.warnings, links: kept });
    r.assert(identical.lossy !== true && !warningTexts(identical).length, `the identical replace was lossy ${identical.lossy} with warnings ${JSON.stringify(identical.warnings)}`);
    r.assert(kept.target && same(kept.linked, [targetId]), `the identical replace left ${JSON.stringify(kept)}, expected target ${targetId} kept and linked`);
    const withoutTarget = current.split("\n\n").filter(part => !part.includes("Target paragraph")).join("\n\n");
    const removed = r.ok(await REPLACERS[writer](r, pg.id, withoutTarget, false), `${writer} remove the target`);
    const warnings = warningTexts(removed);
    r.output(`${writer}_removed`, { markdown: withoutTarget, lossy: removed.lossy, warnings });
    if (writer === "legacy") r.assert(removed.lossy === true, `removing the target: lossy is ${removed.lossy}, expected true`);
    r.assert(warnings.some(w => /^native_state_dropped: /.test(w) && w.includes(targetId)), `no native_state_dropped warning names target ${targetId}: ${JSON.stringify(warnings)}`);
  });
});

await run.check("W71-column-move-keeps-backgrounds", "for red/blue and default/red note pairs, moving the column group before Middle with update_content and with replace_content keeps Middle's and After's note backgrounds and gives the requested order", async r => {
  r.need(f.root, "root page");
  const background = name => (name === "default" ? null : `var(--affine-note-background-${name})`);
  const cases = [["red", "blue"], ["default", "red"]].flatMap(pair => ["update_content", "replace_content"].map(command => [...pair, command]));
  await eachCase(r, cases, async ([middle, after, command]) => {
    const pg = await newPage(r, `Column move ${middle} ${after} ${command}`, "Before\n\nMiddle\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter\n\nTail\n");
    const noteOf = (doc, text) => [...doc.getMap("blocks").values()].find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().some(id => textOf(doc.getMap("blocks").get(id)) === text));
    // The web app leaves a default note's background unset.
    const shown = () => withStoredDoc(pg.id, doc => Object.fromEntries(["Middle", "After"].map(text => {
      const value = noteOf(doc, text)?.get("prop:background");
      return [text, value?.toJSON?.() ?? value ?? NOTE_DEFAULT];
    })));
    await withStoredDoc(pg.id, doc => {
      for (const [text, name] of [["Middle", middle], ["After", after]]) {
        const note = noteOf(doc, text);
        if (background(name)) note?.set("prop:background", background(name));
        else note?.delete("prop:background");
      }
    });
    const before = await shown();
    r.assert(same(before, { Middle: background(middle) ?? NOTE_DEFAULT, After: background(after) ?? NOTE_DEFAULT }), `the note backgrounds were not stored: ${JSON.stringify(before)}`);
    const fetched = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch before the move")).markdown;
    const group = r.need(fetched.match(/<columns>[\s\S]*<\/columns>/)?.[0], `column group in:\n${fetched}`);
    const [from, to] = [`Middle\n\n${group}`, `${group}\n\nMiddle`];
    r.assert(fetched.includes(from), `fetch does not hold Middle before the group:\n${fetched}`);
    const res = command === "update_content"
      ? await r.call("affine_update_page", { page_id: pg.id, command, content_updates: [{ old_str: from, new_str: to }] })
      : await REPLACERS.replace_content(r, pg.id, fetched.replace(from, to));
    const out = r.ok(res, command);
    const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch after the move")).markdown, moved = await shown();
    r.output(`${middle}_${after}_${command}`, { warnings: out.warnings, markdown, backgrounds: moved });
    r.assert(markdown.trim() === fetched.replace(from, to).trim(), `the page is not in the requested order:\n${markdown}`);
    r.assert(same(moved, before), `the move changed the backgrounds from ${JSON.stringify(before)} to ${JSON.stringify(moved)}`);
  });
});

await run.check("W72-child-list-start-exports", "a paragraph with a child numbered list starting at 42 exports, lossy false, as an ordered list starting at 42", async r => {
  r.need(f.root, "root page");
  const pg = await newPage(r, "Child list start", "Parent\n");
  // The web app nests a list under a paragraph as its child; the numbered list keeps its start in prop:order.
  const childId = await withStoredDoc(pg.id, (doc, Y) => {
    const parent = noteBlocks(doc).find(b => textOf(b) === "Parent"), child = new Y.Map(), id = crypto.randomUUID();
    if (!parent) return null;
    for (const [key, value] of Object.entries({ "sys:id": id, "sys:flavour": "affine:list", "sys:version": 1, "sys:children": new Y.Array(), "prop:type": "numbered", "prop:text": new Y.Text("Child"), "prop:checked": false, "prop:collapsed": false, "prop:order": 42 }))
      child.set(key, value);
    doc.getMap("blocks").set(id, child);
    parent.get("sys:children").push([id]);
    return id;
  });
  r.need(childId, "Parent paragraph");
  const out = await r.tool("export_doc_markdown", { docId: pg.id }, undefined, "legacy export");
  const { default: MarkdownIt } = await repoModule("node_modules/markdown-it/index.mjs");
  const tokens = new MarkdownIt().parse(out.markdown, {}), list = tokens.findIndex(t => t.type === "ordered_list_open");
  r.output("export", { markdown: out.markdown, lossy: out.lossy, warnings: out.warnings, start: tokens[list]?.attrGet("start") ?? null });
  r.assert(out.lossy === false, `the export is lossy: ${JSON.stringify(out.warnings)}`);
  r.assert(list >= 0, `the export holds no ordered list:\n${out.markdown}`);
  r.assert(Number(tokens[list].attrGet("start") ?? 1) === 42, `the exported list starts at ${tokens[list].attrGet("start") ?? 1}, expected 42:\n${out.markdown}`);
  r.assert(tokens.slice(list).some(t => t.type === "inline" && t.content === "Child"), `the exported list does not hold Child:\n${out.markdown}`);
});

await run.check("W73-legacy-replace-keeps-bookmark-id", "a legacy replace_doc_with_markdown that edits another paragraph and leaves a bookmark unchanged keeps the bookmark's block ID", async r => {
  r.need(f.root, "root page");
  const pg = await newPage(r, "Bookmark replace", "Intro\n");
  await r.tool("append_block", { docId: pg.id, type: "bookmark", url: "https://example.com/" }, undefined, "legacy bookmark");
  const bookmarks = () => withStoredDoc(pg.id, doc => [...doc.getMap("blocks").values()].filter(b => b.get("sys:flavour") === "affine:bookmark").map(b => b.get("sys:id")));
  const before = await bookmarks();
  r.assert(before.length === 1, `expected one bookmark, found ${JSON.stringify(before)}`);
  const markdown = await exported(r, pg.id);
  r.assert(/^Intro$/m.test(markdown), `the export has no Intro paragraph:\n${markdown}`);
  const out = await r.tool("replace_doc_with_markdown", { docId: pg.id, markdown: markdown.replace(/^Intro$/m, "Intro changed") }, undefined, "legacy replace");
  const after = await bookmarks(), changed = await exported(r, pg.id);
  r.output("result", { markdown, lossy: out.lossy, warnings: out.warnings, before, after, exported: changed });
  r.assert(changed.includes("Intro changed"), `the replace did not apply:\n${changed}`);
  r.assert(same(after, before), `the bookmark's block ID changed from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
});

// Round 8: a block whose text and neighbours repeat keeps its state at its certain place, or the write refuses
// or names the block; text keeps the background of the note it shows in; an empty replacement clears an empty-only body.
const INSERTED = "Inserted paragraph";
const sectionOf = (i, filler, inside) => [`## Section ${i}`, ...filler, ...(inside ? [INSERTED] : []), REPEATED].join("\n\n");
const sectionsOf = (order, filler, inside) => `${order.map(i => sectionOf(i, filler, i === inside)).join("\n\n")}\n`;
// [heading, position, block] for each non-empty block under an h2; an inserted paragraph takes no position.
const placed = doc => {
  const next = {};
  return sections(doc).map(([heading, b]) => [heading, textOf(b) === INSERTED ? null : (next[heading] = (next[heading] ?? -1) + 1), b]);
};
const placeName = (heading, position) => `${heading.split(" ")[1]}p${position}`;
const commentsOn = b => (b.get("prop:text")?.toDelta() ?? []).flatMap(d => Object.keys(d.attributes ?? {}).filter(k => k.startsWith("comment-")).map(k => k.slice(8)));
// Every block of the page's notes, so a refused write can be shown to have changed nothing.
const bodyState = id => withStoredDoc(id, doc => noteBlocks(doc).map(b => [b.get("sys:id"), b.get("prop:type") ?? null, b.get("prop:text")?.toDelta?.() ?? null, b.get("prop:background") ?? null]));
// Gives each non-empty block of the named sections a comment naming its place and a red background.
const markPlaces = (id, headings) => withStoredDoc(id, doc => placed(doc).filter(([heading]) => headings.includes(heading)).map(([heading, position, b]) => {
  const name = placeName(heading, position);
  b.get("prop:text").format(0, 4, { [`comment-${name}`]: true });
  b.set("prop:background", "red");
  return { id: b.get("sys:id"), name };
}));
// Blocks holding another place's comment or a background they were not given, and marked blocks whose comment is gone.
const placement = (id, marked) => withStoredDoc(id, doc => {
  const names = new Set(marked.map(m => m.name)), count = new Map(), misplaced = [], blocks = placed(doc);
  for (const [heading, position, b] of blocks) {
    const own = position === null ? null : placeName(heading, position);
    for (const name of commentsOn(b)) {
      count.set(name, (count.get(name) ?? 0) + 1);
      if (name !== own) misplaced.push({ heading, text: textOf(b), comment: name });
    }
    if (b.has("prop:background") && !names.has(own)) misplaced.push({ heading, text: textOf(b), background: b.get("prop:background") });
  }
  return {
    order: [...new Set(blocks.map(([heading]) => heading))],
    inserted: blocks.filter(([, position]) => position === null).length,
    misplaced,
    copied: [...count].filter(([, n]) => n > 1).map(([name]) => name),
    lost: marked.filter(m => !count.has(m.name)).map(m => m.id),
  };
});
const CONFIRMED = { allow_deleting_content: true, user_confirmed: true };
const replaceConfirmed = (r, id, markdown) => r.call("affine_update_page", { page_id: id, command: "replace_content", new_str: markdown, ...CONFIRMED });
// update_content with the whole fetched page as old_str.
async function updateWhole(r, id, markdown) {
  const current = (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, "fetch before update_content")).markdown;
  return r.call("affine_update_page", { page_id: id, command: "update_content", content_updates: [{ old_str: current.trim(), new_str: markdown.trim() }] });
}
// Stores a paragraph block as the web app does and returns its ID; the caller attaches it.
function paragraphBlock(blocks, Y, text, props = {}) {
  const block = new Y.Map(), id = crypto.randomUUID();
  for (const [key, value] of Object.entries({ "sys:id": id, "sys:flavour": "affine:paragraph", "sys:version": 1, "sys:children": new Y.Array(), "prop:type": "text", "prop:text": new Y.Text(text), ...props }))
    block.set(key, value);
  blocks.set(id, block);
  return id;
}

// A section block chosen by `pick`, with a real discussion and a red background, as the web app leaves them.
async function discussedPage(r, name, markdown, pick) {
  const pg = await newPage(r, name, markdown);
  const { discussion_id: discussion } = await r.tool("affine_create_comment", { page_id: pg.id, markdown: `This discussion belongs to ${name}.` }, SHAPES.create_comment, "create_comment");
  // The web app marks the discussed text with the discussion's ID.
  const blockId = await withStoredDoc(pg.id, doc => {
    const b = sections(doc).find(([heading, block]) => pick(heading, block))?.[1];
    b?.get("prop:text").format(0, 8, { [`comment-${discussion}`]: true });
    b?.set("prop:background", "red");
    return b?.get("sys:id") ?? null;
  });
  return { id: pg.id, discussion, blockId: r.need(blockId, `${name}: the discussed block`) };
}
// The section blocks holding the discussion or a background.
const discussionHolders = p => withStoredDoc(p.id, doc => sections(doc).filter(([, b]) => b.has("prop:background") || commentsOn(b).includes(p.discussion))
  .map(([heading, b]) => ({ heading, text: textOf(b), discussion: commentsOn(b).includes(p.discussion), background: b.get("prop:background") ?? null })));
const droppedNamed = (payload, id) => warningTexts(payload).some(w => /^native_state_dropped: /.test(w) && w.includes(id));
// Every stored block with its text deltas, nested blocks and notes included, so a refused write can be shown to have changed nothing.
const pageState = id => withStoredDoc(id, doc => [...doc.getMap("blocks").entries()].sort(([a], [b]) => a.localeCompare(b))
  .map(([key, b]) => [key, Object.fromEntries([...b.entries()].map(([k, v]) => [k, v?.toDelta ? v.toDelta() : v?.toJSON ? v.toJSON() : v]))]));
// A write refused with the page unchanged, whose error matches `pattern` and names one of `ids`.
async function refusedNaming(r, id, res, before, ids, pattern, label) {
  const text = JSON.stringify(res.payload);
  r.assert(res.isError, `${label} was not refused: ${text.slice(0, 400)}`);
  r.assert(pattern.test(text) && ids.some(b => text.includes(b)), `${label}: the refusal does not match ${pattern} and name one of ${JSON.stringify(ids)}: ${text.slice(0, 600)}`);
  r.assert(same(await pageState(id), before), `${label} changed the page`);
}
const noteColor = name => `var(--affine-note-background-${name})`;
// A page-visible note as the web app stores a second one: a page child with its own background.
function noteBlock(doc, Y, kids, background) {
  const blocks = doc.getMap("blocks"), note = new Y.Map(), id = crypto.randomUUID();
  for (const [key, value] of Object.entries({ "sys:id": id, "sys:flavour": "affine:note", "sys:version": 1, "sys:children": Y.Array.from(kids), "prop:xywh": "[0,200,800,100]", "prop:index": "z8", "prop:displayMode": "both", "prop:background": background, "prop:hidden": false }))
    note.set(key, value);
  blocks.set(id, note);
  [...blocks.values()].find(b => b.get("sys:flavour") === "affine:page").get("sys:children").push([id]);
  return id;
}
const noteHolding = (doc, text) => [...doc.getMap("blocks").values()].find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().some(c => textOf(doc.getMap("blocks").get(c)) === text));
// A page of A and B in a red note and C and D in a blue note.
async function twoNotesPage(r, name) {
  const pg = await newPage(r, name, "A\n\nB\n");
  await withStoredDoc(pg.id, (doc, Y) => {
    noteHolding(doc, "A")?.set("prop:background", noteColor("red"));
    noteBlock(doc, Y, ["C", "D"].map(text => paragraphBlock(doc.getMap("blocks"), Y, text)), noteColor("blue"));
  });
  return pg;
}
// The background of the note each text shows in, nested blocks included; the web app leaves a default background unset.
const shownNotes = id => withStoredDoc(id, doc => {
  const blocks = doc.getMap("blocks"), shown = [];
  const walk = (childId, background) => {
    const b = blocks.get(childId);
    if (!b) return;
    shown.push([textOf(b), background]);
    for (const k of b.get("sys:children")?.toArray() ?? []) walk(k, background);
  };
  for (const note of [...blocks.values()].filter(b => b.get("sys:flavour") === "affine:note")) {
    const value = note.get("prop:background");
    for (const c of note.get("sys:children").toArray()) walk(c, value?.toJSON?.() ?? value ?? NOTE_DEFAULT);
  }
  return Object.fromEntries(shown.sort(([a], [b]) => a.localeCompare(b)));
});

await run.check("W74-ambiguous-duplicate-state", "two sections \"Context / Repeated text\" with a real discussion and a red background on Section 1's copy: reordering the sections, which the Markdown cannot tell from swapping the headings, is refused by legacy strict, replace_content and update_content naming the block and its ambiguous place with the page unchanged, and with allow_deleting_content and user_confirmed replace_content warns native_state_dropped naming the block and never puts the state in Section 0; deleting Section 1 via replace_content is a validation_error naming the block and its ambiguous place with the page unchanged, with allow_deleting_content and user_confirmed it warns native_state_dropped naming the block, update_content and legacy strict refuse it with the page unchanged, and legacy without strict reports lossy:true naming the block", async r => {
  r.need(f.root, "root page");
  const source = sectionsOf([0, 1], ["Context"]), reordered = sectionsOf([1, 0], ["Context"]), deleted = sectionsOf([0], ["Context"]);
  const discussed = name => discussedPage(r, name, source, (heading, b) => heading === "Section 1" && textOf(b) === REPEATED);
  const holders = discussionHolders;
  const writes = { legacy: (id, md) => REPLACERS.legacy(r, id, md), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), update_content: (id, md) => updateWhole(r, id, md) };
  await eachCase(r, Object.keys(writes), async writer => {
    const p = await discussed(`Ambiguous reorder ${writer}`), before = await pageState(p.id);
    const res = await writes[writer](p.id, reordered);
    r.output(`${writer}_reorder`, { isError: res.isError, payload: res.payload });
    await refusedNaming(r, p.id, res, before, [p.blockId], /ambiguous/, `${writer} reorder`);
  });
  const c = await discussed("Ambiguous confirmed reorder");
  const moved = r.ok(await replaceConfirmed(r, c.id, reordered), "confirmed replace_content reorder"), kept = await holders(c);
  r.output("confirmed_reorder", { warnings: moved.warnings, holders: kept });
  r.assert(droppedNamed(moved, c.blockId), `the confirmed reorder gave no native_state_dropped warning naming ${c.blockId}: ${JSON.stringify(moved.warnings)}`);
  r.assert(kept.every(h => h.heading === "Section 1"), `the confirmed reorder put the state on ${JSON.stringify(kept)}`);

  const p = await discussed("Ambiguous delete");
  const before = await bodyState(p.id);
  const unchanged = async label => r.assert(same(await bodyState(p.id), before), `${label} changed the page`);
  const refused = r.error(await REPLACERS.replace_content(r, p.id, deleted), "validation_error", "replace_content delete Section 1");
  r.output("replace_content_delete", refused);
  r.assert(refused.message.includes(p.blockId) && /ambiguous/.test(refused.message), `the refusal does not name block ${p.blockId} and its ambiguous place: ${refused.message}`);
  await unchanged("the refused replace_content");
  const edit = await updateWhole(r, p.id, deleted);
  r.output("update_content_delete", { isError: edit.isError, payload: edit.payload });
  r.assert(edit.isError, `update_content deleted Section 1: ${JSON.stringify(edit.payload).slice(0, 300)}`);
  await unchanged("the refused update_content");
  const strict = await REPLACERS.legacy(r, p.id, deleted);
  r.output("legacy_strict_delete", { isError: strict.isError, payload: strict.payload });
  r.assert(strict.isError && JSON.stringify(strict.payload).includes(p.blockId), `legacy strict did not refuse naming block ${p.blockId}: ${JSON.stringify(strict.payload).slice(0, 300)}`);
  await unchanged("the refused legacy strict replace");
  const lossy = r.ok(await REPLACERS.legacy(r, p.id, deleted, false), "legacy delete"), afterLossy = await holders(p);
  r.output("legacy_delete", { lossy: lossy.lossy, warnings: lossy.warnings, holders: afterLossy });
  r.assert(lossy.lossy === true && droppedNamed(lossy, p.blockId), `legacy delete: lossy ${lossy.lossy}, warnings ${JSON.stringify(lossy.warnings)}, expected lossy true and native_state_dropped naming ${p.blockId}`);
  r.assert(!afterLossy.length, `the legacy delete moved the state onto ${JSON.stringify(afterLossy)}`);

  const q = await discussed("Ambiguous confirmed delete");
  const confirmed = r.ok(await replaceConfirmed(r, q.id, deleted), "confirmed replace_content delete"), left = await holders(q);
  r.output("confirmed_delete", { warnings: confirmed.warnings, holders: left });
  r.assert(droppedNamed(confirmed, q.blockId), `the confirmed delete gave no native_state_dropped warning naming ${q.blockId}: ${JSON.stringify(confirmed.warnings)}`);
  r.assert(!left.length, `the confirmed delete moved the state onto ${JSON.stringify(left)}`);
});

await run.check("W75-repeated-neighbours-section-insert", "two sections whose repeated text follows neighbours that repeat at depth 2 or 3, every block with its own comment and a red background: inserting a section at the start (legacy strict, replace_content) keeps every state on its own block with no warning; inserting it in the middle or at the end, which the Markdown cannot tell from rewriting the sections around it, is refused by legacy strict and replace_content naming a block and its ambiguous place with the page unchanged, and replace_content with allow_deleting_content and user_confirmed names every block it drops and never puts state on another section's block", async r => {
  r.need(f.root, "root page");
  const writes = { ...REPLACERS, confirmed: replaceConfirmed };
  const cases = [2, 3].flatMap(depth => [0, 1, 2].flatMap(at => Object.keys(writes).filter(writer => at > 0 || writer !== "confirmed").map(writer => ({ depth, at, writer }))));
  await eachCase(r, cases, async ({ depth, at, writer }) => {
    const filler = ["Context", "Subcontext", "Detail"].slice(0, depth), order = [0, 1];
    order.splice(at, 0, 9);
    const pg = await newPage(r, `Repeated neighbours depth ${depth} insert ${at} ${writer}`, sectionsOf([0, 1], filler));
    const marked = await markPlaces(pg.id, ["Section 0", "Section 1"]), before = await pageState(pg.id);
    const res = await writes[writer](r, pg.id, sectionsOf(order, filler));
    const where = await placement(pg.id, marked), warnings = warningTexts(res.payload);
    r.output(`depth${depth}_at${at}_${writer}`, { isError: res.isError, payload: res.payload, ...where });
    if (at > 0 && writer !== "confirmed") return refusedNaming(r, pg.id, res, before, marked.map(m => m.id), /ambiguous/, `${writer} insert Section 9 at ${at}`);
    r.assert(!res.isError, `the insert was refused: ${JSON.stringify(res.payload).slice(0, 400)}`);
    r.assert(same(where.order, order.map(i => `Section ${i}`)), `the sections are ${JSON.stringify(where.order)}`);
    r.assert(!where.misplaced.length && !where.copied.length, `state moved or was copied: ${JSON.stringify(where)}`);
    if (at === 0) {
      r.assert(res.payload?.lossy !== true && !warnings.length, `the insert was lossy ${res.payload?.lossy} with warnings ${JSON.stringify(warnings)}`);
      r.assert(!where.lost.length, `state was lost: ${JSON.stringify(where.lost)}`);
      return;
    }
    const silent = where.lost.filter(id => !droppedNamed(res.payload, id));
    r.assert(!silent.length, `blocks ${JSON.stringify(silent)} lost their state with no warning naming them: ${JSON.stringify(warnings)}`);
  });
});

await run.check("W76-inserted-paragraph-takes-no-state", "in sections that repeat the annotated text, every block with its own comment and a red background, a paragraph inserted before a section's last copy (legacy without strict, replace_content, replace_content confirmed) never takes a comment or background; every other state stays on its own block or a warning names the block, or the write refuses with the page unchanged", async r => {
  r.need(f.root, "root page");
  const fillers = [[REPEATED], ["Context", REPEATED], [REPEATED, REPEATED]];
  const writes = { legacy: (id, md) => REPLACERS.legacy(r, id, md, false), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), confirmed: (id, md) => replaceConfirmed(r, id, md) };
  const cases = fillers.flatMap((_, filler) => [0, 1].flatMap(inside => Object.keys(writes).map(writer => ({ filler, inside, writer }))));
  await eachCase(r, cases, async ({ filler, inside, writer }) => {
    const pg = await newPage(r, `Inserted inside ${filler} ${inside} ${writer}`, sectionsOf([0, 1], fillers[filler]));
    const marked = await markPlaces(pg.id, ["Section 0", "Section 1"]), before = await bodyState(pg.id);
    const res = await writes[writer](pg.id, sectionsOf([0, 1], fillers[filler], inside));
    const where = await placement(pg.id, marked), warnings = warningTexts(res.payload);
    r.output(`filler${filler}_inside${inside}_${writer}`, { isError: res.isError, payload: res.payload, ...where });
    if (res.isError) {
      r.assert(same(await bodyState(pg.id), before), "the refused write changed the page");
      return;
    }
    r.assert(where.inserted === 1, `the page holds ${where.inserted} inserted paragraphs`);
    r.assert(!where.misplaced.length && !where.copied.length, `state moved or was copied: ${JSON.stringify(where.misplaced)} ${JSON.stringify(where.copied)}`);
    const silent = where.lost.filter(id => !warnings.some(w => w.includes(id)));
    r.assert(!silent.length, `blocks ${JSON.stringify(silent)} lost their state with no warning naming them: ${JSON.stringify(warnings)}`);
  });
});

await run.check("W77-note-background-moves-reported", "A and B in a red note and C and D in a blue note rewritten as C D A B: legacy strict refuses naming the note background with the page unchanged, replace_content without confirmation is a validation_error naming it with the page unchanged, and legacy without strict is lossy:true with a native_state_dropped note background warning; an identical rewrite and a reorder within the red note (legacy strict, replace_content) give no warning and keep every background", async r => {
  r.need(f.root, "root page");
  const FOUR = { A: noteColor("red"), B: noteColor("red"), C: noteColor("blue"), D: noteColor("blue") };
  const twoNotes = name => twoNotesPage(r, name), shown = shownNotes;
  const fetched = async id => (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, "fetch")).markdown;
  const rewritten = "C\n\nD\n\nA\n\nB\n";

  const pg = await twoNotes("Note backgrounds rewrite");
  const before = { body: await bodyState(pg.id), shown: await shown(pg.id) }, markdown = await fetched(pg.id);
  r.assert(same(before.shown, FOUR), `the note backgrounds were not stored: ${JSON.stringify(before.shown)}`);
  r.assert(markdown.trim() === "A\n\nB\n\nC\n\nD", `fetch is not A B C D:\n${markdown}`);
  const unchanged = async label => r.assert(same({ body: await bodyState(pg.id), shown: await shown(pg.id) }, before), `${label} changed the page`);
  const strict = await REPLACERS.legacy(r, pg.id, rewritten);
  r.output("legacy_strict", { isError: strict.isError, payload: strict.payload });
  r.assert(strict.isError && /note background/.test(JSON.stringify(strict.payload)), `legacy strict did not refuse naming the note background: ${JSON.stringify(strict.payload).slice(0, 400)}`);
  await unchanged("the refused legacy strict replace");
  const refused = r.error(await REPLACERS.replace_content(r, pg.id, rewritten), "validation_error", "replace_content rewrite");
  r.output("replace_content", refused);
  r.assert(/note background/.test(refused.message), `the refusal does not name the note background: ${refused.message}`);
  await unchanged("the refused replace_content");
  const lossy = r.ok(await REPLACERS.legacy(r, pg.id, rewritten, false), "legacy rewrite");
  r.output("legacy", { lossy: lossy.lossy, warnings: lossy.warnings, shown: await shown(pg.id) });
  r.assert(lossy.lossy === true && warningTexts(lossy).some(w => /^native_state_dropped: .*note background/.test(w)), `legacy rewrite: lossy ${lossy.lossy}, warnings ${JSON.stringify(lossy.warnings)}, expected lossy true and a note background warning`);

  await eachCase(r, Object.keys(REPLACERS), async writer => {
    const q = await twoNotes(`Note backgrounds kept ${writer}`);
    for (const [label, target] of [["identical", await fetched(q.id)], ["reorder within the red note", "B\n\nA\n\nC\n\nD\n"]]) {
      const out = r.ok(await REPLACERS[writer](r, q.id, target), `${writer} ${label}`), after = await shown(q.id), md = await fetched(q.id);
      r.output(`${writer}_${label}`, { lossy: out.lossy, warnings: out.warnings, shown: after, markdown: md });
      r.assert(out.lossy !== true && !warningTexts(out).length, `${label}: lossy ${out.lossy} with warnings ${JSON.stringify(out.warnings)}`);
      r.assert(same(after, FOUR), `${label} changed the backgrounds to ${JSON.stringify(after)}`);
      r.assert(md.trim() === target.trim(), `${label} left:\n${md}`);
    }
  });
});

await run.check("W78-legacy-empty-clear", "legacy replace_doc_with_markdown with empty Markdown (\"\\n\", since the schema refuses \"\") and allowEmpty:true on a body of only one empty paragraph leaves no paragraph and reports removedEmptyParagraphs 1; an identical non-empty strict replace keeps the empty paragraph and every block ID", async r => {
  r.need(workspaceId, "workspace");
  const body = id => withStoredDoc(id, doc => noteBlocks(doc).map(b => [b.get("sys:id"), b.get("sys:flavour"), textOf(b)]));
  // A legacy page whose first note ends with one empty paragraph, which Markdown cannot show.
  const withEmpty = async (title, content) => {
    const docId = r.need(r.ok(await r.call("create_doc", { title, ...(content && { content }) }), "create_doc").docId, "create_doc docId");
    await withStoredDoc(docId, (doc, Y) => {
      const blocks = doc.getMap("blocks"), pageBlock = [...blocks.values()].find(b => b.get("sys:flavour") === "affine:page");
      const note = pageBlock.get("sys:children").toArray().map(c => blocks.get(c)).find(b => b?.get("sys:flavour") === "affine:note");
      const last = note.get("sys:children").toArray().map(c => blocks.get(c)).at(-1);
      if (!last || last.get("sys:flavour") !== "affine:paragraph" || textOf(last) !== "") note.get("sys:children").push([paragraphBlock(blocks, Y, "")]);
    });
    const blocks = await body(docId);
    r.assert(same(blocks.map(([, flavour, text]) => [flavour, text]), [...(content ? [["affine:paragraph", content]] : []), ["affine:paragraph", ""]]), `the page body is ${JSON.stringify(blocks)}`);
    return { docId, blocks };
  };
  const empty = await withEmpty("Empty paragraphs only");
  // The tool schema refuses markdown "" (markdown required); a lone newline is the empty Markdown a caller can send.
  const out = await r.tool("replace_doc_with_markdown", { docId: empty.docId, markdown: "\n", allowEmpty: true }, undefined, "empty replace");
  const left = await body(empty.docId);
  r.output("empty_only", { stats: out.stats, warnings: out.warnings, before: empty.blocks, after: left });
  r.assert(!left.some(([, flavour]) => flavour === "affine:paragraph"), `the empty replace left ${JSON.stringify(left)}`);
  r.assert(out.stats?.removedEmptyParagraphs === 1, `removedEmptyParagraphs is ${out.stats?.removedEmptyParagraphs}, expected 1`);
  const kept = await withEmpty("Empty paragraph kept", "Keep");
  const identical = await r.tool("replace_doc_with_markdown", { docId: kept.docId, markdown: "Keep", strict: true }, undefined, "identical replace");
  const after = await body(kept.docId);
  r.output("identical", { stats: identical.stats, warnings: identical.warnings, before: kept.blocks, after });
  r.assert(same(after, kept.blocks), `the identical replace changed the body from ${JSON.stringify(kept.blocks)} to ${JSON.stringify(after)}`);
});

await run.check("W79-empty-paragraph-state-stays-empty", "an empty paragraph after each section's Context, red in Section 0 and blue in Section 1 on either or both: replace_content, without and with allow_deleting_content and user_confirmed, edits, reorders, drops or inserts sections and never puts a background on a heading or on text, keeps each on an empty paragraph of its own section or names a removed one in a warning, or refuses with the page unchanged", async r => {
  r.need(f.root, "root page");
  const COLORS = ["red", "blue"];
  const targets = [
    "## Section 0\n\nContext\n\n## Section 1\n\nContext edited",
    "## Section 0\n\nContext edited\n\n## Section 1\n\nContext",
    "## Section 1\n\nContext\n\n## Section 0\n\nContext",
    "## Section 0\n\nContext",
    "## Section 1\n\nContext",
    "## Section 9\n\nContext\n\n## Section 0\n\nContext\n\n## Section 1\n\nContext",
  ];
  const writes = { replace_content: REPLACERS.replace_content, confirmed: replaceConfirmed };
  const cases = targets.flatMap(target => [1, 2, 3].flatMap(mask => Object.keys(writes).map(writer => ({ target, mask, writer }))));
  await eachCase(r, cases, async ({ target, mask, writer }) => {
    const pg = await newPage(r, `Empty paragraph state ${mask} ${writer}`, "## Section 0\n\nContext\n\n## Section 1\n\nContext\n");
    // The web app keeps an empty paragraph as a block, here after each Context with the section's background.
    const empties = await withStoredDoc(pg.id, (doc, Y) => {
      const blocks = doc.getMap("blocks"), contexts = [];
      let section;
      for (const b of noteBlocks(doc)) {
        if (b.get("prop:type") === "h2") section = Number(textOf(b).split(" ")[1]);
        else if (textOf(b) === "Context") contexts.push([section, b.get("sys:id")]);
      }
      return contexts.flatMap(([i, contextId]) => {
        const marked = mask & (1 << i), id = paragraphBlock(blocks, Y, "", marked ? { "prop:background": COLORS[i] } : {});
        const siblings = [...blocks.values()].find(b => b.get("sys:children")?.toArray().includes(contextId)).get("sys:children");
        siblings.insert(siblings.toArray().indexOf(contextId) + 1, [id]);
        return marked ? [{ id, section: i }] : [];
      });
    });
    r.assert(empties.length === (mask === 3 ? 2 : 1), `the empty paragraphs were not stored: ${JSON.stringify(empties)}`);
    const before = await bodyState(pg.id);
    const res = await writes[writer](r, pg.id, target), warnings = warningTexts(res.payload);
    const held = await withStoredDoc(pg.id, doc => {
      let section = null;
      return noteBlocks(doc).flatMap(b => {
        if (b.get("prop:type") === "h2") section = textOf(b).split(" ")[1];
        return b.has("prop:background") ? [{ id: b.get("sys:id"), section, type: b.get("prop:type"), text: textOf(b), background: b.get("prop:background") }] : [];
      });
    });
    r.output(`mask${mask} ${writer} ${target}`, { isError: res.isError, payload: res.payload, held });
    if (res.isError) {
      r.assert(same(await bodyState(pg.id), before), "the refused write changed the page");
      return;
    }
    const wrong = held.filter(h => h.text !== "" || h.type !== "text" || h.background !== COLORS[Number(h.section)]);
    r.assert(!wrong.length, `backgrounds sit on other blocks or sections: ${JSON.stringify(wrong)}`);
    const silent = empties.filter(e => !held.some(h => h.background === COLORS[e.section]) && !warnings.some(w => w.includes(e.id)));
    r.assert(!silent.length, `empty paragraphs ${JSON.stringify(silent)} lost their background with no warning naming them: ${JSON.stringify(warnings)}`);
  });
});

// Round 9: where the target Markdown has two readings the write refuses or names what it drops; where it has one,
// state stays on its own block; text that shows on another note background is always named.
const listBlock = (blocks, Y, text, kids = []) => paragraphBlock(blocks, Y, text, { "sys:flavour": "affine:list", "sys:children": Y.Array.from(kids), "prop:type": "bulleted", "prop:checked": false, "prop:collapsed": false });
// Each note block's ID by its text.
const textIds = id => withStoredDoc(id, doc => Object.fromEntries(noteBlocks(doc).map(b => [textOf(b), b.get("sys:id")])));

await run.check("W80-repeated-status-sections", "a \"Status / In progress\" section under Task A and under Task B, Task A's copy with a real discussion and a red background: reordering the tasks or deleting Task A through update_content, replace_content and legacy strict is refused naming the block and its ambiguous place with the page unchanged; with allow_deleting_content and user_confirmed replace_content warns native_state_dropped naming the block, and the state never lands under Task B", async r => {
  r.need(f.root, "root page");
  const tasks = order => `${order.map(t => `## Task ${t}\n\n### Status\n\nIn progress`).join("\n\n")}\n`;
  const targets = { reorder: tasks(["B", "A"]), delete: tasks(["B"]) };
  const discussed = name => discussedPage(r, name, tasks(["A", "B"]), (heading, b) => heading === "Task A" && textOf(b) === "In progress");
  const writes = { update_content: (id, md) => updateWhole(r, id, md), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), legacy: (id, md) => REPLACERS.legacy(r, id, md) };
  const cases = Object.keys(targets).flatMap(op => [...Object.keys(writes), "confirmed"].map(writer => ({ op, writer })));
  await eachCase(r, cases, async ({ op, writer }) => {
    const p = await discussed(`Repeated status ${op} ${writer}`), before = await pageState(p.id);
    if (writer !== "confirmed") {
      const res = await writes[writer](p.id, targets[op]);
      r.output(`${op}_${writer}`, { isError: res.isError, payload: res.payload });
      return refusedNaming(r, p.id, res, before, [p.blockId], /ambiguous/, `${writer} ${op}`);
    }
    const out = r.ok(await replaceConfirmed(r, p.id, targets[op]), `confirmed ${op}`), held = await discussionHolders(p);
    r.output(`${op}_confirmed`, { warnings: out.warnings, holders: held });
    r.assert(droppedNamed(out, p.blockId), `the confirmed ${op} gave no native_state_dropped warning naming ${p.blockId}: ${JSON.stringify(out.warnings)}`);
    r.assert(held.every(h => h.heading === "Task A"), `the confirmed ${op} put the state under ${JSON.stringify(held)}`);
  });
});

await run.check("W81-nested-list-note-background", "Alpha > Child A in a red note and Beta > Child B in a blue note rewritten as Beta > Child B, Alpha edited > Child A: legacy strict, replace_content and update_content refuse naming Child A's block and note background red, with the page and every note background unchanged", async r => {
  r.need(f.root, "root page");
  const target = "- Beta\n  - Child B\n- Alpha edited\n  - Child A\n";
  const writes = { legacy: (id, md) => REPLACERS.legacy(r, id, md), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), update_content: (id, md) => updateWhole(r, id, md) };
  await eachCase(r, Object.keys(writes), async writer => {
    const pg = await newPage(r, `Nested note backgrounds ${writer}`, "- Alpha\n  - Child A\n");
    const childA = await withStoredDoc(pg.id, (doc, Y) => {
      const blocks = doc.getMap("blocks");
      noteHolding(doc, "Alpha")?.set("prop:background", noteColor("red"));
      noteBlock(doc, Y, [listBlock(blocks, Y, "Beta", [listBlock(blocks, Y, "Child B")])], noteColor("blue"));
      return [...blocks.values()].find(b => textOf(b) === "Child A")?.get("sys:id") ?? null;
    });
    r.need(childA, "Child A");
    const before = await pageState(pg.id), shown = await shownNotes(pg.id);
    r.assert(shown["Child A"] === noteColor("red") && shown["Child B"] === noteColor("blue"), `the note backgrounds were not stored: ${JSON.stringify(shown)}`);
    const res = await writes[writer](pg.id, target);
    r.output(writer, { isError: res.isError, payload: res.payload, shown: await shownNotes(pg.id) });
    await refusedNaming(r, pg.id, res, before, [childA], /note background \S*red/, `${writer} rewrite`);
  });
});

await run.check("W82-similar-annotated-rewrites", "three similar unique paragraphs, each with its own comment, with the first and last swapped and both edited (legacy strict, replace_content, update_content): each comment stays on its own rewritten text, with no warning", async r => {
  r.need(f.root, "root page");
  const office = name => `Budget review for the ${name} office`;
  const target = [`${office("east")}, revised`, office("south"), `${office("north")}, revised`];
  const writes = { legacy: (id, md) => REPLACERS.legacy(r, id, md), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), update_content: (id, md) => updateWhole(r, id, md) };
  await eachCase(r, Object.keys(writes), async writer => {
    const pg = await newPage(r, `Similar rewrites ${writer}`, `${["north", "south", "east"].map(office).join("\n\n")}\n`);
    await withStoredDoc(pg.id, doc => {
      for (const b of noteBlocks(doc).filter(textOf)) b.get("prop:text").format(0, 6, { [`comment-${textOf(b).split(" ")[4]}`]: true });
    });
    const res = await writes[writer](pg.id, target.join("\n\n"));
    const after = await withStoredDoc(pg.id, doc => noteBlocks(doc).map(b => [textOf(b), [...new Set(commentsOn(b))]]));
    r.output(writer, { isError: res.isError, payload: res.payload, after });
    r.assert(!res.isError && res.payload?.lossy !== true && !warningTexts(res.payload).length, `the rewrite was refused, lossy or warned: ${JSON.stringify(res.payload).slice(0, 600)}`);
    r.assert(same(after, target.map(text => [text, [text.split(" ")[4]]])), `the comments sit on ${JSON.stringify(after)}`);
  });
});

await run.check("W83-identical-state-copy-deleted", "two list items with the same text, comment and red background, one deleted through update_content: the write proceeds with exactly one warning, native_state_dropped naming one of the two items, and the other keeps the comment and background", async r => {
  r.need(f.root, "root page");
  const pg = await newPage(r, "Identical annotated items", "Intro\n\n- Same item\n- Same item\n\nOutro\n");
  const ids = await withStoredDoc(pg.id, doc => noteBlocks(doc).filter(b => textOf(b) === "Same item").map(b => {
    b.get("prop:text").format(0, 4, { "comment-w83": true });
    b.set("prop:background", "red");
    return b.get("sys:id");
  }));
  r.assert(ids.length === 2, `the page holds ${ids.length} items`);
  const res = await updateWhole(r, pg.id, "Intro\n\n- Same item\n\nOutro");
  const warnings = warningTexts(res.payload);
  const left = await withStoredDoc(pg.id, doc => noteBlocks(doc).filter(b => textOf(b) === "Same item").map(b => ({ comments: commentsOn(b), background: b.get("prop:background") ?? null })));
  r.output("delete", { isError: res.isError, payload: res.payload, ids, left });
  r.assert(!res.isError, `update_content refused: ${JSON.stringify(res.payload).slice(0, 400)}`);
  r.assert(warnings.length === 1 && ids.some(id => droppedNamed(res.payload, id)), `expected one native_state_dropped warning naming an item, got ${JSON.stringify(warnings)}`);
  r.assert(same(left, [{ comments: ["w83"], background: "red" }]), `the remaining item holds ${JSON.stringify(left)}`);
});

await run.check("W84-repeated-table-rows", "a table whose row groups A and B each hold Context and Repeated rows, group A's Repeated row with a background and a commented cell, with the groups reordered (legacy strict, replace_content, update_content, replace_content confirmed): the write refuses with the page unchanged, or the row state stays on group A's Repeated row, or a native_state_dropped warning names the table; it never lands on group B's row", async r => {
  r.need(f.root, "root page");
  const groups = order => `| Name |\n| --- |\n${order.flatMap(g => [g, "Context", "Repeated"]).map(t => `| ${t} |`).join("\n")}\n`;
  // A table's row or column IDs in stored order, and the text of each row's first cell.
  const axis = (table, name) => [...table.keys()].filter(k => k.startsWith(`prop:${name}.`) && k.endsWith(name === "rows" ? ".rowId" : ".columnId"))
    .sort((a, b) => String(table.get(a.replace(/\.(rowId|columnId)$/, ".order"))).localeCompare(String(table.get(b.replace(/\.(rowId|columnId)$/, ".order"))))).map(k => table.get(k));
  const rowsOfTable = doc => {
    const table = [...doc.getMap("blocks").values()].find(b => b.get("sys:flavour") === "affine:table"), column = axis(table, "columns")[0];
    let group = null;
    return { table, rows: axis(table, "rows").map(row => {
      const text = table.get(`prop:cells.${row}:${column}.text`);
      if (/^[AB]$/.test(text?.toString() ?? "")) group = text.toString();
      return { row, text, group, background: table.get(`prop:rows.${row}.backgroundColor`) ?? null, comment: (text?.toDelta?.() ?? []).some(d => d.attributes?.["comment-w84"]) };
    }) };
  };
  const writes = { legacy: (id, md) => REPLACERS.legacy(r, id, md), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), update_content: (id, md) => updateWhole(r, id, md), confirmed: (id, md) => replaceConfirmed(r, id, md) };
  await eachCase(r, Object.keys(writes), async writer => {
    const pg = await newPage(r, `Repeated table rows ${writer}`, groups(["A", "B"]));
    const tableId = await withStoredDoc(pg.id, doc => {
      const { table, rows } = rowsOfTable(doc), target = rows.find(x => x.group === "A" && x.text?.toString() === "Repeated");
      if (!target) return null;
      table.set(`prop:rows.${target.row}.backgroundColor`, "red");
      target.text.format(0, 3, { "comment-w84": true });
      return table.get("sys:id");
    });
    r.need(tableId, "group A's Repeated row");
    const before = await pageState(pg.id);
    const res = await writes[writer](pg.id, groups(["B", "A"]));
    const held = await withStoredDoc(pg.id, doc => rowsOfTable(doc).rows.filter(x => x.background || x.comment).map(x => ({ text: x.text?.toString(), group: x.group, background: x.background, comment: x.comment })));
    r.output(writer, { isError: res.isError, payload: res.payload, held });
    if (res.isError) {
      r.assert(same(await pageState(pg.id), before), "the refused write changed the page");
      return;
    }
    r.assert(held.every(h => h.text === "Repeated" && h.group === "A"), `the row state sits on ${JSON.stringify(held)}`);
    if (!same(held, [{ text: "Repeated", group: "A", background: "red", comment: true }]))
      r.assert(droppedNamed(res.payload, tableId), `the row state changed to ${JSON.stringify(held)} with no native_state_dropped warning naming table ${tableId}: ${JSON.stringify(warningTexts(res.payload))}`);
  });
});

await run.check("W85-stateful-empty-paragraph-reorder", "a red empty paragraph in \"## Task A / Alpha / ## Task B / Beta\" with the tasks reordered through update_content: before Task B's heading the write is refused with the page unchanged; between Task A's heading and Alpha it is kept there with its background and no warning names it", async r => {
  r.need(f.root, "root page");
  const swapped = "## Task B\n\nBeta\n\n## Task A\n\nAlpha";
  await eachCase(r, ["before Task B", "after Task A"], async place => {
    const pg = await newPage(r, `Stateful empty ${place}`, "## Task A\n\nAlpha\n\n## Task B\n\nBeta\n");
    const emptyId = await withStoredDoc(pg.id, (doc, Y) => {
      const anchor = noteBlocks(doc).find(b => textOf(b) === (place === "after Task A" ? "Task A" : "Alpha"));
      const siblings = noteHolding(doc, textOf(anchor)).get("sys:children"), id = paragraphBlock(doc.getMap("blocks"), Y, "", { "prop:background": "red" });
      siblings.insert(siblings.toArray().indexOf(anchor.get("sys:id")) + 1, [id]);
      return id;
    });
    const before = await pageState(pg.id);
    const res = await updateWhole(r, pg.id, swapped);
    const body = await withStoredDoc(pg.id, doc => noteBlocks(doc).map(b => ({ text: textOf(b), background: b.get("prop:background") ?? null })));
    r.output(place, { isError: res.isError, payload: res.payload, body });
    if (place === "before Task B") {
      r.assert(res.isError, `update_content wrote the reorder: ${JSON.stringify(body)}`);
      r.assert(same(await pageState(pg.id), before), "the refused update_content changed the page");
      return;
    }
    r.assert(!res.isError, `update_content refused: ${JSON.stringify(res.payload).slice(0, 400)}`);
    r.assert(same(body, ["Task B", "Beta", "Task A", "", "Alpha"].map(text => ({ text, background: text === "" ? "red" : null }))), `the page body is ${JSON.stringify(body)}`);
    r.assert(!warningTexts(res.payload).some(w => w.includes(emptyId)), `a warning names the kept empty paragraph: ${JSON.stringify(warningTexts(res.payload))}`);
  });
});

await run.check("W86-note-background-moves-named", "A and B in a red note and C and D in a blue note rewritten as D A C B (legacy strict, legacy without strict, replace_content, update_content, replace_content confirmed): a refusal leaves the page unchanged and names the note background; a write names, in a native_state_dropped warning, every text that now shows on another note background", async r => {
  r.need(f.root, "root page");
  const rewritten = "D\n\nA\n\nC\n\nB\n";
  const writes = { legacy_strict: (id, md) => REPLACERS.legacy(r, id, md), legacy: (id, md) => REPLACERS.legacy(r, id, md, false), replace_content: (id, md) => REPLACERS.replace_content(r, id, md), update_content: (id, md) => updateWhole(r, id, md), confirmed: (id, md) => replaceConfirmed(r, id, md) };
  await eachCase(r, Object.keys(writes), async writer => {
    const pg = await twoNotesPage(r, `Note backgrounds D A C B ${writer}`);
    const before = await pageState(pg.id), shownBefore = await shownNotes(pg.id), idsBefore = await textIds(pg.id);
    const res = await writes[writer](pg.id, rewritten);
    const shownAfter = await shownNotes(pg.id), idsAfter = await textIds(pg.id), warnings = warningTexts(res.payload);
    r.output(writer, { isError: res.isError, payload: res.payload, shownBefore, shownAfter, idsBefore, idsAfter });
    if (res.isError) return refusedNaming(r, pg.id, res, before, Object.values(idsBefore), /note background/, writer);
    const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown;
    r.assert(markdown.trim() === rewritten.trim(), `the page is not D A C B:\n${markdown}`);
    const silent = ["A", "B", "C", "D"].filter(t => shownAfter[t] !== shownBefore[t])
      .filter(t => !warnings.some(w => /^native_state_dropped: .*note background/.test(w) && (w.includes(idsBefore[t]) || w.includes(idsAfter[t]))));
    r.assert(!silent.length, `${JSON.stringify(silent)} now show on another note background with no warning naming them: ${JSON.stringify(warnings)}`);
  });
});

// Round 10: copies that differ in any stored state, or that another page links to by block ID, never trade places
// silently; equal copies whose state differs only in stored key order, and one highlighted copy, take an append.
const PAGE_WRITERS = {
  legacy: (r, id, md) => REPLACERS.legacy(r, id, md),
  replace_content: (r, id, md) => REPLACERS.replace_content(r, id, md),
  update_content: (r, id, md) => updateWhole(r, id, md),
};
const tasksOf = (order, body) => `${order.map(t => `## Task ${t}\n\nContext\n\n${body}`).join("\n\n")}\n`;
const APPENDED = "A newly migrated item.";
// Each non-heading note block with its task heading, flavour, text deltas and the listed props, in page order.
const taskBlocks = (id, keys = []) => withStoredDoc(id, doc => {
  let task = null;
  return noteBlocks(doc).flatMap(b => (b.get("prop:type") === "h2" ? ((task = textOf(b)), []) : [{
    task, id: b.get("sys:id"), flavour: b.get("sys:flavour"), delta: b.get("prop:text")?.toDelta?.() ?? null,
    ...Object.fromEntries(keys.map(k => [k, b.get(k) ?? null])),
  }]));
});
// Sets props(i) on the i-th note block `pick` selects and returns their IDs.
const markCopies = (id, pick, props) => withStoredDoc(id, doc => noteBlocks(doc).filter(pick).map((b, i) => {
  for (const [key, value] of Object.entries(props(i))) b.set(key, value);
  return b.get("sys:id");
}));
async function uploaded(r, filename, contentType, bytes) {
  const upload = await r.tool("affine_create_file_upload", { filename, content_type: contentType }, SHAPES.create_file_upload);
  const posted = await postMultipart(upload, bytes, filename, contentType);
  r.assert(posted.status >= 200 && posted.status < 300, `multipart POST returned ${posted.status}`);
  return r.need(upload.suggested_markdown.match(FILE_REF)?.[0], `file:// ref in ${upload.suggested_markdown}`);
}
// Two copies of `body` under Task A and Task B that differ only in `key`, with equal red backgrounds or none, and
// the sections reordered: each writer refuses with the page unchanged, keeps each value in its own task, or names the loss.
async function differingCopies(r, label, body, flavour, key, values, extra = {}) {
  const cases = ["red", null].flatMap(background => Object.keys(PAGE_WRITERS).map(writer => ({ background, writer })));
  await eachCase(r, cases, async ({ background, writer }) => {
    const pg = await newPage(r, `${label} ${background ?? "plain"} ${writer}`, tasksOf(["A", "B"], body));
    const ids = await markCopies(pg.id, b => b.get("sys:flavour") === flavour, i => ({ ...extra, [key]: values[i], ...(background && { "prop:background": background }) }));
    r.assert(ids.length === 2, `the page holds ${ids.length} ${flavour} blocks`);
    const before = await pageState(pg.id);
    const res = await PAGE_WRITERS[writer](r, pg.id, tasksOf(["B", "A"], body));
    const held = (await taskBlocks(pg.id, [key, "prop:background"])).filter(b => b.flavour === flavour).map(b => ({ task: b.task, id: b.id, value: b[key], background: b["prop:background"] }));
    r.output(`${background ?? "plain"}_${writer}`, { isError: res.isError, payload: res.payload, ids, held });
    if (res.isError) {
      r.assert(same(await pageState(pg.id), before), `the refused ${writer} changed the page`);
      return;
    }
    const valuesIn = task => held.filter(h => h.task === task).map(h => h.value);
    if (same(valuesIn("Task A"), [values[0]]) && same(valuesIn("Task B"), [values[1]])) return;
    const named = warningTexts(res.payload).some(w => /^native_state_dropped: /.test(w) && (ids.some(id => w.includes(id)) || w.includes(key)));
    r.assert(named, `${writer} left ${key} as ${JSON.stringify(held)} with no native_state_dropped warning naming the loss: ${JSON.stringify(warningTexts(res.payload))}`);
  });
}

await run.check("W87-attachment-copies-keep-playback", "two copies of one MP4 under Task A and Task B, the inline player (embed true) on Task A's and the file card (embed false) on Task B's, with equal red backgrounds or none, sections reordered (legacy strict, replace_content, update_content): the write refuses with the page unchanged, keeps each playback choice in its own task, or warns native_state_dropped naming the loss; it never swaps them silently", async r => {
  r.need(f.root, "root page");
  const ref = await uploaded(r, "copies.mp4", "video/mp4", MP4);
  await differingCopies(r, "Attachment copies", `<file src="${ref}">clip.mp4</file>`, "affine:attachment", "prop:embed", [true, false], { "prop:type": "video/mp4", "prop:size": MP4.length });
});

await run.check("W88-image-copies-keep-width", "two copies of one PNG under Task A and Task B, width 200 on Task A's and 300 on Task B's, with equal red backgrounds or none, sections reordered (legacy strict, replace_content, update_content): the write refuses with the page unchanged, keeps each width in its own task, or warns native_state_dropped naming the loss; it never swaps them silently", async r => {
  r.need(f.root, "root page");
  const ref = await uploaded(r, "copies.png", "image/png", pngBytes());
  await differingCopies(r, "Image copies", `![Image](${ref})`, "affine:image", "prop:width", [200, 300]);
});

await run.check("W89-linked-copies-refuse-reorder", "two identical copies under Task A and Task B, of Repeated text or of one uploaded MP4 file, with equal red backgrounds or none, each linked by block ID from a second page, sections reordered (legacy strict, replace_content, update_content): the write is refused, and a full native readback of both pages is unchanged", async r => {
  r.need(f.root, "root page");
  const ref = await uploaded(r, "linked.mp4", "video/mp4", MP4);
  const kinds = {
    text: [REPEATED, b => textOf(b) === REPEATED],
    attachment: [`<file src="${ref}">clip.mp4</file>`, b => b.get("sys:flavour") === "affine:attachment"],
  };
  const cases = Object.keys(kinds).flatMap(kind => ["red", null].flatMap(background => Object.keys(PAGE_WRITERS).map(writer => ({ kind, background, writer }))));
  await eachCase(r, cases, async ({ kind, background, writer }) => {
    const [body, pick] = kinds[kind];
    const name = `Linked ${kind} copies ${background ?? "plain"} ${writer}`;
    const pg = await newPage(r, name, tasksOf(["A", "B"], body));
    const ids = await markCopies(pg.id, pick, () => (background ? { "prop:background": background } : {}));
    r.assert(ids.length === 2, `the page holds ${ids.length} copies`);
    const referrer = await newPage(r, `${name} links`, "Link for Task A\n\nLink for Task B\n");
    // The web app stores a block link as a LinkedPage reference whose params name the block.
    const links = await withStoredDoc(referrer.id, doc => noteBlocks(doc).filter(b => textOf(b).startsWith("Link for")).map((b, i) => {
      b.get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: pg.id, params: { blockIds: [ids[i]] } } });
      return ids[i];
    }));
    r.assert(same(links, ids), `the linking page links ${JSON.stringify(links)}`);
    const before = { page: await pageState(pg.id), referrer: await pageState(referrer.id) };
    const res = await PAGE_WRITERS[writer](r, pg.id, tasksOf(["B", "A"], body));
    const after = { page: await pageState(pg.id), referrer: await pageState(referrer.id) };
    r.output(`${kind}_${background ?? "plain"}_${writer}`, { isError: res.isError, payload: res.payload, ids, owners: (await taskBlocks(pg.id)).filter(b => ids.includes(b.id)).map(b => [b.id, b.task]) });
    r.assert(res.isError, `${writer} reordered copies another page links to: ${JSON.stringify(res.payload).slice(0, 400)}`);
    r.assert(same(after.page, before.page), "the refused write changed the page");
    r.assert(same(after.referrer, before.referrer), "the refused write changed the linking page");
  });
});

await run.check("W90-equal-state-key-order-append", "two Repeated text copies under Task A and Task B with Repeated bold and under one real discussion, stored as bold then comment on one and comment then bold on the other, then an appended paragraph (legacy strict, replace_content, update_content): the append succeeds with no warning, and both copies keep their task, ID and state", async r => {
  r.need(f.root, "root page");
  await eachCase(r, Object.keys(PAGE_WRITERS), async writer => {
    const pg = await newPage(r, `Equal state key order ${writer}`, tasksOf(["A", "B"], REPEATED));
    const { discussion_id: discussion } = await r.tool("affine_create_comment", { page_id: pg.id, markdown: "The same discussion selects the same text in both copies." }, SHAPES.create_comment, "create_comment");
    const comment = { [`comment-${discussion}`]: true }, bold = { bold: true };
    const ids = await withStoredDoc(pg.id, doc => noteBlocks(doc).filter(b => textOf(b) === REPEATED).map((b, i) => {
      for (const attributes of i ? [comment, bold] : [bold, comment]) b.get("prop:text").format(0, 8, attributes);
      return b.get("sys:id");
    }));
    const copies = async () => (await taskBlocks(pg.id)).filter(b => ids.includes(b.id)).map(({ task, id, delta }) => ({ task, id, delta }));
    const before = await copies();
    r.assert(ids.length === 2 && isDeepStrictEqual(before[0].delta, before[1].delta) && JSON.stringify(before[0].delta) !== JSON.stringify(before[1].delta), `the copies do not hold equal state in different key orders: ${JSON.stringify(before)}`);
    const source = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown, target = `${source.trim()}\n\n${APPENDED}\n`;
    const res = await PAGE_WRITERS[writer](r, pg.id, target);
    const after = await copies(), markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown;
    r.output(writer, { isError: res.isError, payload: res.payload, before, after, markdown });
    r.assert(!res.isError && res.payload?.lossy !== true && !warningTexts(res.payload).length, `the append was refused, lossy or warned: ${JSON.stringify(res.payload).slice(0, 600)}`);
    r.assert(markdown.trim() === target.trim(), `the page is not the source plus the appended paragraph:\n${markdown}`);
    r.assert(isDeepStrictEqual(after, before), `the copies changed from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
  });
});

await run.check("W91-append-after-highlighted-copy", "two Repeated text copies under Task A and Task B, Task B's with a red background, then an appended paragraph (legacy strict, replace_content, update_content): the append succeeds with no warning, and the background stays on Task B's copy with its ID", async r => {
  r.need(f.root, "root page");
  await eachCase(r, Object.keys(PAGE_WRITERS), async writer => {
    const pg = await newPage(r, `Append after highlighted copy ${writer}`, tasksOf(["A", "B"], REPEATED));
    const ids = await markCopies(pg.id, b => textOf(b) === REPEATED, i => (i ? { "prop:background": "red" } : {}));
    r.assert(ids.length === 2, `the page holds ${ids.length} copies`);
    const source = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown, target = `${source.trim()}\n\n${APPENDED}\n`;
    const res = await PAGE_WRITERS[writer](r, pg.id, target);
    const held = (await taskBlocks(pg.id, ["prop:background"])).filter(b => b["prop:background"]).map(b => ({ task: b.task, id: b.id, background: b["prop:background"] }));
    const markdown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown;
    r.output(writer, { isError: res.isError, payload: res.payload, ids, held, markdown });
    r.assert(!res.isError && res.payload?.lossy !== true && !warningTexts(res.payload).length, `the append was refused, lossy or warned: ${JSON.stringify(res.payload).slice(0, 600)}`);
    r.assert(markdown.trim() === target.trim(), `the page is not the source plus the appended paragraph:\n${markdown}`);
    r.assert(same(held, [{ task: "Task B", id: ids[1], background: "red" }]), `the background sits on ${JSON.stringify(held)}`);
  });
});

// Round 12: the old importer reads each contract block tag, page mention and native-block token as text.
await run.check("W92-legacy-replace-keeps-contract-blocks", "a page with a callout, a toggle, a column group, an uploaded file, an image, a labelled page mention, a web-app mention, an inline database and a linked-doc card, exported by affine_fetch: legacy replace_doc_with_markdown strict with that Markdown returns lossy false and no warnings with a full native readback unchanged; changing any one of the first seven constructs is written natively with lossy false, no warning and the changed export, and renaming the inline database or the card is refused with the page unchanged", async r => {
  r.need(f.root, "root page");
  const file = await uploaded(r, "w92.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n"));
  const image = await uploaded(r, "w92.png", "image/png", pngBytes());
  const target = await newPage(r, "W92 mentioned page", "Target\n");
  const body = [
    "Before",
    '<callout icon="💡" color="blue">Callout text.</callout>',
    "<details><summary>Toggle title</summary>\n\nToggle body.\n\n</details>",
    "<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>",
    `<file src="${file}">w92.pdf</file>`,
    `![Pic](${image})`,
    `See <mention-page url="${target.url}">Mentioned</mention-page> now`,
    "Web app mention here",
    "After draft",
  ];
  const pg = await newPage(r, "Legacy contract blocks", `${body.join("\n\n")}\n`);
  await r.tool("affine_create_database", { parent: { page_id: pg.id }, title: "W92 tasks", is_inline: true, properties: { Name: { type: "title" } } }, SHAPES.create_database);
  // The web app stores a mention with no label, and a linked-doc card, which no contract Markdown writes.
  const { attach, newBlock } = await repoModule("dist/affine/contractSession.js");
  await withStoredDoc(pg.id, doc => {
    const blocks = doc.getMap("blocks"), after = noteBlocks(doc).find(b => textOf(b) === "After draft");
    noteBlocks(doc).find(b => textOf(b) === "Web app mention here").get("prop:text").insert(16, " ", { reference: { type: "LinkedPage", pageId: target.id } });
    const note = [...blocks.values()].find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().includes(after.get("sys:id")));
    attach(blocks, note, newBlock("affine:embed-linked-doc", { pageId: target.id, style: "horizontal" }));
  });
  // A contract write measures the note the database and card grew, as every page write does, before the snapshot.
  await r.tool("affine_update_page", { page_id: pg.id, command: "update_content", content_updates: [{ old_str: "After draft", new_str: "After" }] }, undefined, "settle layout");
  const source = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown;
  // Each construct and a change to it. The contract writers write the change; an inline database and a card have
  // no Markdown form to rename.
  const fixed = new Set(["database", "linked-doc card"]);
  const changes = {
    callout: ['color="blue"', 'color="red"'],
    toggle: ["Toggle title", "Toggle renamed"],
    columns: ["\nLeft\n", "\nLeft changed\n"],
    file: ["w92.pdf</file>", "renamed.pdf</file>"],
    image: ["![Pic]", "![Renamed]"],
    mention: [">Mentioned<", ">Renamed<"],
    "web app mention": [">W92 mentioned page<", ">Renamed<"],
    database: [">W92 tasks<", ">Renamed<"],
    "linked-doc card": ['title="W92 mentioned page"', 'title="Renamed"'],
  };
  for (const [name, [from]] of Object.entries(changes)) r.assert(source.includes(from), `the export holds no ${name} (${from}):\n${source}`);
  const before = await pageState(pg.id);
  const identical = await REPLACERS.legacy(r, pg.id, source);
  r.output("identical", { markdown: source, isError: identical.isError, payload: identical.payload });
  r.assert(!identical.isError && identical.payload?.lossy === false && !warningTexts(identical.payload).length, `the identical strict replace was refused, lossy or warned: ${JSON.stringify(identical.payload).slice(0, 800)}`);
  r.assert(same(await pageState(pg.id), before), "the identical replace changed the stored page");
  const failed = [];
  for (const [name, [from, to]] of Object.entries(changes)) {
    const changed = source.replace(from, to), state = await pageState(pg.id);
    const res = await REPLACERS.legacy(r, pg.id, changed);
    const shown = (await r.tool("affine_fetch", { id: pg.id }, SHAPES.fetch_page, "fetch")).markdown;
    r.output(`changed_${name.replaceAll(" ", "_")}`, { isError: res.isError, payload: res.payload, markdown: shown });
    if (fixed.has(name) ? !res.isError || !same(await pageState(pg.id), state) : res.isError || res.payload?.lossy !== false || warningTexts(res.payload).length || shown !== changed)
      failed.push(`${name}: ${JSON.stringify(res.payload).slice(0, 400)}\n${shown}`);
  }
  r.assert(!failed.length, `a changed construct was not written natively, or a renamed database or card was not refused:\n${failed.join("\n")}`);
});

// Round 13: the old importer wrote each contract construct in new blocks as text with lossy false, and bolded table
// header cells, so an identical replace of a migrated table changed its formatting.
await run.check("W93-legacy-import-reports-constructs-keeps-table-marks", "a migrated table page: legacy replace_doc_with_markdown strict with its affine_fetch export returns lossy false and no warnings with every cell delta and the export unchanged, and a legacy-created table exports as written; a migrated page's export holding a callout, a toggle, a column group, an uploaded file, an image, a page mention, an inline database and a linked-doc card: legacy append_markdown and create_doc_from_markdown refuse it under either strict setting with nothing written, since only a page block can stand for the database and the card, and without those two each writes the rest natively with lossy false and the page showing the Markdown written", async r => {
  r.need(f.root, "root page");
  const fetched = async id => (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, "fetch")).markdown;
  const tableMarkdown = "| Name | **Owner** |\n| --- | --- |\n| Plan | *Ana* |";
  const table = await newPage(r, "W93 table", `Before\n\n${tableMarkdown}\n\nAfter\n`);
  const tableSource = await fetched(table.id), tableBefore = await pageState(table.id);
  const identical = await REPLACERS.legacy(r, table.id, tableSource);
  const tableAfter = await fetched(table.id);
  r.output("table_replace", { source: tableSource, after: tableAfter, isError: identical.isError, payload: identical.payload });
  r.assert(!identical.isError && identical.payload?.lossy === false && !warningTexts(identical.payload).length, `the identical strict table replace was refused, lossy or warned: ${JSON.stringify(identical.payload).slice(0, 600)}`);
  r.assert(same(await pageState(table.id), tableBefore), "the identical replace changed a stored cell delta or other state");
  r.assert(tableAfter === tableSource, `the table export changed:\n${tableAfter}`);
  const createdTable = await r.call("create_doc_from_markdown", { title: "W93 legacy table", markdown: `${tableMarkdown}\n`, strict: true });
  r.assert(!createdTable.isError && createdTable.payload?.lossy === false, `the strict legacy table create was refused or lossy: ${JSON.stringify(createdTable.payload).slice(0, 400)}`);
  const createdExport = await fetched(createdTable.payload.docId);
  r.output("legacy_table_create", { markdown: createdExport });
  r.assert(createdExport.trim() === tableMarkdown, `the legacy-created table exports as:\n${createdExport}`);

  const file = await uploaded(r, "w93.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n"));
  const image = await uploaded(r, "w93.png", "image/png", pngBytes());
  const mentioned = await newPage(r, "W93 mentioned page", "Target\n");
  const body = [
    "Before",
    '<callout icon="💡" color="blue">Callout text.</callout>',
    "<details><summary>Toggle title</summary>\n\nToggle body.\n\n</details>",
    "<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>",
    `<file src="${file}">w93.pdf</file>`,
    `![Pic](${image})`,
    `See <mention-page url="${mentioned.url}">Mentioned</mention-page> now`,
    "After",
  ];
  const pg = await newPage(r, "W93 contract blocks", `${body.join("\n\n")}\n`);
  await r.tool("affine_create_database", { parent: { page_id: pg.id }, title: "W93 tasks", is_inline: true, properties: { Name: { type: "title" } } }, SHAPES.create_database);
  const { attach, newBlock } = await repoModule("dist/affine/contractSession.js");
  await withStoredDoc(pg.id, doc => {
    const blocks = doc.getMap("blocks"), after = noteBlocks(doc).find(b => textOf(b) === "After");
    const note = [...blocks.values()].find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().includes(after.get("sys:id")));
    attach(blocks, note, newBlock("affine:embed-linked-doc", { pageId: mentioned.id, style: "horizontal" }));
  });
  const source = await fetched(pg.id);
  for (const q of ["<callout", "<details><summary>Toggle title", "<columns><column>", "<file src=", "![Pic]", "<mention-page", "<database", "unsupported: flavour=affine:embed-linked-doc"])
    r.assert(source.includes(q), `the export holds no ${q}:\n${source}`);
  const target = await newPage(r, "W93 append target", "Start\n");
  const targetBefore = await pageState(target.id);
  const title = `W93 refused create ${Date.now()}`;
  const titled = () => withStoredDoc(workspaceId, doc => doc.getMap("meta").get("pages").toArray().filter(p => p.get("title") === title).length);
  for (const strict of [true, false]) {
    const appended = await r.call("append_markdown", { docId: target.id, markdown: source, ...(strict && { strict }) });
    const created = await r.call("create_doc_from_markdown", { title, markdown: source, ...(strict && { strict }) });
    r.output(`refused_${strict}`, { append: appended.payload, create: created.payload });
    for (const [tool, res] of [["append_markdown", appended], ["create_doc_from_markdown", created]])
      r.assert(res.isError, `${tool} strict ${strict} wrote a database or card token into new blocks: ${JSON.stringify(res.payload).slice(0, 600)}`);
    r.assert(same(await pageState(target.id), targetBefore), "the refused append changed the page");
    r.assert((await titled()) === 0, "the refused create made a page");
  }
  // Without the database and the card, the contract writers build every construct anew.
  const writable = source.split("\n\n").filter(part => !/^(<database|<!-- unsupported)/.test(part)).join("\n\n");
  const shownBefore = await fetched(target.id);
  const appended = await r.call("append_markdown", { docId: target.id, markdown: writable, strict: true });
  const created = await r.call("create_doc_from_markdown", { title: `${title} written`, markdown: writable, strict: true });
  const shown = { append_markdown: await fetched(target.id), create_doc_from_markdown: created.isError ? "" : await fetched(created.payload.docId) };
  r.output("written", { markdown: writable, append: appended.payload, create: created.payload, shown });
  for (const [tool, res, expected] of [["append_markdown", appended, `${shownBefore}\n\n${writable}`], ["create_doc_from_markdown", created, writable]]) {
    const lost = warningTexts(res.payload).filter(w => !w.startsWith("Column group"));
    r.assert(!res.isError && res.payload?.lossy === false && !lost.length, `strict ${tool} was refused, lossy or warned: ${JSON.stringify(res.payload).slice(0, 600)}`);
    r.assert(shown[tool].trimEnd() === expected.trimEnd(), `${tool} shows:\n${shown[tool]}\nnot:\n${expected}`);
  }
});

// Round 14: a toggle, file or image inside a list item exported as if it followed the list, so a replace moved it out
// and recreated it; run matching merged one callout's paragraphs into another's; and prose starting with a tag-like
// word was refused as an unclosed block tag.
await run.check("W94-nested-blocks-paragraph-boundaries-tag-prose", "a native list item holding a toggle with a body, an uploaded file and an image: its export indents them under the item, and legacy replace_doc_with_markdown with and without strict, replace_content and update_content of that export, unchanged or with the paragraph before edited, return no warnings and keep every block ID, flavour and parent; two callouts and two toggles, one with First Second in one paragraph and one with First and Second in two: an identical strict legacy replace keeps the full native readback and export; five prose lines starting with <file>, <details>, <columns>, <database> or <callout>: strict legacy replace_doc_with_markdown, append_markdown and create_doc_from_markdown write them with lossy false and no warnings, and replace_content writes the same paragraph", async r => {
  r.need(f.root, "root page");
  const fetched = async id => (await r.tool("affine_fetch", { id }, SHAPES.fetch_page, "fetch")).markdown;
  // Every block's ID, flavour and children: a moved or recreated block changes it.
  const tree = id => withStoredDoc(id, doc => [...doc.getMap("blocks").entries()].map(([key, b]) => [key, b.get("sys:flavour"), b.get("sys:children")?.toArray() ?? []]).sort(([a], [b]) => a.localeCompare(b)));
  const file = await uploaded(r, "w94.pdf", "application/pdf", Buffer.from("%PDF-1.4\n%%EOF\n"));
  const image = await uploaded(r, "w94.png", "image/png", pngBytes());
  const writers = {
    legacy_strict: (id, source, md) => REPLACERS.legacy(r, id, md),
    legacy: (id, source, md) => REPLACERS.legacy(r, id, md, false),
    replace_content: (id, source, md) => REPLACERS.replace_content(r, id, md),
    update_content: (id, source, md) => r.call("affine_update_page", { page_id: id, command: "update_content", content_updates: [{ old_str: source, new_str: md }] }),
  };
  const failed = [];
  for (const [writer, write] of Object.entries(writers))
    for (const edit of [false, true]) {
      const pg = await newPage(r, `W94 nested ${writer} ${edit}`, `Before\n\n- Parent\n\n<details><summary>Toggle title</summary>\n\nToggle body.\n\n</details>\n\n<file src="${file}">w94.pdf</file>\n\n![Pic](${image})\n\nAfter\n`);
      // The web app keeps a block inside a list item as one of the item's children.
      await withStoredDoc(pg.id, doc => {
        const blocks = doc.getMap("blocks"), parent = noteBlocks(doc).find(b => textOf(b) === "Parent");
        const note = [...blocks.values()].find(b => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().includes(parent.get("sys:id")));
        const kids = note.get("sys:children"), at = kids.toArray().indexOf(parent.get("sys:id")) + 1, moved = kids.toArray().slice(at, at + 3);
        kids.delete(at, 3);
        parent.get("sys:children").push(moved);
      });
      const source = await fetched(pg.id), target = edit ? source.replace("Before", "Before edited") : source, before = await tree(pg.id);
      const res = await write(pg.id, source, target);
      const after = await tree(pg.id), shown = await fetched(pg.id);
      r.output(`nested_${writer}_${edit}`, { source, isError: res.isError, payload: res.payload, shown });
      if (!/- Parent\n\n  <details><summary>Toggle title<\/summary>\n\n  Toggle body\.\n\n  <\/details>\n\n  <file src=/.test(source)) failed.push(`${writer}: the export does not indent the nested blocks:\n${source}`);
      if (res.isError || res.payload?.lossy === true || warningTexts(res.payload).length) failed.push(`${writer} ${edit}: ${JSON.stringify(res.payload).slice(0, 400)}`);
      if (!same(after, before)) failed.push(`${writer} ${edit}: a block moved or was recreated`);
      if (shown !== target) failed.push(`${writer} ${edit}: the export is\n${shown}`);
    }
  for (const tag of ["callout", "toggle"]) {
    const wrap = body => (tag === "callout" ? `<callout icon="💡" color="grey">${body}</callout>` : `<details><summary>Title</summary>${body}</details>`);
    const pg = await newPage(r, `W94 paragraphs ${tag}`, `Before\n\n${wrap("\n\nFirst Second\n\n")}\n\n${wrap("\n\nFirst\n\nSecond\n\n")}\n\nAfter\n`);
    const source = await fetched(pg.id), before = await pageState(pg.id);
    const res = await REPLACERS.legacy(r, pg.id, source);
    r.output(`paragraphs_${tag}`, { source, isError: res.isError, payload: res.payload });
    if (res.isError || res.payload?.lossy !== false || warningTexts(res.payload).length) failed.push(`${tag} paragraphs: ${JSON.stringify(res.payload).slice(0, 400)}`);
    if (!same(await pageState(pg.id), before) || (await fetched(pg.id)) !== source) failed.push(`${tag} paragraphs: the replace merged or recreated a paragraph`);
  }
  for (const line of ["<file> is the placeholder for a filename.", "<details> describes the response field in our API.", "<columns> is the placeholder for the CSV headings.", "<database> is the placeholder for the database name.", "<callout> is an example token in this document."]) {
    const markdown = `Before\n\n${line}\n\nAfter\n`;
    const legacyPage = await newPage(r, "W94 prose legacy", "Initial text.\n"), contractPage = await newPage(r, "W94 prose contract", "Initial text.\n");
    const results = {
      replace_doc_with_markdown: await REPLACERS.legacy(r, legacyPage.id, markdown),
      append_markdown: await r.call("append_markdown", { docId: legacyPage.id, markdown, strict: true }),
      create_doc_from_markdown: await r.call("create_doc_from_markdown", { title: "W94 prose", markdown, strict: true }),
      replace_content: await REPLACERS.replace_content(r, contractPage.id, markdown),
    };
    r.output(`prose_${line.slice(1, line.indexOf(">"))}`, Object.fromEntries(Object.entries(results).map(([tool, res]) => [tool, res.payload])));
    for (const [tool, res] of Object.entries(results))
      if (res.isError || res.payload?.lossy === true || warningTexts(res.payload).length) failed.push(`${line} ${tool}: ${JSON.stringify(res.payload).slice(0, 400)}`);
    const texts = id => withStoredDoc(id, doc => noteBlocks(doc).map(b => [b.get("sys:flavour"), textOf(b)]));
    const contractTexts = await texts(contractPage.id);
    if (!same(contractTexts, [["affine:paragraph", "Before"], ["affine:paragraph", line], ["affine:paragraph", "After"]])) failed.push(`${line}: replace_content wrote ${JSON.stringify(contractTexts)}`);
    if (!same((await texts(legacyPage.id)).slice(0, 3), contractTexts)) failed.push(`${line}: the legacy replace differs from replace_content`);
  }
  r.assert(!failed.length, failed.join("\n"));
});

await run.check("S03-batch-join-protocol1-and-p2-fail-closed", "on AFFiNE 0.27.5, protocol 1 space:join-batch writes (page, database, linked row, PNG upload) read back cleanly on a fresh server, while AFFINE_WS_PROTOCOL_VERSION=2 with AFFINE_WS_PROTOCOL_2_WRITES=true fails closed with sync_protocol_unsupported and creates no page", async r => {
  const info = await (await fetch(`${config.baseUrl}/info`, { signal: AbortSignal.timeout(5000) })).json();
  r.output("server_info", { compatibility: info.compatibility, type: info.type, flavor: info.flavor });

  // Protocol 2 writes must fail closed on stable 0.27.5 and leave the workspace untouched.
  const p2Title = `S03-p2-must-not-exist-${Date.now()}`;
  const p2Server = await startServer({
    label: "s03-p2-fail-closed",
    workspaceId,
    extraEnv: { AFFINE_WS_PROTOCOL_VERSION: "2", AFFINE_WS_PROTOCOL_2_WRITES: "true" },
  });
  let p2Create;
  try {
    p2Create = await p2Server.call("affine_create_pages", {
      parent: { workspace_id: workspaceId },
      pages: [page(p2Title, "Should fail closed.\n")],
    });
  } finally {
    await p2Server.close();
  }
  r.output("protocol2_create", { isError: p2Create.isError, payload: p2Create.payload });
  r.assert(p2Create.isError, `expected protocol 2 write to fail closed, got ${JSON.stringify(p2Create.payload)}`);
  const p2Text = JSON.stringify(p2Create.payload ?? {});
  r.assert(/sync_protocol_unsupported|Protocol 2 is read-only/i.test(p2Text), `expected sync_protocol_unsupported, got ${p2Text}`);
  const afterP2Search = await r.tool("affine_search", { query: p2Title }, undefined, "verify p2 wrote no page");
  r.assert((afterP2Search.results ?? []).length === 0, `protocol 2 refusal still created a page: ${JSON.stringify(afterP2Search.results)}`);

  // Synthetic protocol 1 write: page, inline DB, linked row, PNG upload, read back from a fresh server.
  const marker = `S03-synthetic-${Date.now()}`;
  const host = (await r.tool("affine_create_pages", {
    parent: { workspace_id: workspaceId },
    pages: [page(marker, "Synthetic 0.27.5 batch protocol 1 write proof.\n")],
  }, SHAPES.create_pages, "create synthetic page")).pages[0];
  const db = await r.tool("affine_create_database", {
    parent: { page_id: host.id },
    title: `${marker} DB`,
    is_inline: true,
    properties: { Name: { type: "title" }, Status: { type: "select", options: [{ name: "Ready", color: "green" }] } },
  }, SHAPES.create_database, "create synthetic db");
  const row = (await r.tool("affine_create_pages", {
    parent: { data_source_id: db.data_source_id },
    pages: [{
      properties: { Name: writeValue("title", `${marker} row`), Status: writeValue("select", "Ready") },
      content_markdown: "Synthetic row body.\n",
    }],
  }, SHAPES.create_pages, "create synthetic linked row")).pages[0];
  // Build distinct valid PNG bytes (unique tEXt chunk before IEND) so S03 never reuses a blob key embedded by W92-W94.
  const basePng = pngBytes();
  const textPayload = Buffer.from(`s03\0${marker}`, "utf8");
  const chunkType = Buffer.from("tEXt", "ascii");
  const crcInput = Buffer.concat([chunkType, textPayload]);
  let crc = 0xffffffff;
  for (const byte of crcInput) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const chunkLen = Buffer.alloc(4);
  chunkLen.writeUInt32BE(textPayload.length, 0);
  const chunkCrc = Buffer.alloc(4);
  chunkCrc.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  const png = Buffer.concat([basePng.subarray(0, basePng.length - 12), chunkLen, crcInput, chunkCrc, basePng.subarray(basePng.length - 12)]);

  const upload = await r.tool("affine_create_file_upload", { filename: "s03-proof.png", content_type: "image/png" }, undefined, "create synthetic upload");
  const upRes = await postMultipart(upload, png, "s03-proof.png", "image/png");
  r.assert(upRes.status >= 200 && upRes.status < 300, `synthetic PNG upload returned ${upRes.status}`);
  const attach = await r.tool("affine_create_attachment", { file_upload_id: upload.file_upload_id }, undefined, "attach synthetic upload");
  const fileRef = attach.suggested_markdown.match(/\((file:\/\/[^)]+)\)/)?.[1];
  r.assert(fileRef, `missing file:// ref in ${attach.suggested_markdown}`);
  const beforeEmbedUrls = await r.tool("affine_get_file_download_urls", { references: [fileRef] }, SHAPES.get_file_download_urls, "download url before embed");
  r.output("download_urls_before_embed", beforeEmbedUrls);
  r.assert(beforeEmbedUrls.files.length === 0 && beforeEmbedUrls.unresolved.includes(fileRef), `unattached blob on 0.27.5 must stay unresolved: ${JSON.stringify(beforeEmbedUrls)}`);
  await r.tool("affine_update_page", {
    page_id: row.id,
    command: "insert_content_after",
    selection: "Synthetic row body.",
    new_str: `\n\n${attach.suggested_markdown}`,
  }, undefined, "embed synthetic PNG on row");

  const reader = await startServer({ label: "s03-fresh-readback", workspaceId });
  try {
    const readHost = await reader.call("affine_fetch", { id: host.id });
    const readQuery = await reader.call("affine_query_data_source", { data_source_id: db.data_source_id });
    const readRow = await reader.call("affine_fetch", { id: row.id });
    const readFile = await reader.call("affine_get_file_content", { file_ref: fileRef });
    const readUrls = await reader.call("affine_get_file_download_urls", { references: [fileRef] });
    const resolvedUrl = readUrls.payload?.files?.find((x) => x.reference === fileRef)?.url ?? null;
    r.output("fresh_readback", {
      hostTitle: readHost.payload?.title,
      rowCount: readQuery.payload?.results?.length,
      rowStatus: readQuery.payload?.results?.[0]?.properties?.Status?.select?.name,
      rowHasFileRef: readRow.payload?.markdown?.includes(fileRef),
      fileBytesMatch: readFile.payload?.content === png.toString("base64"),
      resolvedDownloadUrl: resolvedUrl,
    });
    r.assert(!readHost.isError && readHost.payload?.title === marker, "fresh server did not read synthetic host page");
    r.assert(!readQuery.isError && readQuery.payload?.results?.length === 1, "fresh server did not read synthetic database row");
    r.assert(readQuery.payload.results[0].properties?.Status?.select?.name === "Ready", "synthetic row select property mismatch");
    r.assert(!readRow.isError && readRow.payload?.markdown?.includes(fileRef), "fresh server did not read embedded PNG on row");
    r.assert(!readFile.isError && readFile.payload?.content === png.toString("base64"), "synthetic PNG bytes did not round-trip identically");
    r.assert(!readUrls.isError && typeof resolvedUrl === "string" && resolvedUrl.includes("/blobs/v1/") && resolvedUrl.includes(`docId=${encodeURIComponent(row.id)}`), `expected usable v1 download url for row ${row.id}, got ${JSON.stringify(readUrls.payload)}`);
  } finally {
    await reader.close();
  }
});

// The UI script opens these two databases and compares the DOM with this expected state.
if (f.source && f.legacy) {
  const optionTags = Object.fromEntries(optionProps.map(p => [p.name, p.options.map(o => ({ name: o.name, notion: o.color, tag: AFFINE_TAG[o.color] }))]));
  const idsFile = path.join(process.env.RECEIPTS_DIR ? path.resolve(process.env.RECEIPTS_DIR) : tmpdir(), "notion-migration-ids.json");
  writeFileSync(idsFile, `${JSON.stringify({
    workspace_id: workspaceId,
    databases: [
      { label: "migrated", doc_id: f.sourceHost.id, block_id: f.source.data_source_id.split(":")[1], view_name: VIEW_EDIT.name, columns: editedOrder, hidden: VIEW_EDIT.hidden, title_column: "Name", row_title: sourceRow.Name, row_values: sourceRow, options: optionTags },
      { label: "repaired", doc_id: f.legacy.docId, block_id: f.legacy.databaseBlockId, view_name: fixture.view.name, columns: names, hidden: [], title_column: "Name", row_title: sourceRow.Name, row_values: sourceRow, options: optionTags },
    ],
  }, null, 2)}\n`);
  console.log(`ids ${idsFile}`);
}

process.exit(await run.finish({ workspaceId }));
