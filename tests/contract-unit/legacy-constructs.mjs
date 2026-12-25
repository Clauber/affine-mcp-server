// The legacy importer reads every contract block tag, a page mention and a native-block token as text. An identical
// strict replace_doc_with_markdown of a page's own contract export keeps every block, its ID and its native state,
// including each table cell's delta. A changed construct matches no block on the page, so it stays text with a
// warning, and strict refuses it.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { cells, inventory, loopback, stored, tree } from "./legacy-loopback.mjs";

const { call, saved, markdown, close } = await loopback();
const replace = (docId, md, strict = true) => call("replace_doc_with_markdown", { docId, markdown: md }, strict);

for (const [syntax, md, change, extra] of inventory) {
  const { docId, doc, source } = saved(md, extra);
  const before = stored(doc),
    cellsBefore = cells(doc),
    shape = JSON.stringify(tree(doc));
  const same = await replace(docId, source);
  assert.ok(!same.refused, `${syntax}: an identical strict replace was refused: ${same.payload.message}`);
  assert.equal(same.payload.lossy, false, `${syntax}: an identical replace is lossy`);
  assert.deepEqual(same.payload.warnings, [], `${syntax}: an identical replace warned`);
  assert.equal(JSON.stringify(tree(doc)), shape, `${syntax}: an identical replace changed a block ID or flavour`);
  assert.deepEqual(cells(doc), cellsBefore, `${syntax}: an identical replace changed a table cell's delta`);
  assert.equal(stored(doc), before, `${syntax}: an identical replace changed native state`);
  assert.equal(markdown(doc, docId), source);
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
  assert.equal(markdown(doc, docId), `${source}\n\nAppended`);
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
  assert.equal(markdown(doc, docId), `${source}\n\n${callout}`);
}
close();
console.log(`PASS identical strict legacy replace keeps all ${inventory.length} contract block syntaxes and every table cell delta; a changed construct refuses under strict and warns without it`);
