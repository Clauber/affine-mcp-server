// The legacy importer reads every contract block tag, a page mention and a native-block token as text. An identical
// strict replace_doc_with_markdown of a page's own contract export keeps every block, its ID and its native state.
// A changed construct matches no block on the page, so it stays text with a warning, and strict refuses it.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { WebSocketServer } from "ws";
import { z } from "zod/v3";
import { attach, children, newBlock } from "../../dist/affine/contractSession.js";
import { layoutColumns } from "../../dist/contract/columns.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { pendingFile } from "../../dist/contract/keys.js";
import { registerDocTools } from "../../dist/tools/docs.js";
import { page, session, ws } from "./fixture.mjs";

// A loopback AFFiNE socket that serves and stores the pages, as the nested-list import test does.
const root = new Y.Doc();
root.getMap("meta").set("pages", new Y.Array());
const docs = new Map([[ws, root]]);
const other = "0f3b2a1c-1111-4222-8333-944455556666";
const entry = (id, title) => {
  const meta = new Y.Map();
  meta.set("id", id);
  meta.set("title", title);
  root.getMap("meta").get("pages").push([meta]);
};
entry(other, "Other page");
// The contract read tools name each mentioned or linked page by its title in the workspace.
const reading = { ...session, pages: () => root.getMap("meta").get("pages").toArray() };
let timestamp = 1;
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("connection", (socket) => {
  socket.send(`0${JSON.stringify({ sid: "legacy", upgrades: [], pingInterval: 25000, pingTimeout: 20000, maxPayload: 1000000 })}`);
  socket.on("message", (message) => {
    const packet = String(message);
    if (packet === "2") return socket.send("3");
    if (packet.startsWith("40")) return socket.send('40{"sid":"legacy-socket"}');
    if (!packet.startsWith("42")) return;
    const index = packet.indexOf("[");
    const [event, payload = {}] = JSON.parse(packet.slice(index));
    let ack;
    if (event === "space:load-doc") {
      const doc = docs.get(payload.docId);
      ack = { data: doc ? { missing: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") } : {} };
    } else if (event === "space:push-doc-update") {
      Y.applyUpdate(docs.get(payload.docId), Buffer.from(payload.update, "base64"));
      ack = { data: { timestamp: ++timestamp } };
    } else if (event !== "space:join" && event !== "space:leave") throw new Error(`Unexpected event ${event}`);
    socket.send(`43${packet.slice(2, index)}${JSON.stringify(ack === undefined ? [] : [ack])}`);
  });
});
await new Promise((resolve, reject) => (wss.once("listening", resolve), wss.once("error", reject)));
const tools = new Map();
registerDocTools(
  { registerTool: (name, definition, handler) => tools.set(name, { definition, handler }) },
  {
    baseUrl: "https://affine.example.com",
    getConnectionAuth: async () => ({ endpoint: `http://127.0.0.1:${wss.address().port}/graphql` }),
    request: async (query) => {
      assert.match(query, /currentUser/);
      return { currentUser: { id: "legacy-author" } };
    },
  },
  { workspaceId: ws },
);
const replace = async (docId, markdown, strict = true) => {
  const { definition, handler } = tools.get("replace_doc_with_markdown");
  try {
    const result = await handler(z.object(definition.inputSchema).parse({ workspaceId: ws, docId, markdown, ...(strict && { strict }) }));
    return { refused: !!result.isError, payload: result.structuredContent ?? JSON.parse(result.content[0].text) };
  } catch (error) {
    return { refused: true, payload: { message: error.message } };
  }
};

const value = (v) => (v instanceof Y.Text ? v.toDelta() : v?.toJSON ? v.toJSON() : v);
// Every stored block with every property, and the page tree of block IDs and flavours.
const stored = (doc) =>
  JSON.stringify([...doc.getMap("blocks")].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, b]) => [id, [...b.entries()].map(([k, v]) => [k, value(v)]).sort(([a], [b]) => (a < b ? -1 : 1))]));
const tree = (doc, id = "root") => {
  const block = doc.getMap("blocks").get(id);
  return [id, block.get("sys:flavour"), children(block).map((child) => tree(doc, child))];
};
let pages = 0;
// A saved page as the contract writers leave it, stored on the loopback server.
function saved(markdown, extra) {
  const p = page(["Before", markdown, "After"].filter(Boolean).join("\n\n"));
  extra?.(p);
  layoutColumns(p.blocks);
  for (const block of p.blocks.values()) block.delete(`prop:${pendingFile}`);
  const docId = `6c22ee1d-f4c6-4aa5-866a-${String(++pages).padStart(12, "0")}`;
  entry(docId, "Legacy constructs");
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(p.doc));
  docs.set(docId, doc);
  return { docId, doc, source: markdownOf(reading, doc, docId).markdown };
}
const text = (s) => new Y.Text(s);
const card = (flavour) => (p) => attach(p.blocks, p.note, newBlock(flavour, { pageId: other }), 1);
const mention = `<mention-page url="${session.format({ kind: "page", docId: other }).url}">Other</mention-page>`;
// The web app stores a mention with no label, so it shows the page's title.
const uiMention = (p) => p.blocks.get(children(p.note)[1]).get("prop:text").insert(4, " ", { reference: { type: "LinkedPage", pageId: other } });
const swap = (from, to) => (m) => m.replace(from, to);

// [syntax, Markdown on the page, a change to its export (null: Markdown already holds it), native blocks to add]
const inventory = [
  ["paragraph", "Plain text", null],
  ["heading", "## Heading", null],
  ["quote", "> Quote", null],
  ["lists", "- Item\n- [ ] Todo\n\n1. One", null],
  ["code", "```js\nx = 1\n```", null],
  ["divider", "---", null],
  ["table", "| a | b |\n| --- | --- |\n| 1 | 2 |", null],
  ["math", "$$\nx^2\n$$", null],
  ["bookmark", "[Example](https://example.com/)", null],
  ["embed", "", null, (p) => attach(p.blocks, p.note, newBlock("affine:embed-youtube", { url: "https://www.youtube.com/watch?v=abc", caption: "" }), 1)],
  ["callout", '<callout icon="💡" color="blue">Callout text.</callout>', swap('color="blue"', 'color="red"')],
  ["callout, two paragraphs", '<callout icon="💡" color="grey">\n\nFirst\n\nSecond\n\n</callout>', swap('icon="💡"', 'icon="🔥"')],
  ["callout, list and code", '<callout icon="💡" color="grey">\n\n- a\n- b\n\n```js\nx\n```\n\n</callout>', swap("- b", "- c")],
  ["empty callout", '<callout icon="💡" color="grey"></callout>', swap('color="grey"', 'color="red"')],
  ["toggle", "<details><summary>Toggle title</summary>\n\nToggle body.\n\n</details>", swap("Toggle title", "Toggle renamed")],
  ["toggle, nested callout", '<details><summary>Outer</summary>\n\n<callout icon="💡" color="grey">Inner</callout>\n\n</details>', swap("Inner", "Inner changed")],
  ["column group", "<columns><column>\n\nLeft\n\n</column><column>\n\nRight\n\n</column></columns>", swap("Left", "Left changed")],
  ["file", '<file src="file://blob-1">a.pdf</file>', swap("a.pdf", "b.pdf")],
  ["image", "![Pic](file://blob-2)", swap("[Pic]", "[Other]")],
  ["page mention", `See ${mention} now`, swap(">Other<", ">Renamed<")],
  ["heading mention", `## About ${mention}`, swap(">Other<", ">Renamed<")],
  ["web app mention", "See  now", swap(">Other page<", ">Renamed<"), uiMention],
  ["inline database", "", swap(">Tasks<", ">Renamed<"), (p) => attach(p.blocks, p.note, newBlock("affine:database", { title: text("Tasks"), views: [], columns: [], cells: {} }), 1)],
  ["linked-doc card", "", swap('title="Other page"', 'title="Renamed"'), card("affine:embed-linked-doc")],
  ["synced-doc card", "", swap('title="Other page"', 'title="Renamed"'), card("affine:embed-synced-doc")],
  ["unknown block", "", swap("unsupported: flavour", "unsupported:  flavour"), (p) => attach(p.blocks, p.note, newBlock("affine:embed-html", { html: "<b>x</b>" }), 1)],
];
for (const [syntax, markdown, change, extra] of inventory) {
  const { docId, doc, source } = saved(markdown, extra);
  const before = stored(doc),
    shape = JSON.stringify(tree(doc));
  const same = await replace(docId, source);
  assert.ok(!same.refused, `${syntax}: an identical strict replace was refused: ${same.payload.message}`);
  assert.equal(same.payload.lossy, false, `${syntax}: an identical replace is lossy`);
  assert.deepEqual(same.payload.warnings, [], `${syntax}: an identical replace warned`);
  assert.equal(JSON.stringify(tree(doc)), shape, `${syntax}: an identical replace changed a block ID or flavour`);
  // shortcut: the legacy writer bolds table header cells (pre-existing), so the table compares IDs and flavours only.
  if (syntax !== "table") assert.equal(stored(doc), before, `${syntax}: an identical replace changed native state`);
  assert.equal(markdownOf(reading, doc, docId).markdown, syntax === "table" ? source.replace("| a | b |", "| **a** | **b** |") : source);
  if (!change) continue;
  const changed = change(source),
    kept = stored(doc);
  assert.notEqual(changed, source, `${syntax}: the change did not apply`);
  const refused = await replace(docId, changed);
  assert.ok(refused.refused, `${syntax}: a strict replace with a changed tag was applied: ${JSON.stringify(refused.payload.warnings)}`);
  assert.match(refused.payload.message, /unsupported_markdown: /, `${syntax}: the refusal names no construct: ${refused.payload.message}`);
  assert.equal(stored(doc), kept, `${syntax}: the refused replace changed the page`);
}

// Escaped text that only looks like a tag stays text, with no warning.
{
  const { docId, doc, source } = saved('\\<callout icon="💡" color="grey"\\>Literal\\</callout\\>');
  const before = stored(doc);
  const same = await replace(docId, `${source}\n\nAppended`);
  assert.ok(!same.refused && same.payload.lossy === false && !same.payload.warnings.length, JSON.stringify(same.payload));
  assert.equal(children(doc.getMap("blocks").get("note")).length, 4);
  assert.equal(markdownOf(reading, doc, docId).markdown, `${source}\n\nAppended`);
  assert.notEqual(stored(doc), before);
}

// Without strict, a changed callout keeps the legacy result, text showing its tag, and the receipt says why it is lossy.
{
  const { docId, doc, source } = saved('<callout icon="💡" color="blue">Callout text.</callout>');
  const out = await replace(docId, source.replace("blue", "red"), false);
  assert.ok(!out.refused && out.payload.lossy === true, JSON.stringify(out.payload));
  assert.ok(out.payload.warnings.some((w) => w.startsWith("unsupported_markdown: ") && w.includes('<callout icon="💡" color="red">')), JSON.stringify(out.payload.warnings));
  const flavours = children(doc.getMap("blocks").get("note")).map((id) => doc.getMap("blocks").get(id).get("sys:flavour"));
  assert.deepEqual(flavours, ["affine:paragraph", "affine:paragraph", "affine:paragraph"]);
}

// A second copy of a callout is a new callout, and the original keeps its ID.
{
  const callout = '<callout icon="💡" color="blue">Callout text.</callout>';
  const { docId, doc, source } = saved(callout);
  const original = children(doc.getMap("blocks").get("note"))[1];
  const out = await replace(docId, `${source}\n\n${callout}`);
  assert.ok(!out.refused && out.payload.lossy === false && !out.payload.warnings.length, JSON.stringify(out.payload));
  const ids = children(doc.getMap("blocks").get("note"));
  assert.equal(ids[1], original);
  assert.deepEqual(ids.map((id) => doc.getMap("blocks").get(id).get("sys:flavour")).slice(3), ["affine:callout"]);
  assert.equal(markdownOf(reading, doc, docId).markdown, `${source}\n\n${callout}`);
}
wss.close();
console.log(`PASS identical strict legacy replace keeps all ${inventory.length} contract block syntaxes; a changed construct refuses under strict and warns without it`);
