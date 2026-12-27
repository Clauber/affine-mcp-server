// The legacy importer reads every contract block tag, a page mention and a native-block token as text, so
// replace_doc_with_markdown hands Markdown that holds one to the contract reconciler. An identical strict replace of a
// page's own contract export keeps every block, its ID and its native state, including each table cell's delta. A
// changed construct gets exactly what affine_update_page replace_content gives it: the same blocks, the same Markdown
// and the same refusal. It never becomes text.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { children } from "../../dist/affine/contractSession.js";
import { markdownOf } from "../../dist/contract/markdown.js";
import { replaceMarkdown } from "../../dist/contract/reconcile.js";
import { cells, inventory, loopback, stored, tree } from "./legacy-loopback.mjs";

const { call, saved, markdown, reading, close } = await loopback();
const replace = (docId, md, strict = true) => call("replace_doc_with_markdown", { docId, markdown: md }, strict);
// The page tree, with every block the write created named "new".
const shape = (doc, before) => JSON.stringify(tree(doc), (key, value) => (typeof value === "string" && /^[0-9a-f-]{36}$/.test(value) && !before.has(value) ? "new" : value));

let changes = 0;
for (const [syntax, md, change, extra] of inventory) {
  const { docId, doc, source } = saved(md, extra);
  const before = stored(doc),
    cellsBefore = cells(doc),
    ids = new Set(doc.getMap("blocks").keys()),
    shapeBefore = shape(doc, ids);
  const same = await replace(docId, source);
  assert.ok(!same.refused, `${syntax}: an identical strict replace was refused: ${same.payload.message}`);
  assert.equal(same.payload.lossy, false, `${syntax}: an identical replace is lossy`);
  assert.deepEqual(same.payload.warnings, [], `${syntax}: an identical replace warned`);
  assert.equal(shape(doc, ids), shapeBefore, `${syntax}: an identical replace changed a block ID or flavour`);
  assert.deepEqual(cells(doc), cellsBefore, `${syntax}: an identical replace changed a table cell's delta`);
  assert.equal(stored(doc), before, `${syntax}: an identical replace changed native state`);
  assert.equal(markdown(doc, docId), source);
  if (!change) continue;
  const changed = change(source);
  assert.notEqual(changed, source, `${syntax}: the change did not apply`);
  for (const strict of [true, false]) {
    const { docId, doc } = saved(md, extra);
    // affine_update_page replace_content on a copy of the same page.
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    let expected;
    try {
      expected = { warnings: replaceMarkdown(reading, docId, copy, changed, true).map((w) => `${w.code}: ${w.message}`) };
    } catch (error) {
      expected = { refused: error.message };
    }
    const kept = stored(doc),
      ids = new Set(doc.getMap("blocks").keys());
    const out = await replace(docId, changed, strict);
    const label = `${syntax}, strict ${strict}`;
    const losing = expected.warnings?.filter((w) => /^(native_state_dropped|unsupported_markdown):/.test(w)) ?? [];
    if (expected.refused || (strict && losing.length)) {
      assert.ok(out.refused, `${label}: replace_content refuses, but the legacy replace was applied: ${JSON.stringify(out.payload)}`);
      if (expected.refused) assert.ok(out.payload.message.includes(expected.refused), `${label}: ${out.payload.message}`);
      assert.equal(stored(doc), kept, `${label}: the refused replace changed the page`);
      continue;
    }
    assert.ok(!out.refused, `${label}: refused: ${out.payload.message}`);
    assert.deepEqual(out.payload.warnings, expected.warnings, label);
    assert.equal(out.payload.lossy, losing.length > 0, label);
    assert.equal(shape(doc, ids), shape(copy, ids), `${label}: the blocks differ from replace_content's`);
    assert.equal(markdown(doc, docId), markdownOf(reading, copy, docId).markdown, `${label}: the Markdown differs from replace_content's`);
    assert.equal(markdown(doc, docId), changed, `${label}: the page does not show the changed construct`);
    changes++;
  }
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
console.log(`PASS identical strict legacy replace keeps all ${inventory.length} contract block syntaxes and every table cell delta; ${changes} changed constructs are written as replace_content writes them, and the rest refuse as it does`);
