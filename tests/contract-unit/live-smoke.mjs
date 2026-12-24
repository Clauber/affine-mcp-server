import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import * as Y from "yjs";
import { loginWithPassword } from "../../dist/auth.js";
import { GraphQLClient } from "../../dist/graphqlClient.js";
import { ContractSession } from "../../dist/affine/contractSession.js";
const root = path.resolve(import.meta.dirname, "../..");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist/index.js")],
  cwd: root,
  env: {
    ...process.env,
    AFFINE_BASE_URL: process.env.AFFINE_BASE_URL ?? "http://localhost:3412",
    AFFINE_EMAIL: process.env.AFFINE_ADMIN_EMAIL ?? process.env.AFFINE_EMAIL,
    AFFINE_PASSWORD: process.env.AFFINE_ADMIN_PASSWORD ?? process.env.AFFINE_PASSWORD,
    AFFINE_LOGIN_AT_START: "sync",
    XDG_CONFIG_HOME: path.join(root, ".test-tmp", `contract-smoke-${randomUUID()}`),
  },
  stderr: "pipe",
});
let log = "";
transport.stderr.on("data", (data) => {
  log += String(data);
});
const client = new Client({ name: "contract-live-smoke", version: "1" });
let workspace_id;
const seen = new Set();
async function call(name, args = {}) {
  const r = await client.callTool(
    { name, arguments: { ...(workspace_id ? { workspace_id } : {}), ...args } },
    undefined,
    // A shared server with hundreds of workspaces lists teams slowly, as tests/contract/harness.mjs allows.
    { timeout: Number(process.env.MCP_TOOL_TIMEOUT_MS || 60000) },
  );
  const payload = r.structuredContent ?? JSON.parse(r.content[0].text);
  assert.ok(!r.isError, `${name}: ${JSON.stringify(payload)}\n${log.slice(-2000)}`);
  seen.add(name);
  console.log(JSON.stringify({ tool: name, keys: Object.keys(payload), ok: true }));
  return payload;
}
try {
  await client.connect(transport);
  const workspace = await call("create_workspace", { name: `AEK-412 implementation smoke ${randomUUID()}` });
  workspace_id = workspace.id;
  await call("affine_get_self");
  await call("affine_get_users");
  await call("create_collection", { workspaceId: workspace_id, name: "Smoke collection" });
  const teams = [];
  let teamCursor;
  do {
    const page = await call("affine_get_teams", {
      page_size: 100,
      ...(teamCursor ? { start_cursor: teamCursor } : {}),
    });
    teams.push(...page.results);
    teamCursor = page.has_more ? page.next_cursor : undefined;
  } while (teamCursor);
  assert.ok(teams.some((team) => team.name === "Smoke collection"));
  const {
    pages: [hub],
  } = await call("affine_create_pages", {
    parent: { workspace_id },
    pages: [
      {
        properties: { title: { title: [{ text: { content: "Client Brain" } }] } },
        content_markdown: '# Client Info\n\n<callout icon="💡" color="blue">Notes</callout>\n',
      },
    ],
  });
  const db = await call("affine_create_database", {
    parent: { page_id: hub.id },
    title: "Research",
    is_inline: true,
    properties: { Name: { type: "title" }, Status: { type: "status", options: [{ name: "Open" }, { name: "Done" }] } },
  });
  const {
    pages: [row],
  } = await call("affine_create_pages", {
    parent: { data_source_id: db.data_source_id },
    pages: [
      {
        properties: { Name: { title: [{ text: { content: "Sales Call" } }] }, Status: { status: { name: "Open" } } },
        content_markdown: "## Context\n\nCall notes.",
      },
    ],
  });
  await call("affine_search", { query: "Client Brain" });
  await call("affine_get_block_children", { block_id: hub.id });
  await call("affine_fetch", { id: row.id });
  await call("affine_fetch", { id: db.database_id });
  await call("affine_get_page_property", { page_id: row.id, name: "Name" });
  await call("affine_update_page", {
    page_id: row.id,
    command: "update_content",
    content_updates: [{ old_str: "Call notes", new_str: "Verified notes" }],
  });
  await call("affine_append_blocks", {
    block_id: row.id,
    children: [{ type: "paragraph", paragraph: { rich_text: [{ text: { content: "Appended." } }] } }],
  });
  await call("affine_update_data_source", {
    data_source_id: db.data_source_id,
    add_properties: { Rank: { type: "number" } },
  });
  await call("affine_query_data_source", { data_source_id: db.data_source_id });
  const view = await call("affine_create_view", {
    database_id: db.database_id,
    data_source_id: db.data_source_id,
    name: "Open",
    type: "table",
    filter: { property: "Status", status: { equals: "Open" } },
  });
  await call("affine_list_views", { database_id: db.database_id });
  await call("affine_fetch_view", { view_id: view.view_id });
  await call("affine_update_view", { view_id: view.view_id, name: "In Progress" });
  const upload = await call("affine_create_file_upload", { filename: "tiny.png", content_type: "image/png" });
  const form = new FormData();
  form.append(
    upload.form_field,
    new Blob(
      [
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      ],
      { type: "image/png" },
    ),
    "tiny.png",
  );
  const posted = await fetch(upload.upload_url, { method: "POST", body: form, headers: upload.headers });
  assert.ok(posted.ok, `upload HTTP ${posted.status}: ${await posted.text()}`);
  const attachment = await call("affine_create_attachment", { text_content: "Evidence", filename: "evidence.txt" });
  const ref = attachment.suggested_markdown.match(/file:\/\/[^)]+/)[0];
  await call("affine_get_file_content", { file_ref: ref });
  await call("affine_get_file_download_urls", { references: [ref] });
  const roundtripMarkdown = [
    "# H1",
    "## H2",
    "### H3",
    "- bullet\n  - nested",
    "1. first\n2. second",
    "- [ ] open\n- [x] done",
    "<details><summary>Toggle</summary>\n\nBody\n\n</details>",
    '<callout icon="💡" color="blue">Callout</callout>',
    "---",
    "<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>",
    "| A | B |\n| --- | --- |\n| 1 | 2 |",
    "\x60\x60\x60ts\nconst x = 1;\n\x60\x60\x60",
    "> Quote",
    upload.suggested_markdown,
    '<file src="' + ref + '">evidence.txt</file>',
    '<mention-page url="' + hub.url + '">Client Brain</mention-page>',
  ].join("\n\n");
  const {
    pages: [roundtrip],
  } = await call("affine_create_pages", {
    parent: { workspace_id },
    pages: [{ properties: { title: "Uncached renderer" }, content_markdown: roundtripMarkdown }],
  });
  await call("append_block", {
    workspaceId: workspace_id,
    docId: roundtrip.id,
    type: "paragraph",
    text: "Added outside the contract.",
  });
  const rendered = await call("affine_fetch", { id: roundtrip.id });
  assert.equal(rendered.markdown, roundtripMarkdown + "\n\nAdded outside the contract.");
  console.log(JSON.stringify({ ok: true, check: "uncached-markdown-after-legacy-append", page_id: roundtrip.id }));
  const comment = await call("affine_create_comment", { page_id: row.id, markdown: "Reviewed." });
  await call("affine_create_comment", { discussion_id: comment.discussion_id, markdown: "Reply." });
  await call("affine_get_comments", { page_id: row.id });
  await call("affine_list_page_backlinks", { page_id: row.id });
  const task = await call("affine_duplicate_page", { page_id: row.id });
  let duplicateId;
  for (let i = 0; i < 30; i++) {
    const state = await call("affine_get_async_task", { task_id: task.async_task.task_id });
    if (state.status === "succeeded") {
      duplicateId = state.result.id;
      break;
    }
    assert.notEqual(state.status, "failed", JSON.stringify(state.error));
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(duplicateId, "The duplicate task must finish successfully.");
  const duplicate = await call("affine_fetch", { id: duplicateId });
  assert.equal(duplicate.properties.Status.status.name, "Open");
  await call("affine_move_pages", { page_ids: [row.id], new_parent: { page_id: hub.id } });
  await call("affine_delete_pages", { page_ids: [row.id], user_confirmed: true });
  await call("affine_restore_pages", { page_ids: [row.id], user_confirmed: true });
  await call("affine_delete_databases", { database_ids: [db.database_id], user_confirmed: true });
  await call("affine_restore_pages", { page_ids: [db.database_id], user_confirmed: true });
  const {
    pages: [replacementHost],
  } = await call("affine_create_pages", {
    parent: { workspace_id },
    pages: [{ properties: { title: "Replacement host" }, content_markdown: "Before" }],
  });
  const replacementDatabase = await call("affine_create_database", {
    parent: { page_id: replacementHost.id },
    title: "Restorable replacement",
    is_inline: true,
    properties: { Name: { type: "title" } },
  });
  const unconfirmed = await client.callTool({
    name: "affine_update_page",
    arguments: {
      workspace_id,
      page_id: replacementHost.id,
      command: "replace_content",
      new_str: "After",
      allow_deleting_content: true,
    },
  });
  assert.ok(unconfirmed.isError);
  await call("affine_update_page", {
    page_id: replacementHost.id,
    command: "replace_content",
    new_str: "After",
    allow_deleting_content: true,
    user_confirmed: true,
  });
  const removed = await client.callTool({
    name: "affine_fetch",
    arguments: { workspace_id, id: replacementDatabase.database_id },
  });
  assert.ok(removed.isError);
  await call("affine_restore_pages", { page_ids: [replacementDatabase.database_id], user_confirmed: true });
  await call("affine_fetch", { id: replacementDatabase.database_id });
  assert.equal([...seen].filter((n) => n.startsWith("affine_")).length, 30);
  const [auditHost] = (
    await call("affine_create_pages", { parent: { workspace_id }, pages: [{ properties: { title: "Audit host" } }] })
  ).pages;
  const auditDb = await call("affine_create_database", {
    parent: { page_id: auditHost.id },
    title: "Audit rows",
    is_inline: true,
    properties: { Name: { type: "title" }, Note: { type: "rich_text" }, Sequence: { type: "unique_id" } },
  });
  const blockId = auditDb.database_id.slice(auditHost.id.length + 1);
  await call("affine_update_data_source", {
    data_source_id: auditDb.data_source_id,
    add_properties: {
      Relation: { type: "relation", relation_target: auditDb.data_source_id },
      Files: { type: "files" },
      Owner: { type: "people" },
    },
  });
  const native = await call("add_database_row", {
    workspaceId: workspace_id,
    docId: auditHost.id,
    databaseBlockId: blockId,
    cells: { Name: "Native row", Note: "UI note", Relation: "typed relation", Files: "typed files" },
  });
  const nativeId = auditHost.id + ":" + native.rowBlockId;
  const nativeRows = await call("affine_query_data_source", { data_source_id: auditDb.data_source_id });
  assert.ok(nativeRows.results.some((r) => r.id === nativeId));
  assert.ok(nativeRows.warnings.some((w) => w.code === "unsupported_native_value"));
  const nativePage = await call("affine_fetch", { id: nativeId });
  assert.equal(nativePage.title, "Native row");
  assert.equal(nativePage.properties.Relation.read_only, true);
  assert.equal(nativePage.properties.Files.raw_text, "typed files");
  await call("affine_update_page", {
    page_id: nativeId,
    command: "update_properties",
    properties: { Note: { rich_text: [{ text: { content: "Updated native row" } }] } },
  });
  assert.equal(
    (await call("affine_fetch", { id: nativeId })).properties.Note.rich_text[0].text.content,
    "Updated native row",
  );
  const [linked] = (
    await call("affine_create_pages", {
      parent: { data_source_id: auditDb.data_source_id },
      pages: [{ properties: { Name: "Audit linked row", Note: "Original note" }, content_markdown: "Row body." }],
    })
  ).pages;
  const nativeLinkedRow = (await call("affine_get_block_children", { block_id: auditDb.database_id })).results.find(
    (r) => JSON.stringify(r.content).includes(linked.id),
  );
  await call("update_database_row", {
    workspaceId: workspace_id,
    docId: auditHost.id,
    databaseBlockId: blockId,
    rowBlockId: nativeLinkedRow.id.slice(auditHost.id.length + 1),
    cells: { Note: "Edited outside contract" },
  });
  assert.equal(
    (await call("affine_fetch", { id: linked.id })).properties.Note.rich_text[0].plain_text,
    "Edited outside contract",
  );
  const duplication = await call("affine_duplicate_page", { page_id: auditHost.id });
  let copiedHost;
  for (let i = 0; i < 60; i++) {
    const state = await call("affine_get_async_task", { task_id: duplication.async_task.task_id });
    assert.notEqual(state.status, "failed", JSON.stringify(state.error));
    if (state.status === "succeeded") {
      copiedHost = state.result.id;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(copiedHost);
  const copiedRows = await call("affine_query_data_source", { data_source_id: copiedHost + ":" + blockId });
  const copiedLinked = copiedRows.results.find((r) => r.properties.Name.title[0].plain_text === "Audit linked row");
  assert.ok(copiedLinked && copiedLinked.id !== linked.id);
  assert.equal((await call("affine_fetch", { id: copiedLinked.id })).markdown, "Row body.");
  await call("affine_update_page", {
    page_id: copiedLinked.id,
    command: "update_properties",
    properties: { Note: "Independent copy" },
  });
  assert.equal(
    (await call("affine_fetch", { id: linked.id })).properties.Note.rich_text[0].plain_text,
    "Edited outside contract",
  );
  await call("affine_delete_databases", { database_ids: [auditDb.database_id], user_confirmed: true });
  assert.equal(
    (await call("affine_search", { query: "Audit linked row", filter_type: "page" })).results.some(
      (r) => r.id === linked.id,
    ),
    false,
  );
  const trashedRow = await client.callTool({ name: "affine_fetch", arguments: { workspace_id, id: linked.id } });
  assert.equal(trashedRow.structuredContent.code, "object_not_found");
  assert.match(trashedRow.structuredContent.message, /in trash/);
  console.log(JSON.stringify({ ok: true, check: "audit-native-rows-independent-copies-and-trash" }));
  // AEK-415: a database the old tools built keeps its row link on a title write and repairs in place.
  const legacyHost = await call("create_doc", { workspaceId: workspace_id, title: "Legacy features", content: "Old tools." });
  const legacyBlock = await call("append_block", { workspaceId: workspace_id, docId: legacyHost.docId, type: "database", text: "Legacy" });
  const legacyRef = { workspaceId: workspace_id, docId: legacyHost.docId, databaseBlockId: legacyBlock.blockId };
  const legacyId = `${legacyHost.docId}:${legacyBlock.blockId}`;
  await call("add_database_column", { ...legacyRef, name: "Name", type: "rich-text" });
  await call("add_database_column", { ...legacyRef, name: "Area", type: "select", options: ["Events", "Door"] });
  const legacyRow = await call("add_database_row", { ...legacyRef, cells: { Name: "Sales analytics", Area: "Events" } });
  const legacyDoc = await call("create_doc", { workspaceId: workspace_id, title: "\u200b" });
  const rowRef = { ...legacyRef, rowBlockId: legacyRow.rowBlockId };
  await call("update_database_row", { ...rowRef, cells: {}, linkedDocId: legacyDoc.docId });
  await call("update_database_row", { ...rowRef, cells: { title: "Sales analytics" } });
  assert.equal((await call("read_database_cells", legacyRef)).rows[0].linkedDocId, legacyDoc.docId);
  assert.equal((await call("read_doc", { workspaceId: workspace_id, docId: legacyDoc.docId })).title, "Sales analytics");
  const legacyArea = (await call("affine_fetch", { id: legacyId })).properties.Area;
  const recolored = await call("affine_update_data_source", {
    data_source_id: legacyId,
    update_properties: {
      Area: { options: legacyArea.options.map((o) => ({ id: o.id, name: o.name, color: o.name === "Door" ? "brown" : "purple" })) },
    },
  });
  assert.deepEqual(recolored.properties.Area.options.map((o) => [o.id, o.color]), legacyArea.options.map((o, i) => [o.id, ["purple", "gray"][i]]));
  assert.deepEqual(recolored.warnings.map((w) => w.code), ["color_fallback"]);
  const promote = { data_source_id: legacyId, update_properties: { Name: { type: "title" } } };
  const promoted = await call("affine_update_data_source", promote);
  assert.equal(promoted.properties.Name.type, "title");
  assert.deepEqual(promoted.warnings, []);
  assert.deepEqual(
    (await call("affine_query_data_source", { data_source_id: legacyId })).results.map((r) => [
      r.id,
      r.properties.Name.title[0].plain_text,
      r.properties.Area.select.name,
    ]),
    [[legacyDoc.docId, "Sales analytics", "Events"]],
  );
  const repairedColumns = await call("read_database_columns", legacyRef);
  assert.equal(repairedColumns.titleColumnId, promoted.properties.Name.id);
  assert.ok(repairedColumns.views.every((v) => v.header?.titleColumn === promoted.properties.Name.id));
  assert.deepEqual((await call("affine_update_data_source", promote)).warnings, []);
  const mixedMarkdown = '- One\n  - Two\n    - Three\n\n<div class="note">Hi</div>';
  const mixed = await call("affine_create_pages", {
    parent: { page_id: hub.id },
    pages: [{ properties: { title: { title: [{ text: { content: "Nested and HTML" } }] } }, content_markdown: mixedMarkdown }],
  });
  assert.deepEqual(mixed.warnings.map((w) => w.code), ["unsupported_markdown"]);
  assert.equal(
    (await call("affine_fetch", { id: mixed.pages[0].id })).markdown,
    '- One\n  - Two\n    - Three\n\n```html\n<div class="note">Hi</div>\n```',
  );
  console.log(JSON.stringify({ ok: true, check: "aek415-legacy-title-repair-colors-and-html" }));
  const exported = async (ref) => (await call("export_doc_markdown", ref)).markdown;
  // AEK-415 round 3: an empty title on a linked row is refused and its page keeps its title.
  const emptyTitle = await client.callTool({ name: "update_database_row", arguments: { ...rowRef, cells: { title: "" } } });
  assert.equal(emptyTitle.isError, true, JSON.stringify(emptyTitle));
  assert.match(JSON.stringify(emptyTitle.content), /cannot be empty; nothing was written/);
  assert.equal((await call("read_doc", { workspaceId: workspace_id, docId: legacyDoc.docId })).title, "Sales analytics");
  // Legacy Markdown keeps a heading in a list item as a native child; strict refuses Markdown it would flatten.
  const mdRef = { workspaceId: workspace_id, docId: (await call("create_doc", { workspaceId: workspace_id, title: "Legacy markdown", content: "Start." })).docId };
  const heading = await call("append_markdown", { ...mdRef, markdown: "- Parent\n\n  ## Child heading", strict: true });
  assert.equal(heading.lossy, false);
  assert.match(await exported(mdRef), /- Parent\n\n {2}## Child heading/);
  const beforeRefusals = await exported(mdRef);
  const flattened = ["- ![image](https://example.com/a.png)", "> quote\n>\n> ```js\n> const secret = 123;\n> ```"];
  for (const markdown of flattened) {
    const strict = await client.callTool({ name: "append_markdown", arguments: { ...mdRef, markdown, strict: true } });
    assert.equal(strict.isError, true, markdown);
    assert.match(JSON.stringify(strict.content), /strict=true refused/);
  }
  assert.equal(await exported(mdRef), beforeRefusals, "a refused strict write changes nothing");
  for (const markdown of flattened) {
    const loose = await call("append_markdown", { ...mdRef, markdown });
    assert.equal(loose.lossy, true, markdown);
    assert.ok(loose.warnings.length > 0, markdown);
  }
  // A legacy append to a page that ends in a column group lands after the group, natively and in fetch.
  const columnsEnd = await call("affine_create_pages", {
    parent: { page_id: hub.id },
    pages: [{ properties: { title: { title: [{ text: { content: "Columns at the end" } }] } }, content_markdown: "Before\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>" }],
  });
  const columnsRef = { workspaceId: workspace_id, docId: columnsEnd.pages[0].id };
  await call("append_markdown", { ...columnsRef, markdown: "Tail" });
  assert.match((await call("affine_fetch", { id: columnsRef.docId })).markdown, /<\/columns>\n\nTail$/);
  const nativeOrder = await exported(columnsRef);
  assert.ok(nativeOrder.indexOf("Right") < nativeOrder.indexOf("Tail"), nativeOrder);
  console.log(JSON.stringify({ ok: true, check: "aek415-round3-legacy-title-markdown-and-append" }));
  // AEK-415 round 4: strict legacy writes keep each shape natively, or refuse and name what they would lose.
  const shapes = [
    ["- First\n\n  Second paragraph", /- First\n\n {2}Second paragraph/],
    ["- First\n\n  ---\n\n  After", /- First\n\n {2}---\n\n {2}After/],
    ["[**Docs**](https://example.com)", /\[\*\*Docs\*\*\]\(https:\/\/example\.com\)/],
    ["[a](https://a.example) [b](https://b.example)", /\[a\]\(https:\/\/a\.example\) \[b\]\(https:\/\/b\.example\)/],
    ["> Before\n>\n> ---\n>\n> After", /Horizontal rules inside markdown blockquotes were dropped/],
    ["- Parent\n\n  > Before\n  >\n  > ---\n  >\n  > After", /Horizontal rules inside markdown blockquotes were dropped/],
  ];
  for (const [markdown, expected] of shapes) {
    const shapeRef = { workspaceId: workspace_id, docId: (await call("create_doc", { workspaceId: workspace_id, title: "Shape", content: "Start." })).docId };
    const before = await exported(shapeRef);
    const result = await client.callTool({ name: "append_markdown", arguments: { ...shapeRef, markdown, strict: true } });
    if (/Horizontal rules/.test(expected.source)) {
      assert.equal(result.isError, true, markdown);
      assert.match(JSON.stringify(result.content), expected);
      assert.equal(await exported(shapeRef), before, "a refused strict write changes nothing");
    } else {
      assert.notEqual(result.isError, true, `${markdown}: ${JSON.stringify(result.content)}`);
      assert.equal(JSON.parse(result.content[0].text).lossy, false, markdown);
      assert.match(await exported(shapeRef), expected, markdown);
    }
  }
  console.log(JSON.stringify({ ok: true, check: "aek415-round4-strict-markdown-shapes" }));
  // AEK-415 round 6: legacy lists keep their start, and partial page-label marks refuse under strict.
  const ordered = { workspaceId: workspace_id, docId: (await call("create_doc", { workspaceId: workspace_id, title: "Ordered", content: "Start." })).docId };
  assert.equal((await call("append_markdown", { ...ordered, markdown: "42. Alpha\n43. Beta", strict: true })).lossy, false);
  assert.match(await exported(ordered), /42\. Alpha\n1\. Beta/);
  assert.match((await call("affine_fetch", { id: ordered.docId })).markdown, /42\. Alpha\n43\. Beta/);
  const partial = await client.callTool({ name: "append_markdown", arguments: { ...ordered, markdown: `[**Alpha** Beta](LinkedPage:${hub.id})`, strict: true } });
  assert.equal(partial.isError, true, JSON.stringify(partial.content));
  assert.match(JSON.stringify(partial.content), /strict=true refused/);
  // A legacy replacement gives identical rebuilt text its native state back, and reports or refuses dropping it.
  const stateRef = { workspaceId: workspace_id, docId: (await call("create_doc", { workspaceId: workspace_id, title: "Native state", content: "Retained text" })).docId };
  const baseUrl = process.env.AFFINE_BASE_URL ?? "http://localhost:3412";
  const { cookieHeader } = await loginWithPassword(
    baseUrl,
    process.env.AFFINE_ADMIN_EMAIL ?? process.env.AFFINE_EMAIL,
    process.env.AFFINE_ADMIN_PASSWORD ?? process.env.AFFINE_PASSWORD,
  );
  const gql = new GraphQLClient({ endpoint: baseUrl + "/graphql", baseUrl, headers: { Cookie: cookieHeader } });
  const withParagraph = async (fn, write = false) => {
    const s = await ContractSession.open(gql, workspace_id);
    try {
      const { blocks } = await s.load(stateRef.docId);
      const value = fn([...blocks.values()].find((b) => b.get("prop:text") instanceof Y.Text && b.get("prop:text").toString().endsWith(" text")));
      if (write) await s.save(stateRef.docId);
      return value;
    } finally {
      s.close();
    }
  };
  await withParagraph((p) => {
    p.get("prop:text").format(0, 8, { "comment-smoke": true });
    p.set("prop:textAlign", "center");
    p.set("prop:background", "red");
  }, true);
  const paragraphState = (p) => [p.get("prop:textAlign"), p.get("prop:background"), p.get("prop:text").toDelta()];
  const identical = await call("replace_doc_with_markdown", { ...stateRef, markdown: "Retained text", strict: true });
  assert.equal(identical.lossy, false, JSON.stringify(identical));
  assert.deepEqual(identical.warnings, []);
  assert.deepEqual(await withParagraph(paragraphState), ["center", "red", [{ insert: "Retained", attributes: { "comment-smoke": true } }, { insert: " text" }]]);
  const beforeRefusal = await exported(stateRef);
  const refused = await client.callTool({ name: "replace_doc_with_markdown", arguments: { ...stateRef, markdown: "Changed text", strict: true } });
  assert.equal(refused.isError, true, JSON.stringify(refused.content));
  assert.match(JSON.stringify(refused.content), /strict=true refused a replacement that would drop native state.*native_state_dropped/);
  assert.equal(await exported(stateRef), beforeRefusal, "a refused strict replacement changes nothing");
  assert.equal((await withParagraph(paragraphState))[0], "center");
  // The edited paragraph keeps its block, alignment and background; the comment on deleted characters is reported.
  const dropped = await call("replace_doc_with_markdown", { ...stateRef, markdown: "Changed text" });
  assert.equal(dropped.lossy, true);
  assert.ok(dropped.warnings.some((w) => /^native_state_dropped: Block ".+" would lose .*comment-smoke/.test(w)), JSON.stringify(dropped.warnings));
  assert.deepEqual((await withParagraph(paragraphState)).slice(0, 2), ["center", "red"]);
  console.log(JSON.stringify({ ok: true, check: "aek415-round6-legacy-replace-state-and-list-start" }));
  // AEK-415 round 7: legacy replacement goes through the reconciler, so state stays with its own block.
  const withDoc = async (docId, fn, write = false) => {
    const s = await ContractSession.open(gql, workspace_id);
    try {
      const { blocks } = await s.load(docId);
      const value = fn(blocks);
      if (write) await s.save(docId);
      return value;
    } finally {
      s.close();
    }
  };
  const paragraphsIn = (blocks) => [...blocks.values()].filter((b) => b.get("sys:flavour") === "affine:paragraph");
  const sectionsOf = (blocks) => {
    const note = [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:note");
    let heading = null;
    return note.get("sys:children").toArray().map((id) => blocks.get(id)).flatMap((b) => {
      if (b.get("prop:type") === "h2") return (heading = b.get("prop:text").toString()), [];
      // Markdown cannot hold an empty paragraph, so the identical replacement keeps one where it was.
      return b.get("prop:text").length ? [[heading, b.get("prop:text").toDelta()]] : [];
    });
  };
  // N1: an identical replacement and a dropped section keep a comment on the duplicate paragraph it marks.
  const duplicates = "## First\n\nRepeated text\n\n## Second\n\nRepeated text";
  const dupRef = { workspaceId: workspace_id, docId: (await call("create_doc_from_markdown", { workspaceId: workspace_id, title: "Duplicates", markdown: duplicates })).docId };
  await withDoc(dupRef.docId, (blocks) => paragraphsIn(blocks).filter((b) => b.get("prop:text").toString() === "Repeated text")[1].get("prop:text").format(0, 8, { "comment-second": true }), true);
  const marked = [{ insert: "Repeated", attributes: { "comment-second": true } }, { insert: " text" }];
  const sameDup = await call("replace_doc_with_markdown", { ...dupRef, markdown: duplicates, strict: true });
  assert.deepEqual(await withDoc(dupRef.docId, sectionsOf), [["First", [{ insert: "Repeated text" }]], ["Second", marked]]);
  assert.equal(sameDup.lossy, false, JSON.stringify(sameDup));
  assert.deepEqual(sameDup.warnings, []);
  const dropFirst = await call("replace_doc_with_markdown", { ...dupRef, markdown: "## Second\n\nRepeated text", strict: true });
  assert.equal(dropFirst.lossy, false, JSON.stringify(dropFirst));
  assert.deepEqual(await withDoc(dupRef.docId, sectionsOf), [["Second", marked]]);
  // N3: a block link into the page keeps its target through an identical replacement; removing the target warns.
  const linkRef = { workspaceId: workspace_id, docId: (await call("create_doc_from_markdown", { workspaceId: workspace_id, title: "Block link", markdown: "Target paragraph\n\nLink holder" })).docId };
  const targetId = await withDoc(linkRef.docId, (blocks) => {
    const [target, holder] = ["Target paragraph", "Link holder"].map((text) => paragraphsIn(blocks).find((b) => b.get("prop:text").toString() === text));
    holder.get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: linkRef.docId, params: { blockIds: [target.get("sys:id")] } } });
    return target.get("sys:id");
  }, true);
  const linkMarkdown = await exported(linkRef);
  const sameLink = await call("replace_doc_with_markdown", { ...linkRef, markdown: linkMarkdown, strict: true });
  assert.ok(await withDoc(linkRef.docId, (blocks) => blocks.has(targetId)), "the identical replacement kept the link target");
  assert.equal(sameLink.lossy, false, JSON.stringify(sameLink));
  assert.deepEqual(sameLink.warnings, []);
  const withoutTarget = await call("replace_doc_with_markdown", { ...linkRef, markdown: linkMarkdown.split("\n\n").slice(1).join("\n\n") });
  assert.equal(withoutTarget.lossy, true);
  assert.ok(withoutTarget.warnings.some((w) => w.startsWith("native_state_dropped:") && w.includes(targetId)), JSON.stringify(withoutTarget.warnings));
  // N2: moving a column group keeps the background of the text it passes.
  const {
    pages: [moved],
  } = await call("affine_create_pages", {
    parent: { page_id: hub.id },
    pages: [{ properties: { title: { title: [{ text: { content: "Column move" } }] } }, content_markdown: "Before\n\nMiddle\n\n<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>\n\nAfter\n\nTail\n" }],
  });
  const noteOf = (blocks, text) => [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:note" && b.get("sys:children").toArray().some((id) => blocks.get(id)?.get("prop:text")?.toString() === text));
  await withDoc(moved.id, (blocks) => {
    noteOf(blocks, "Middle").set("prop:background", "red");
    noteOf(blocks, "After").set("prop:background", "blue");
  }, true);
  const movedMarkdown = (await call("affine_fetch", { id: moved.id })).markdown;
  const columns = movedMarkdown.slice(movedMarkdown.indexOf("<columns>"), movedMarkdown.indexOf("</columns>") + 10);
  await call("affine_update_page", { page_id: moved.id, command: "update_content", content_updates: [{ old_str: `Middle\n\n${columns}`, new_str: `${columns}\n\nMiddle` }] });
  assert.deepEqual(await withDoc(moved.id, (blocks) => ["Middle", "After"].map((text) => noteOf(blocks, text).get("prop:background"))), ["red", "blue"]);
  console.log(JSON.stringify({ ok: true, check: "aek415-round7-reconciled-legacy-replace-and-column-moves" }));
  // AEK-415 round 10: a block another page links to never moves under the other copy's section silently.
  const tasks = (order) => order.map((name) => `## Task ${name}\n\nContext\n\nRepeated text`).join("\n\n");
  const ownersIn = (ids) => (blocks) => {
    let heading;
    const out = {};
    for (const b of sectionsNote(blocks).get("sys:children").toArray().map((id) => blocks.get(id))) {
      if (b.get("prop:type") === "h2") heading = b.get("prop:text").toString();
      if (ids.includes(b.get("sys:id"))) out[b.get("sys:id")] = heading;
    }
    return out;
  };
  const sectionsNote = (blocks) => [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:note");
  const writers = {
    legacy: (id, source) => client.callTool({ name: "replace_doc_with_markdown", arguments: { workspaceId: workspace_id, docId: id, markdown: tasks(["B", "A"]), strict: true } }),
    replace: (id) => client.callTool({ name: "affine_update_page", arguments: { workspace_id, page_id: id, command: "replace_content", new_str: tasks(["B", "A"]) } }),
    edit: (id, source) => client.callTool({ name: "affine_update_page", arguments: { workspace_id, page_id: id, command: "update_content", content_updates: [{ old_str: source, new_str: tasks(["B", "A"]) }] } }),
  };
  const linkedPages = [];
  for (const background of [true, false])
    for (const mode of Object.keys(writers)) {
      const {
        pages: [target],
      } = await call("affine_create_pages", { parent: { page_id: hub.id }, pages: [{ properties: { title: { title: [{ text: { content: `Linked copies ${mode}` } }] } }, content_markdown: tasks(["A", "B"]) }] });
      const ids = await withDoc(target.id, (blocks) =>
        paragraphsIn(blocks)
          .filter((b) => b.get("prop:text").toString() === "Repeated text")
          .map((b) => (background && b.set("prop:background", "red"), b.get("sys:id"))),
      true);
      linkedPages.push({ background, mode, id: target.id, ids, label: `Link ${mode}${background ? " on red" : ""}` });
    }
  const {
    pages: [referrer],
  } = await call("affine_create_pages", { parent: { page_id: hub.id }, pages: [{ properties: { title: { title: [{ text: { content: "Links into copies" } }] } }, content_markdown: linkedPages.flatMap((p) => p.ids.map((_, i) => `${p.label} ${i}`)).join("\n\n") }] });
  await withDoc(referrer.id, (blocks) => {
    for (const p of linkedPages)
      p.ids.forEach((target, i) => {
        const holder = paragraphsIn(blocks).find((b) => b.get("prop:text").toString() === `${p.label} ${i}`);
        holder.get("prop:text").insert(0, " ", { reference: { type: "LinkedPage", pageId: p.id, params: { blockIds: [target] } } });
      });
  }, true);
  const referrerBefore = (await call("affine_fetch", { id: referrer.id })).markdown;
  for (const p of linkedPages) {
    const source = (await call("affine_fetch", { id: p.id })).markdown;
    const result = await writers[p.mode](p.id, source);
    const text = JSON.stringify(result.content);
    const placed = await withDoc(p.id, ownersIn(p.ids));
    const kept = placed[p.ids[0]] === "Task A" && placed[p.ids[1]] === "Task B";
    if (result.isError) assert.equal((await call("affine_fetch", { id: p.id })).markdown, source, `${p.mode}: a refusal changed the page`);
    else assert.ok(kept || /native_state_dropped/.test(text), `${p.mode}${p.background ? " with backgrounds" : ""}: a linked block moved silently: ${JSON.stringify(placed)} ${text}`);
    console.log(JSON.stringify({ check: "aek415-round10-incoming-link", mode: p.mode, background: p.background, refused: result.isError === true, kept }));
  }
  assert.equal((await call("affine_fetch", { id: referrer.id })).markdown, referrerBefore, "the referring page is unchanged");
  console.log(JSON.stringify({ ok: true, check: "aek415-round10-blocks-linked-from-other-pages-keep-their-sections" }));
  console.log(JSON.stringify({ ok: true, contractTools: 30, workspace_id }));
} finally {
  await client.close();
}
