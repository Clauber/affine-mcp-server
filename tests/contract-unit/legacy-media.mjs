// The legacy importer has no media syntax, so replace_doc_with_markdown hands a page with a file tag or a file://
// image to the contract reconciler. It keeps each media block whose Markdown is unchanged, with its ID, as the
// contract writers do, and a paragraph whose text only looks like a file tag stays text. A copy of an uploaded file
// takes the blob the upload stored.
import assert from "node:assert/strict";
import { children } from "../../dist/affine/contractSession.js";
import { fileKey } from "../../dist/contract/keys.js";
import { insertContractBlocks, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { loopback } from "./legacy-loopback.mjs";
import { session } from "./fixture.mjs";

const { call, saved, root, markdown, close } = await loopback();
const media = (doc) =>
  children(doc.getMap("blocks").get("note"))
    .map((id) => doc.getMap("blocks").get(id))
    .filter((b) => ["affine:attachment", "affine:image"].includes(b.get("sys:flavour")))
    .map((b) => ({ id: b.get("sys:id"), flavour: b.get("sys:flavour"), sourceId: b.get("prop:sourceId") }));

const file = '<file src="file://blob-1">clip.mp4</file>',
  image = "![Image](file://blob-2)",
  literal = '\\<file src="file://blob-1"\\>clip.mp4\\</file\\>';
// A finished contract upload names its blob in the workspace metadata, and its block shows the caller's reference.
root.getMap("meta").set(fileKey("upload-1"), "blob-key");
const uploads = { ...session, resolveFile: (ref) => (ref === "file://upload-1" ? "blob-key" : session.resolveFile(ref)) };
const upload = '<file src="file://upload-1">report.pdf</file>';
const { docId, doc, source } = saved([..."AB"].map((t) => `## Task ${t}\n\nContext\n\n${file}\n\n${image}`).join("\n\n") + `\n\n${literal}`, (p) =>
  insertContractBlocks(uploads, p.blocks, p.note, parseContractMarkdown(upload, uploads), children(p.note).length - 1),
);
assert.ok(source.includes(upload), source);
const before = media(doc),
  text = children(doc.getMap("blocks").get("note")).find((id) => doc.getMap("blocks").get(id).get("prop:text")?.toString() === '<file src="file://blob-1">clip.mp4</file>');
assert.equal(before.length, 5);

for (const strict of [true, false]) {
  const same = await call("replace_doc_with_markdown", { docId, markdown: source }, strict);
  assert.deepEqual([same.refused, same.payload.lossy, same.payload.warnings], [false, false, []], JSON.stringify(same.payload));
  assert.deepEqual(media(doc), before, "an identical legacy replacement recreated or converted a media block");
  assert.equal(doc.getMap("blocks").get(text)?.get("sys:flavour"), "affine:paragraph", "the literal file-tag paragraph changed");
  assert.equal(markdown(doc, docId), source);
}

// Another copy of the uploaded file holds the same blob, so it shows the same file, with the blob's type and size.
const copy = await call("replace_doc_with_markdown", { docId, markdown: `${source}\n\n${upload}` }, true);
assert.deepEqual([copy.refused, copy.payload.lossy, copy.payload.warnings], [false, false, []], JSON.stringify(copy.payload));
const after = media(doc);
assert.deepEqual(after.slice(0, 5), before);
assert.deepEqual([after.length, after[5].flavour, after[5].sourceId], [6, "affine:attachment", "blob-key"]);
const added = doc.getMap("blocks").get(after[5].id);
assert.deepEqual([added.get("prop:type"), added.get("prop:size")], ["application/pdf", 9]);
assert.equal(markdown(doc, docId), `${source}\n\n${upload}`);
close();
console.log("PASS legacy replace keeps every unchanged attachment and image block ID, a file-tag text paragraph stays text, and a copy of an upload takes its blob");
