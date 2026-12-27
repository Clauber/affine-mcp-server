import assert from "node:assert/strict";
import { editContent, insertAfterSelection, replaceMarkdown } from "../../dist/contract/reconcile.js";
import { createServer } from "node:http";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerContractTools } from "../../dist/tools/contract/index.js";
import { ContractTools } from "../../dist/tools/contract/context.js";
import { TaskStore } from "../../dist/contract/tasks.js";
import { registerDiscoveryTools } from "../../dist/tools/contract/discovery.js";
import { registerDatabaseTools } from "../../dist/tools/contract/databases.js";
import { buildView } from "../../dist/contract/views.js";
import { registerPageTools, withSession } from "../../dist/tools/contract/pages.js";
import { fetchAttachment, privateAddress, UploadStore } from "../../dist/contract/uploads.js";
import { findBlobSourceDocs, listWorkspaceBlobs } from "../../dist/contract/attachments.js";
import { registerFileTools } from "../../dist/tools/contract/files.js";
import * as Y from "yjs";
import { parseContractRef, formatContractRef } from "../../dist/contract/ids.js";
import { paginate } from "../../dist/contract/pagination.js";
import { propertyCodecs, encodeProperty, decodeProperty } from "../../dist/contract/properties.js";
import { readCell, setCell, linkRow } from "../../dist/contract/database.js";
import { captureDocUpdate } from "../../dist/util/docUpdate.js";
import { columnFromInput } from "../../dist/contract/schema.js";
import { compileFilter, compileSorts } from "../../dist/contract/filters.js";
import { parseContractMarkdown, insertContractBlocks, markdownOf } from "../../dist/contract/markdown.js";
import { ContractSession, newBlock, attach, ensureNote, parentChain } from "../../dist/affine/contractSession.js";
import { ContractError, resultWrapper } from "../../dist/contract/errors.js";
import { GraphQLClient } from "../../dist/graphqlClient.js";
const ws = "59ac60e0-8e14-4eac-90e5-52d146f2afe5",
  docId = "6c22ee1d-f4c6-4aa5-866a-14644c84dc3a";
const session = {
  ref: (id) => parseContractRef(id, ws),
  format: (ref) => formatContractRef(ref, ws, "https://affine.example.com"),
  resolveFile: (ref) => ref.replace(/^file:\/\//, ""),
};
for (const kind of ["page", "block", "view"]) {
  const ref = {
    kind,
    docId,
    ...(kind !== "page" ? { blockId: "block" } : {}),
    ...(kind === "view" ? { viewId: "view" } : {}),
  };
  const formatted = session.format(ref);
  assert.deepEqual(session.ref(formatted.id), ref);
  assert.deepEqual(session.ref(formatted.url), ref);
}
assert.equal(session.ref(docId.replaceAll("-", "")).docId, docId);
assert.throws(
  () => session.ref(`https://affine.example.com/workspace/other/${docId}`),
  (e) => e.code === "validation_error",
);
assert.throws(
  () => session.ref("not a valid id!"),
  (e) => e.code === "validation_error",
);
const first = paginate([1, 2, 3], 2, undefined, 100, "a");
assert.deepEqual(first.results, [1, 2]);
assert.equal(first.has_more, true);
assert.deepEqual(paginate([1, 2, 3], 2, first.next_cursor, 100, "a").results, [3]);
assert.throws(
  () => paginate([1, 2, 3], 2, first.next_cursor, 100, "b"),
  (e) => e.code === "validation_error",
);
assert.equal(paginate(Array(200), 1000).results.length, 100);
const examples = {
  title: "Title",
  rich_text: [{ type: "text", text: { content: "Body" } }],
  number: 4,
  select: { name: "Open" },
  multi_select: [{ name: "Open" }],
  status: { name: "Open" },
  date: { start: "2026-12-01", end: "2026-12-02" },
  checkbox: true,
  url: "https://example.com",
  email: "user@example.com",
  phone: "+1 555 0100",
  people: [{ id: "member" }],
  relation: [{ id: docId }],
  files: ["file://blob"],
  created_time: null,
  last_edited_time: null,
  formula: null,
  rollup: null,
  unique_id: null,
};
for (const [type, codec] of Object.entries(propertyCodecs)) {
  const column = {
    id: type,
    name: type,
    type: codec.affineType,
    data: {
      ...(codec.contractType ? { contractType: type } : {}),
      options: [{ id: "member", value: "Open", color: "blue" }],
      relationTarget: "db:block",
    },
  };
  if (codec.readOnly) {
    assert.throws(
      () => encodeProperty(examples[type], column),
      (e) => e.code === "validation_error",
    );
    const out = decodeProperty(null, column, {
      created_time: "2026-12-01",
      last_edited_time: "2026-12-02",
      unique_id: 3,
    });
    assert.equal(out.type, type);
    continue;
  }
  const cell = encodeProperty(examples[type], column);
  const out = decodeProperty(cell, column);
  assert.equal(out.type, type);
  assert.ok(type in out);
  if (type === "date") assert.deepEqual(out.date, examples.date);
  if (["select", "status"].includes(type)) {
    assert.equal(out[type].id, "member");
    assert.throws(
      () => encodeProperty("Unknown", column),
      (e) => e.code === "validation_error",
    );
  }
}
const existing = columnFromInput("Stage", { type: "select", options: [{ name: "Open" }, { name: "Done" }] });
const patched = columnFromInput("Stage", { options: [{ name: "Done" }, { name: "Open" }] }, existing);
assert.equal(patched.data.options[0].id, existing.data.options[1].id);
const cols = [columnFromInput("Name", { type: "title" }), existing, columnFromInput("Done", { type: "checkbox" })];
const filter = {
  or: [
    { property: "Stage", select: { equals: "Done" } },
    {
      and: [
        { property: "Name", title: { contains: "match" } },
        { property: "Done", checkbox: { equals: true } },
      ],
    },
  ],
};
compileFilter(filter, cols);
assert.equal(
  compileFilter(filter, cols).test({
    Name: { title: [{ text: { content: "A match" } }] },
    Stage: { select: { name: "Open" } },
    Done: { checkbox: true },
  }),
  true,
);
assert.equal(
  compileFilter(filter, cols).test({
    Name: { title: [{ text: { content: "No" } }] },
    Stage: { select: { name: "Open" } },
    Done: { checkbox: false },
  }),
  false,
);
const filterColumns = [
  columnFromInput("Status", { type: "status", options: [{ name: "Open" }] }),
  columnFromInput("When", { type: "date" }),
  columnFromInput("Links", { type: "relation", relation: { data_source_id: "doc:db" } }),
];
for (const [filter, properties] of [
  [{ property: "Status", status: { equals: "Open" } }, { Status: { status: { name: "Open" } } }],
  [{ property: "When", date: { before: "2026-12-02" } }, { When: { date: { start: "2026-12-01" } } }],
  [{ property: "Links", relation: { contains: docId } }, { Links: { relation: [{ id: docId }] } }],
]) {
  assert.equal(compileFilter(filter, filterColumns).test(properties), true);
}
assert.throws(
  () => compileFilter({ and: [{ and: [{ and: [] }] }] }, filterColumns),
  (e) => e.code === "validation_error",
);
assert.equal(session.ref(docId.toUpperCase()).docId, docId);
assert.throws(
  () => session.ref("https://affine.example.com/workspace/" + ws + "/%ZZ"),
  (e) => e.code === "validation_error",
);
const source =
  [
    "# H1",
    "## H2",
    "### H3",
    "- bullet",
    "  - nested",
    "1. first",
    "2. second",
    "- [ ] open",
    "- [x] done",
    "<details><summary>Toggle</summary>Body</details>",
    '<callout icon="💡" color="blue">Callout</callout>',
    "---",
    "<columns><column>Left</column><column>Right</column></columns>",
    "| A | B |\n| --- | --- |\n| 1 | 2 |",
    "```ts\nconst x = 1;\n```",
    "> Quote",
    "![image](file://blob)",
    '<file src="file://blob">file.txt</file>',
    `<mention-page url="${session.format({ kind: "page", docId }).url}">Page</mention-page>`,
  ].join("\n\n") + "\n";
const doc = new Y.Doc(),
  blocks = doc.getMap("blocks"),
  page = newBlock("affine:page", {}, "page");
blocks.set("page", page);
attach(blocks, page, newBlock("affine:note", {}, "note"));
const ops = parseContractMarkdown(source, session);
insertContractBlocks(session, blocks, ensureNote(blocks), ops);
const canonicalSource = markdownOf(session, doc, docId).markdown;
replaceMarkdown(session, docId, doc, canonicalSource);
assert.equal(markdownOf(session, doc, docId).markdown, canonicalSource);
const flavours = new Set([...blocks.values()].map((b) => b.get("sys:flavour")));
for (const type of ["paragraph", "list", "callout", "divider", "table", "code", "image", "attachment"])
  assert.ok(flavours.has(`affine:${type}`), `${type} must be a native block`);
assert.ok([...blocks.values()].some((b) => b.get("prop:collapsed") === true));
const dbBlock = newBlock("affine:database", { title: new Y.Text("DB"), columns: [], cells: {}, views: [] }, "db");
attach(blocks, ensureNote(blocks), dbBlock);
attach(blocks, dbBlock, newBlock("affine:paragraph", { type: "text", text: new Y.Text() }, "row"));
const databaseMarkdown = `<database url="${session.format({ kind: "block", docId, blockId: "db" }).url}" inline="true">DB</database>`;
replaceMarkdown(session, docId, doc, source + "\n" + databaseMarkdown);
assert.ok(blocks.has("row"), "A retained inline database must keep its rows.");
assert.throws(
  () => replaceMarkdown(session, docId, doc, source),
  (e) => e.code === "validation_error",
);
replaceMarkdown(session, docId, doc, source, true);
assert.ok(!blocks.has("db"));
const uncachedCases = [
  "# H1\n\n## H2\n\n### H3",
  "- bullet\n  - nested\n- next",
  "1. first\n   1. nested\n   2. nested again\n2. second",
  "- [ ] open\n- [x] done",
  "<details><summary>Toggle</summary>Body</details>",
  "<details><summary>Toggle</summary>\n\nBody\n\n</details>",
  '<callout icon="💡" color="blue">Callout</callout>',
  "---",
  "<columns><column>Left</column><column>Right</column></columns>",
  "<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>",
  "| A | B |\n| --- | --- |\n| 1 | 2 |",
  "\x60\x60\x60ts\nconst x = 1;\n\x60\x60\x60",
  "> Quote",
  "![image](file://blob)",
  '<file src="file://blob">file.txt</file>',
  '<mention-page url="' + session.format({ kind: "page", docId }).url + '">Page label</mention-page>',
  "Before\n\n<columns><column>Left</column><column>Right</column></columns>\n\nAfter",
  "- first\n  continued",
];
for (const markdown of [...uncachedCases, uncachedCases.join("\n\n")]) {
  const nativeDoc = new Y.Doc();
  const nativeBlocks = nativeDoc.getMap("blocks");
  const root = newBlock("affine:page", {}, "page");
  nativeBlocks.set("page", root);
  attach(nativeBlocks, root, newBlock("affine:note", {}, "note"));
  insertContractBlocks(session, nativeBlocks, ensureNote(nativeBlocks), parseContractMarkdown(markdown, session));
  assert.equal(
    markdownOf(session, nativeDoc, docId).markdown,
    markdown,
    "Native blocks must render without a source cache.",
  );
  replaceMarkdown(session, docId, nativeDoc, markdown);
  assert.equal(
    markdownOf(session, nativeDoc, docId).markdown,
    markdown,
    "Canonical replacement must preserve Markdown.",
  );
  nativeDoc.destroy();
}
const aliasDoc = new Y.Doc();
const aliasBlocks = aliasDoc.getMap("blocks");
const aliasRoot = newBlock("affine:page", {}, "page");
aliasBlocks.set("page", aliasRoot);
attach(aliasBlocks, aliasRoot, newBlock("affine:note", {}, "note"));
const aliasSession = { ...session, resolveFile: () => "native-blob-key" };
const aliasMarkdown = "![image](file://upload-id)";
insertContractBlocks(
  aliasSession,
  aliasBlocks,
  ensureNote(aliasBlocks),
  parseContractMarkdown(aliasMarkdown, aliasSession),
);
assert.equal(markdownOf(aliasSession, aliasDoc, docId).markdown, aliasMarkdown);
const nativeImage = [...aliasBlocks.values()].find((block) => block.get("sys:flavour") === "affine:image");
assert.equal(nativeImage.get("prop:sourceId"), "native-blob-key");
nativeImage.set("prop:sourceId", "changed-in-ui");
assert.equal(markdownOf(aliasSession, aliasDoc, docId).markdown, "![image](file://changed-in-ui)");
const inlineDoc = new Y.Doc();
const inlineBlocks = inlineDoc.getMap("blocks");
const inlineRoot = newBlock("affine:page", {}, "page");
inlineBlocks.set("page", inlineRoot);
attach(inlineBlocks, inlineRoot, newBlock("affine:note", {}, "note"));
const nativeDatabase = newBlock("affine:database", { title: new Y.Text("DB") }, "inline");
attach(inlineBlocks, ensureNote(inlineBlocks), nativeDatabase);
const inlineMarkdown =
  '<database url="' + session.format({ kind: "block", docId, blockId: "inline" }).url + '" inline="true">DB</database>';
assert.equal(markdownOf(session, inlineDoc, docId).markdown, inlineMarkdown);
replaceMarkdown(session, docId, inlineDoc, inlineMarkdown);
assert.equal(markdownOf(session, inlineDoc, docId).markdown, inlineMarkdown);
const dateFilter = compileFilter({ property: "When", date: { equals: "2026-12-01" } }, filterColumns).native();
const midnight = Date.parse("2026-12-01");
assert.deepEqual(
  dateFilter.conditions.map((condition) => condition.args[0].value),
  [midnight - 1, midnight + 86400000],
);
const fileCellDoc = new Y.Doc();
const fileCell = fileCellDoc.getMap("cell");
fileCell.set("value", propertyCodecs.files.store(["file://one", "file://two"]).value);
assert.deepEqual(fileCell.get("value"), {
  one: { id: "one", name: "one", order: "a000" },
  two: { id: "two", name: "two", order: "a001" },
});
assert.deepEqual(
  decodeProperty(fileCell.get("value"), columnFromInput("Files", { type: "files" })).files,
  ["file://one", "file://two"],
);
assert.deepEqual(
  decodeProperty("file://one\nfile://two", columnFromInput("Files", { type: "files" })).files,
  ["file://one", "file://two"],
);
assert.throws(
  () => compileSorts([{ property: "No", direction: "ascending" }], cols),
  (e) => e.code === "validation_error",
);
const sorted = [{ properties: { Name: { title: "B" } } }, { properties: { Name: { title: "A" } } }].sort(
  compileSorts([{ property: "Name", direction: "ascending" }], cols).compare,
);
assert.equal(sorted[0].properties.Name.title, "A");
const taskStore = new TaskStore();
const pendingTask = taskStore.start(ws, async () => "done");
await new Promise((resolve) => setImmediate(resolve));
assert.equal(taskStore.get(pendingTask.task_id, ws).status, "succeeded");
taskStore.tasks.get(pendingTask.task_id).expiresAt = Date.now() - 1;
assert.throws(
  () => taskStore.get(pendingTask.task_id, ws),
  (e) => e.code === "object_not_found",
);
assert.equal(taskStore.tasks.size, 0);
const mcpServer = new McpServer({ name: "contract-unit", version: "1" });
new ContractTools({ server: mcpServer }).registerTool(
  "affine_probe",
  { mode: z.enum(["first", "second"]), count: z.number().describe("Item count.").optional() },
  async () => {
    throw new Error("Invalid inputs must not reach the handler.");
  },
);
const mcpClient = new Client({ name: "contract-unit", version: "1" });
const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
try {
  const {
    tools: [tool],
  } = await mcpClient.listTools();
  assert.equal(tool.inputSchema.properties.count.type, "number");
  assert.equal(tool.inputSchema.properties.count.description, "Item count.");
  assert.deepEqual(tool.inputSchema.properties.mode.enum, ["first", "second"]);
  assert.deepEqual(tool.inputSchema.required, ["mode"]);
  const badInput = await mcpClient.callTool({ name: "affine_probe", arguments: { mode: "first", count: "5" } });
  assert.equal(badInput.isError, true);
  assert.equal(badInput.structuredContent.code, "validation_error");
  const missingInput = await mcpClient.callTool({ name: "affine_probe", arguments: {} });
  assert.equal(missingInput.structuredContent.code, "validation_error");
} finally {
  await mcpClient.close();
  await mcpServer.close();
}
const pageMetadata = new Y.Doc().getMap("meta");
const childEntry = new Y.Map([
  ["id", docId],
  ["title", "Partial"],
]);
pageMetadata.set(docId, childEntry);
const partialServer = new McpServer({ name: "partial-write-unit", version: "1" });
registerPageTools({ server: partialServer, workspaceId: ws, uploads: { resolve: (reference) => reference } });
const originalFailure = new ContractError("unauthorized", "Access denied after a write.");
new ContractTools({
  server: partialServer,
  workspaceId: ws,
  uploads: { resolve: (reference) => reference },
}).registerTool("affine_after_write", {}, async (s) => {
  s.writeAttempts = 1;
  throw originalFailure;
});
const partialClient = new Client({ name: "partial-write-unit", version: "1" });
const [partialServerTransport, partialClientTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([partialServer.connect(partialServerTransport), partialClient.connect(partialClientTransport)]);
const openSession = ContractSession.open;
ContractSession.open = async () => ({
  ...session,
  workspaceId: ws,
  writeAttempts: 0,
  create: async () => {
    const childDoc = new Y.Doc();
    const childBlocks = childDoc.getMap("blocks");
    const root = newBlock("affine:page", {}, "page");
    childBlocks.set("page", root);
    attach(childBlocks, root, newBlock("affine:note", {}, "note"));
    return { id: docId, loaded: { doc: childDoc, blocks: childBlocks } };
  },
  entry: () => childEntry,
  save: async () => {
    throw new Error("Simulated acknowledgement failure.");
  },
  close: () => {},
});
try {
  const result = await partialClient.callTool({
    name: "affine_create_pages",
    arguments: {
      parent: { workspace_id: ws },
      pages: [{ properties: { title: "Partial" }, content_markdown: "Body" }],
    },
  });
  assert.equal(result.structuredContent.pages[0].id, docId);
  assert.equal(result.structuredContent.warnings[0].code, "partial_write");
  const failedWrite = await partialClient.callTool({ name: "affine_after_write", arguments: {} });
  assert.equal(failedWrite.isError, true);
  assert.equal(failedWrite.structuredContent.code, "unauthorized");
  assert.equal(failedWrite.structuredContent.warnings[0].code, "partial_write");
  assert.equal(originalFailure.warnings, undefined, "An in-flight error must not be decorated.");
} finally {
  ContractSession.open = openSession;
  await partialClient.close();
  await partialServer.close();
}
const chainDoc = new Y.Doc();
const chainPages = chainDoc.getArray("pages");
chainPages.push([
  new Y.Map([
    ["id", "root"],
    ["title", "Root"],
  ]),
  new Y.Map([
    ["id", "child"],
    ["title", "Child"],
    ["contractParent", { page_id: "root" }],
  ]),
  new Y.Map([
    ["id", "row"],
    ["title", "Row"],
    ["contractParent", { data_source_id: "child:database" }],
  ]),
]);
const chainSession = { ...session, pages: () => chainPages.toArray() };
assert.deepEqual(
  parentChain(chainSession, "row").map((page) => page.get("id")),
  ["row", "child", "root"],
);
chainPages.get(0).set("contractParent", { page_id: "row" });
assert.equal(parentChain(chainSession, "row").length, 3, "A corrupt parent cycle must terminate.");
const warned = new ContractError("validation_error", "Rejected after a write.");
warned.warnings = [{ code: "partial_write", message: "Inspect the target." }];
const warningResult = await resultWrapper(async () => {
  throw warned;
})({});
assert.equal(warningResult.structuredContent.warnings[0].code, "partial_write");
let responseStatus = 429;
const server = createServer((_req, res) => {
  res.writeHead(responseStatus, { "content-type": "application/json", "retry-after": "7" });
  res.end(JSON.stringify({ errors: [{ message: "Too many requests" }] }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const gql = new GraphQLClient({ endpoint: `http://127.0.0.1:${server.address().port}/graphql` });
  const result = await resultWrapper(async () => gql.request("{currentUser{id}}"))({});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "rate_limited");
  assert.equal(result.structuredContent.retry_after_seconds, 7);
  const uploads = new UploadStore(gql);
  for (const [status, code] of [
    [429, "rate_limited"],
    [401, "unauthorized"],
    [403, "unauthorized"],
  ]) {
    responseStatus = status;
    const upload = await uploads.create(ws, "probe.txt", "text/plain");
    const form = new FormData();
    form.append("file", new Blob(["probe"], { type: "text/plain" }), "probe.txt");
    const response = await fetch(upload.upload_url, { method: "POST", body: form });
    const body = await response.json();
    assert.equal(response.status, status === 403 ? 401 : status);
    assert.equal(body.code, code);
    if (status === 429) assert.equal(body.retry_after_seconds, 7);
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}
{
  const doc = new Y.Doc(),
    blocks = doc.getMap("blocks");
  const root = newBlock("affine:page", {}, "patch-root");
  blocks.set("patch-root", root);
  const note = newBlock("affine:note", {}, "patch-note");
  attach(blocks, root, note);
  const text = new Y.Text();
  text.applyDelta([
    { insert: "Hello " },
    { insert: "linked", attributes: { link: "https://example.com" } },
    { insert: " tail", attributes: { bold: true } },
  ]);
  attach(blocks, note, newBlock("affine:paragraph", { type: "text", text }, "patch-text"));
  attach(blocks, note, newBlock("affine:embed-linked-doc", { pageId: docId }, "patch-card"));
  attach(blocks, note, newBlock("affine:latex", { latex: "x^2" }, "patch-math"));
  const saved = Y.encodeStateAsUpdate(doc),
    captured = captureDocUpdate(doc);
  editContent(session, docId, doc, [{ old_str: "Hello", new_str: "Howdy" }]);
  const replica = new Y.Doc();
  Y.applyUpdate(replica, saved);
  Y.applyUpdate(replica, captured.finish());
  assert.match(replica.getMap("blocks").get("patch-text").get("prop:text").toString(), /^Howdy/);
  replica.destroy();
  assert.ok(markdownOf(session, doc, docId).markdown.startsWith("Howdy [linked](https://example.com) **tail**"));
  assert.deepEqual(note.get("sys:children").toArray(), ["patch-text", "patch-card", "patch-math"]);
  insertAfterSelection(session, docId, doc, "Howdy", "\n\nInserted.");
  assert.equal(note.get("sys:children").toArray()[2], "patch-card");
  assert.ok(blocks.has("patch-math"));
  const snapshot = Y.encodeStateAsUpdate(doc);
  assert.throws(
    () =>
      editContent(session, docId, doc, [
        { old_str: "Howdy", new_str: "same same" },
        { old_str: "same", new_str: "no" },
      ]),
    /matched 2/,
  );
  assert.deepEqual(Y.encodeStateAsUpdate(doc), snapshot);
  const whole = markdownOf(session, doc, docId).markdown;
  const deletion = new Y.Doc();
  Y.applyUpdate(deletion, snapshot);
  const deletionWarnings = editContent(session, docId, deletion, [{ old_str: whole, new_str: "Erase." }]);
  assert.ok(deletionWarnings.some((w) => w.code === "native_state_dropped"));
  assert.equal(markdownOf(session, deletion, docId).markdown, "Erase.");
  deletion.destroy();
  const replacementWarnings = replaceMarkdown(session, docId, doc, "Erase.");
  assert.ok(replacementWarnings.some((w) => w.code === "native_state_dropped"));
  assert.equal(markdownOf(session, doc, docId).markdown, "Erase.");
  const cross = new Y.Doc(),
    cb = cross.getMap("blocks"),
    cp = newBlock("affine:page", {}, "cross-root");
  cb.set("cross-root", cp);
  const cn = newBlock("affine:note", {}, "cross-note");
  attach(cb, cp, cn);
  insertContractBlocks(session, cb, cn, parseContractMarkdown("First\n\nSecond\n\nUntouched", session));
  const lastId = cn.get("sys:children").toArray()[2];
  editContent(session, docId, cross, [{ old_str: "First\n\nSecond", new_str: "Merged" }]);
  assert.ok(cb.has(lastId));
  assert.equal(markdownOf(session, cross, docId).markdown, "Merged\n\nUntouched");
  const firstId = cn.get("sys:children").toArray()[0];
  cb.get(firstId).set("prop:type", "h1");
  editContent(session, docId, cross, [{ old_str: "# Merged", new_str: "# Renamed" }]);
  assert.equal(cn.get("sys:children").toArray()[0], firstId);
  assert.equal(cb.get(firstId).get("prop:text").toString(), "Renamed");
  doc.destroy();
  cross.destroy();
}
{
  const doc = new Y.Doc(),
    cells = doc.getMap("cells");
  for (const type of ["rich_text", "relation", "files"]) {
    const column = columnFromInput(type, { type, ...(type === "relation" ? { relation_target: "db" } : {}) });
    const original =
      type === "rich_text" ? [{ text: { content: "Old" } }] : type === "relation" ? [{ id: docId }] : ["file://old"];
    setCell(cells, "r", column, original);
    assert.deepEqual(readCell(cells, "r", column), original);
    const cell = cells.get("r").get(column.id);
    const value = cell.get("value");
    if (type === "files") {
      cell.set("value", { uiBlob: { id: "uiBlob", name: "ui.png", order: "a0" } });
      assert.deepEqual(decodeProperty(readCell(cells, "r", column), column).files, ["file://uiBlob"]);
      cell.set("value", "Edited in UI");
    } else {
      value.delete(0, value.length);
      value.insert(0, "Edited in UI");
    }
    const result = decodeProperty(readCell(cells, "r", column), column);
    if (type === "rich_text") assert.equal(result.rich_text[0].plain_text, "Edited in UI");
    else {
      assert.equal(result.read_only, true);
      assert.equal(result.raw_text, "Edited in UI");
    }
    cell.delete("contractValue");
    assert.doesNotThrow(() => decodeProperty(readCell(cells, "r", column), column));
  }
  const number = columnFromInput("Money", { type: "number" });
  number.data.decimal = 2;
  number.data.format = "currency";
  number.extra = "native";
  assert.deepEqual(columnFromInput("Money", { name: "Price" }, number), { ...number, name: "Price" });
  assert.throws(() => columnFromInput("Money", { type: "rich_text" }, number), /cannot change type/);
  doc.destroy();
}
await assert.rejects(fetchAttachment("https://example.com/report%ff.pdf"), (e) => e.code === "validation_error");
for (const ip of [
  "64:ff9b::7f00:1",
  "::127.0.0.1",
  "::ffff:127.0.0.1",
  "0:0:0:0:0:0:7f00:1",
  "192.0.0.8",
  "198.18.0.1",
  "198.19.1.1",
])
  assert.equal(privateAddress(ip), true, ip);
assert.equal(privateAddress("8.8.8.8"), false);
{
  const doc = new Y.Doc(),
    blocks = doc.getMap("blocks");
  const db = newBlock(
    "affine:database",
    {
      columns: [columnFromInput("Name", { type: "title" }), columnFromInput("Sequence", { type: "unique_id" })],
      cells: {},
    },
    "unique-db",
  );
  blocks.set("unique-db", db);
  let persisted = Y.encodeStateAsUpdate(doc);
  const metadataDoc = new Y.Doc(),
    entries = metadataDoc.getMap("rows");
  for (const id of ["row-one", "row-two"]) entries.set(id, new Y.Map());
  const previous = ContractSession.open;
  ContractSession.open = async () => {
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, persisted);
    const localBlocks = loaded.getMap("blocks");
    return {
      ...session,
      workspaceId: ws,
      database: async () => ({
        ref: { kind: "block", docId, blockId: "unique-db" },
        loaded: { blocks: localBlocks },
        block: localBlocks.get("unique-db"),
      }),
      entry: (id) => entries.get(id),
      save: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        persisted = Y.encodeStateAsUpdate(loaded);
      },
      close: () => loaded.destroy(),
    };
  };
  try {
    const store = new TaskStore();
    const context = {
      gql: { getConnectionAuth: async () => ({ endpoint: "https://affine.example.com/graphql" }) },
      uploads: { resolve: (value) => value },
    };
    const tasks = ["row-one", "row-two"].map((id) =>
      store.start(ws, () =>
        withSession(context, ws, async (s) => {
          const { block } = await s.database("db");
          await linkRow(s, "db", id, { [block.get("prop:columns").get(0).get("id")]: id });
        }),
      ),
    );
    for (
      let i = 0;
      i < 30 && tasks.some((task) => !["succeeded", "failed"].includes(store.get(task.task_id, ws).status));
      i++
    )
      await new Promise((resolve) => setImmediate(resolve));
    for (const task of tasks)
      assert.equal(store.get(task.task_id, ws).status, "succeeded", JSON.stringify(store.get(task.task_id, ws)));
    const final = new Y.Doc();
    Y.applyUpdate(final, persisted);
    const database = final.getMap("blocks").get("unique-db"),
      unique = database.get("prop:columns").get(1).toJSON();
    const values = database
      .get("sys:children")
      .toArray()
      .map((id) => readCell(database.get("prop:cells"), id, unique));
    assert.deepEqual(values.sort(), [1, 2]);
    final.destroy();
  } finally {
    ContractSession.open = previous;
    doc.destroy();
    metadataDoc.destroy();
  }
}
{
  const sharedGql = {},
    first = new UploadStore(sharedGql),
    second = new UploadStore(sharedGql);
  try {
    await first.create(ws, "first.png", "image/png");
    const secondUpload = await second.create(ws, "second.png", "image/png");
    first.close();
    assert.doesNotThrow(
      () => second.get(secondUpload.file_upload_id, ws),
      "Closing one session must preserve another session's upload.",
    );
  } finally {
    first.close();
    second.close();
  }
}
const remoteUploads = new UploadStore({}, undefined, true);
await assert.rejects(remoteUploads.create(ws, "file.png", "image/png"), /AFFINE_MCP_PUBLIC_BASE_URL/);
remoteUploads.close();
{
  const handlers = {};
  registerPageTools({
    server: {
      registerTool: (name, _config, handler) => {
        handlers[name] = handler;
      },
    },
    workspaceId: ws,
  });
  const originalProfile = process.env.AFFINE_TOOL_PROFILE,
    originalGroups = process.env.AFFINE_DISABLED_GROUPS;
  try {
    for (const env of [
      { AFFINE_TOOL_PROFILE: "authoring", AFFINE_DISABLED_GROUPS: "" },
      { AFFINE_TOOL_PROFILE: "full", AFFINE_DISABLED_GROUPS: "destructive" },
    ]) {
      Object.assign(process.env, env);
      const result = await handlers.affine_update_page({
        page_id: docId,
        command: "replace_content",
        new_str: "",
        allow_deleting_content: true,
        user_confirmed: true,
      });
      assert.equal(result.structuredContent.code, "validation_error");
      assert.match(result.structuredContent.message, /AFFINE_(TOOL_PROFILE|DISABLED_GROUPS)/);
    }
    process.env.AFFINE_TOOL_PROFILE = "full";
    process.env.AFFINE_DISABLED_GROUPS = "docs.database";
    const result = await handlers.affine_create_pages({
      parent: { data_source_id: "db" },
      pages: [{ properties: { title: "Row" } }],
    });
    assert.equal(result.structuredContent.code, "validation_error");
    assert.match(result.structuredContent.message, /docs.database/);
  } finally {
    if (originalProfile === undefined) delete process.env.AFFINE_TOOL_PROFILE;
    else process.env.AFFINE_TOOL_PROFILE = originalProfile;
    if (originalGroups === undefined) delete process.env.AFFINE_DISABLED_GROUPS;
    else process.env.AFFINE_DISABLED_GROUPS = originalGroups;
  }
}
{
  const handlers = {},
    metaDoc = new Y.Doc(),
    meta = metaDoc.getMap("meta"),
    entries = metaDoc.getArray("pages");
  entries.push(
    Array.from(
      { length: 9 },
      (_, i) =>
        new Y.Map([
          ["id", "doc-" + i],
          ["title", "Title " + i],
        ]),
    ),
  );
  const blocks = new Y.Doc().getMap("blocks");
  blocks.set("text", newBlock("affine:paragraph", { text: new Y.Text("body match") }, "text"));
  let active = 0,
    maxActive = 0,
    loads = 0;
  const previous = ContractSession.open;
  ContractSession.open = async () => ({
    ...session,
    workspaceId: ws,
    meta,
    pageRef: (id) => session.ref(id),
    pages: () => entries.toArray(),
    entry: () => entries.get(0),
    close: () => {},
    load: async (id) => {
      loads++;
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        if (id === "doc-4") throw new Error("Corrupt document");
        return { blocks };
      } finally {
        active--;
      }
    },
  });
  registerDiscoveryTools({
    server: {
      registerTool: (name, _config, handler) => {
        handlers[name] = handler;
      },
    },
    workspaceId: ws,
  });
  try {
    const title = await handlers.affine_search({ query: "Title", filter_type: "page" });
    assert.equal(title.structuredContent.results.length, 9);
    assert.equal(loads, 0);
    const body = await handlers.affine_search({ query: "body", filter_type: "page" });
    assert.equal(body.structuredContent.results.length, 8);
    assert.ok(maxActive > 1 && maxActive <= 4);
    const backlinks = await handlers.affine_list_page_backlinks({ page_id: docId });
    assert.equal(backlinks.isError, undefined);
  } finally {
    ContractSession.open = previous;
    metaDoc.destroy();
    blocks.doc.destroy();
  }
}
{
  const doc = new Y.Doc(),
    blocks = doc.getMap("blocks"),
    handlers = {};
  const db = newBlock(
    "affine:database",
    {
      columns: [columnFromInput("Name", { type: "title" }), columnFromInput("Count", { type: "number" })],
      cells: {},
      views: [],
    },
    "view-db",
  );
  blocks.set("view-db", db);
  const view = buildView(db, { name: "Old", type: "table" }, "partial-view");
  db.get("prop:views").push([view]);
  const columns = view.get("columns");
  columns.get(0).set("width", 412);
  view.set("filter", { nativeOnly: "keep" });
  view.set("sort", [{ nativeOnly: "keep" }]);
  const before = view.toJSON(),
    previous = ContractSession.open;
  ContractSession.open = async () => ({
    ...session,
    workspaceId: ws,
    close: () => {},
    save: async () => {},
    database: async () => ({ ref: { kind: "block", docId, blockId: "view-db" }, block: db, loaded: { doc, blocks } }),
  });
  registerDatabaseTools({
    server: {
      registerTool: (name, _config, handler) => {
        handlers[name] = handler;
      },
    },
    workspaceId: ws,
  });
  try {
    const result = await handlers.affine_update_view({ view_id: docId + ":view-db:partial-view", name: "Renamed" });
    assert.equal(result.isError, undefined);
    assert.deepEqual(view.toJSON(), { ...before, name: "Renamed" });
  } finally {
    ContractSession.open = previous;
    doc.destroy();
  }
}
{
  const server = new McpServer({ name: "upload-cleanup-unit", version: "1" });
  registerContractTools(server, {}, { workspaceId: ws });
  const client = new Client({ name: "upload-cleanup-unit", version: "1" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const previous = ContractSession.open;
  ContractSession.open = async () => ({ workspaceId: ws, close: () => {} });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({
      name: "affine_create_file_upload",
      arguments: { filename: "cleanup.png", content_type: "image/png" },
    });
    assert.equal(result.isError, undefined);
    const url = result.structuredContent.upload_url;
    assert.match(url, /^http:\/\/127\.0\.0\.1:/);
    await client.close();
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      fetch(url, { signal: AbortSignal.timeout(1000) }),
      (error) => error.cause?.code === "ECONNREFUSED",
    );
  } finally {
    ContractSession.open = previous;
    await server.close();
  }
}
{
  // AFFiNE 0.27.5 source-scoped blob v1 unit checks: 429/500 propagation, complete HTTP 200 checks, and unattached URLs.
  let manifestStatus = 200;
  let manifestEntries = [];
  let blobStatus = 200;
  let blobHeaders = { "content-type": "application/octet-stream" };
  let blobBody = Buffer.from("ok");
  let gqlStatus = 200;
  const stub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/graphql") {
      res.statusCode = gqlStatus;
      if (gqlStatus === 429) res.setHeader("retry-after", "3");
      res.setHeader("content-type", "application/json");
      res.end(gqlStatus === 200 ? JSON.stringify({ data: { workspace: { blobs: [{ key: "unattached-key", size: 2, mime: "text/plain" }] } } }) : JSON.stringify({ message: "error" }));
      return;
    }
    if (url.pathname.endsWith("/readable-blob-manifest/v1")) {
      res.statusCode = manifestStatus;
      if (manifestStatus === 429) res.setHeader("retry-after", "4");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ version: 1, entries: manifestEntries }));
      return;
    }
    if (url.pathname.includes("/blobs/v1/")) {
      res.statusCode = blobStatus;
      if (blobStatus === 429) res.setHeader("retry-after", "5");
      for (const [k, v] of Object.entries(blobHeaders)) res.setHeader(k, v);
      res.end(req.method === "HEAD" ? undefined : blobBody);
      return;
    }
    res.statusCode = 403;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: "UNSUPPORTED_CLIENT_VERSION", data: { requiredVersion: ">=0.27.0 (source-scoped blob protocol)" } }));
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address();
  const gql = new GraphQLClient({ endpoint: `http://127.0.0.1:${port}/graphql`, bearer: "stub-token" });
  const handlers = {};
  const uploads = new UploadStore(gql);
  const stubDoc = new Y.Doc();
  const previous = ContractSession.open;
  ContractSession.open = async () => ({ workspaceId: ws, meta: stubDoc.getMap("meta"), writeAttempts: 0, close: () => {} });
  registerFileTools({
    server: { registerTool: (name, _config, handler) => { handlers[name] = handler; } },
    gql,
    workspaceId: ws,
    uploads,
  });
  try {
    manifestStatus = 429;
    await assert.rejects(
      findBlobSourceDocs(gql, ws, new Set(["k1"])),
      (err) => err instanceof ContractError && err.code === "rate_limited" && err.retry_after_seconds === 4,
    );
    manifestStatus = 500;
    await assert.rejects(findBlobSourceDocs(gql, ws, new Set(["k1"])), /HTTP 500/);
    gqlStatus = 429;
    await assert.rejects(
      listWorkspaceBlobs(gql, ws),
      (err) => err instanceof ContractError && err.code === "rate_limited",
    );
    gqlStatus = 401;
    await assert.rejects(
      listWorkspaceBlobs(gql, ws),
      (err) => err instanceof ContractError && err.code === "unauthorized",
    );
    gqlStatus = 503;
    manifestStatus = 200;
    manifestEntries = [];
    await assert.rejects(
      handlers.affine_get_file_content({ file_ref: "file://unattached-key" }),
      /503|upstream_unavailable/i,
    );
    gqlStatus = 200;
    manifestStatus = 200;
    manifestEntries = [{ key: "attached-key", mime: "text/plain", size: 2, source: { type: "currentDoc", workspaceId: ws, docId } }];
    // Unattached key must stay unresolved on source-scoped 0.27.5; attached key resolves to /blobs/v1/.
    const urls = await handlers.affine_get_file_download_urls({ references: ["file://attached-key", "file://unattached-key"] });
    assert.equal(urls.isError, undefined);
    assert.equal(urls.structuredContent.files.length, 1);
    assert.equal(urls.structuredContent.files[0].reference, "file://attached-key");
    assert.ok(urls.structuredContent.files[0].url.includes(`/blobs/v1/attached-key?sourceType=currentDoc&docId=${docId}`));
    assert.deepEqual(urls.structuredContent.unresolved, ["file://unattached-key"]);
    // Incomplete downloads (204, 206, ranged 200) must be rejected; complete 200 succeeds.
    for (const [status, headers] of [[204, {}], [206, { "content-range": "bytes 0-0/2" }], [200, { "content-range": "bytes 0-1/2" }]]) {
      blobStatus = status;
      blobHeaders = headers;
      await assert.rejects(
        handlers.affine_get_file_content({ file_ref: "file://attached-key" }),
        new RegExp(`Blob download failed with HTTP ${status}`),
      );
    }
    blobStatus = 429;
    blobHeaders = {};
    const limited = await handlers.affine_get_file_content({ file_ref: "file://attached-key" });
    assert.equal(limited.isError, true);
    assert.equal(limited.structuredContent.code, "rate_limited");
    assert.equal(limited.structuredContent.retry_after_seconds, 5);
    blobStatus = 200;
    blobHeaders = { "content-type": "text/plain" };
    blobBody = Buffer.from("ok");
    const good = await handlers.affine_get_file_content({ file_ref: "file://attached-key" });
    assert.equal(good.isError, undefined);
    assert.equal(good.structuredContent.content, "ok");
  } finally {
    ContractSession.open = previous;
    stubDoc.destroy();
    uploads.close();
    stub.close();
  }
}
console.log(
  "PASS contract units: IDs, opaque pagination, all 19 property codecs, schema option IDs, filters, exact replacements, native Markdown blocks, HTTP 429 errors",
);
