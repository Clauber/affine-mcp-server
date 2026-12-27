import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { registerDocTools } from "../dist/tools/docs.js";

const workspaceId = "synthetic-workspace";
const docId = "synthetic-document";
const targetDocId = "synthetic-linked-target";

const root = new Y.Doc();
const doc = new Y.Doc();
const pages = new Y.Array();
root.getMap("meta").set("pages", pages);
pages.push([
  new Y.Map([["id", docId], ["title", "Table Header Contract"], ["updatedDate", 1]]),
  new Y.Map([["id", targetDocId], ["title", "Linked Page Target"], ["updatedDate", 1]]),
]);

const docs = new Map([[workspaceId, root], [docId, doc]]);
const blocks = doc.getMap("blocks");
const docPushes = [];
let timestamp = 1;

function seedBlock(id, flavour, children = []) {
  const block = new Y.Map([
    ["sys:id", id],
    ["sys:flavour", flavour],
    ["sys:version", 1],
    ["sys:children", Y.Array.from(children)],
  ]);
  blocks.set(id, block);
  return block;
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", socket => {
  socket.send('0{"sid":"fixture","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  socket.on("message", message => {
    const packet = String(message);
    if (packet === "2") { socket.send("3"); return; }
    if (packet.startsWith("40")) { socket.send('40{"sid":"fixture"}'); return; }
    if (!packet.startsWith("42")) return;
    const start = packet.indexOf("[");
    const ackId = packet.slice(2, start);
    const [event, params] = JSON.parse(packet.slice(start));
    let ack;
    if (event === "space:join" || event === "space:leave") {
      ack = [];
    } else if (event === "space:load-doc") {
      const target = docs.get(params.docId);
      ack = [{ data: target ? { missing: Buffer.from(Y.encodeStateAsUpdate(target)).toString("base64") } : {} }];
    } else if (event === "space:push-doc-update") {
      assert.ok(docs.has(params.docId), `unexpected docId ${params.docId}`);
      docPushes.push(params.docId);
      Y.applyUpdate(docs.get(params.docId), Buffer.from(params.update, "base64"));
      ack = [{ data: { accepted: true, timestamp: ++timestamp } }];
    } else {
      assert.fail(`Unexpected socket event ${event}`);
    }
    socket.send(`43${ackId}${JSON.stringify(ack)}`);
  });
});

await new Promise((resolve, reject) => {
  wss.once("listening", resolve);
  wss.once("error", reject);
});

const endpoint = `http://127.0.0.1:${wss.address().port}/graphql`;
const gql = {
  async getConnectionAuth() {
    return { endpoint };
  },
  async request(query) {
    if (/currentUser/.test(query)) return { currentUser: { id: "synthetic-author" } };
    throw new Error(`Unexpected GraphQL query: ${query}`);
  },
};

const tools = new Map();
registerDocTools(
  {
    registerTool(name, definition, handler) {
      tools.set(name, { inputSchema: definition.inputSchema, handler });
    },
  },
  gql,
  { workspaceId },
);

async function invoke(name, args = {}) {
  const { inputSchema, handler } = tools.get(name);
  const parsed = z.object(inputSchema).parse({ workspaceId, docId, ...args });
  return handler(parsed, {});
}

async function call(name, args = {}) {
  const result = await invoke(name, args);
  const payload = result.structuredContent ?? JSON.parse(result.content[0].text);
  assert.ok(!result.isError, `${name} failed: ${JSON.stringify(payload)}`);
  return payload;
}

async function readBlock(blockId) {
  const saved = await call("read_doc", { blockIds: [blockId] });
  const block = saved.blocks.find(entry => entry.id === blockId);
  assert.ok(block, `block ${blockId} not found in read_doc`);
  return block;
}

try {
  seedBlock("page", "affine:page", ["note"]);
  seedBlock("note", "affine:note").set("sys:parent", "page");

  const referenceAttributes = { reference: { type: "LinkedPage", pageId: targetDocId } };
  const appendedRefDeltas = [
    { insert: " ", attributes: referenceAttributes },
    { insert: " appended" },
  ];
  const updatedRefDeltas = [
    { insert: " ", attributes: referenceAttributes },
    { insert: " updated" },
  ];

  // 1. Explicit unbolded header deltas stay unbolded on append_block.
  const unboldedHeaderTable = await call("append_block", {
    type: "table",
    rows: 2,
    columns: 1,
    tableData: [["Reference"], ["fallback"]],
    tableCellDeltas: [[[{ insert: "Reference" }]], [appendedRefDeltas]],
  });
  const unboldedBlock = await readBlock(unboldedHeaderTable.blockId);
  assert.deepEqual(
    unboldedBlock.tableCellDeltas,
    [[[{ insert: "Reference" }]], [appendedRefDeltas]],
    "explicit unbolded header deltas must not be auto-bolded",
  );

  // 2. Explicit bold header deltas stay bold on append_block.
  const boldHeaderDeltas = [{ insert: "Bold Header", attributes: { bold: true } }];
  const boldHeaderTable = await call("append_block", {
    type: "table",
    rows: 2,
    columns: 1,
    tableData: [["Bold Header"], ["Body"]],
    tableCellDeltas: [[boldHeaderDeltas], [[{ insert: "Body" }]]],
  });
  const boldBlock = await readBlock(boldHeaderTable.blockId);
  assert.deepEqual(
    boldBlock.tableCellDeltas,
    [[boldHeaderDeltas], [[{ insert: "Body" }]]],
    "explicit bold header deltas must stay bold",
  );

  // 3. Plain tableData header without tableCellDeltas gets auto-bolded.
  const plainTable = await call("append_block", {
    type: "table",
    rows: 2,
    columns: 1,
    tableData: [["Plain Header"], ["Body"]],
  });
  const plainBlock = await readBlock(plainTable.blockId);
  assert.deepEqual(
    plainBlock.tableCellDeltas,
    [[[{ insert: "Plain Header", attributes: { bold: true } }]], [[{ insert: "Body" }]]],
    "plain tableData header without tableCellDeltas must be bold",
  );

  // 4. Rejected LinkedPage update_table_cell pushes nothing and preserves the table identically.
  await call("update_table_cell", {
    blockId: unboldedHeaderTable.blockId,
    row: 1,
    column: 0,
    text: updatedRefDeltas,
  });

  const beforeRejected = await readBlock(unboldedHeaderTable.blockId);
  const expectedPreserved = [[[{ insert: "Reference" }]], [updatedRefDeltas]];
  assert.deepEqual(beforeRejected.tableCellDeltas, expectedPreserved);
  assert.equal(
    beforeRejected.tableCellDeltas[1][0][0]?.attributes?.reference?.pageId,
    targetDocId,
    "pre-rejection LinkedPage cell must reference the target doc",
  );

  const docSnapshotBefore = Y.encodeStateAsUpdate(doc);
  const rootSnapshotBefore = Y.encodeStateAsUpdate(root);
  const pushesBefore = docPushes.length;

  await assert.rejects(
    async () => {
      const result = await invoke("update_table_cell", {
        blockId: unboldedHeaderTable.blockId,
        row: 1,
        column: 0,
        text: [{ insert: "Component register", attributes: referenceAttributes }],
      });
      if (result?.isError) {
        throw new Error(result.content?.[0]?.text ?? "rejected");
      }
    },
    /native reference sentinel/,
  );

  assert.equal(docPushes.length, pushesBefore, "rejected LinkedPage update_table_cell must not push updates");
  assert.deepEqual(Y.encodeStateAsUpdate(doc), docSnapshotBefore, "rejected LinkedPage update_table_cell must not mutate doc");
  assert.deepEqual(Y.encodeStateAsUpdate(root), rootSnapshotBefore, "rejected LinkedPage update_table_cell must not mutate root");

  const afterRejected = await readBlock(unboldedHeaderTable.blockId);
  assert.deepEqual(
    afterRejected.tableCellDeltas,
    beforeRejected.tableCellDeltas,
    "rejected LinkedPage update_table_cell must leave tableCellDeltas unchanged",
  );
  assert.deepEqual(afterRejected.tableCellDeltas, expectedPreserved);
  assert.equal(
    afterRejected.tableCellDeltas[1][0][0]?.attributes?.reference?.pageId,
    targetDocId,
    "post-rejection LinkedPage cell must still reference the target doc",
  );

  console.log("PASS: tableCellDeltas header formatting contract and rejected LinkedPage cell preservation");
} finally {
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  root.destroy();
  doc.destroy();
}
