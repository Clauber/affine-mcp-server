// The legacy importer has no media syntax: it reads a file tag or a file:// image as a text paragraph. A legacy
// replacement still keeps each media block whose Markdown is unchanged, with its ID, as the contract writers do,
// and a paragraph whose text only looks like a file tag stays text.
import assert from "node:assert/strict";
import * as Y from "yjs";
import { attach, children, newBlock } from "../../dist/affine/contractSession.js";
import { insertContractBlocks, markdownOf, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { replaceWithBlocks } from "../../dist/contract/reconcile.js";
import { parseMarkdownToOperations } from "../../dist/markdown/parse.js";
import { docId, page, session } from "./fixture.mjs";

// The blocks the legacy writer builds for headings and paragraphs, with the Markdown each paragraph came from.
function legacyBuild(markdown) {
  const doc = new Y.Doc(),
    blocks = doc.getMap("blocks"),
    root = newBlock("affine:page", {}, "root");
  blocks.set("root", root);
  const note = newBlock("affine:note", {}, "note");
  attach(blocks, root, note);
  const sources = new Map();
  for (const op of parseMarkdownToOperations(markdown).operations) {
    assert.ok(["heading", "paragraph"].includes(op.type), `unexpected legacy operation ${op.type}`);
    const text = new Y.Text();
    text.applyDelta(op.deltas ?? [{ insert: op.text }]);
    const id = attach(blocks, note, newBlock("affine:paragraph", { type: op.type === "heading" ? `h${op.level}` : "text", text }));
    if (op.markdown !== undefined) sources.set(id, op.markdown);
  }
  return { doc, sources };
}
const legacy = (p, markdown) => {
  const built = legacyBuild(markdown);
  try {
    return replaceWithBlocks(session, docId, p.doc, built.doc, built.sources);
  } finally {
    built.doc.destroy();
  }
};
const media = (p) =>
  children(p.note)
    .map((id) => p.blocks.get(id))
    .filter((b) => ["affine:attachment", "affine:image"].includes(b.get("sys:flavour")))
    .map((b) => ({ id: b.get("sys:id"), flavour: b.get("sys:flavour"), sourceId: b.get("prop:sourceId") }));

const file = '<file src="file://same-blob">clip.mp4</file>',
  image = "![Image](file://png-blob)",
  literal = '\\<file src="file://same-blob"\\>clip.mp4\\</file\\>';
const p = page([..."AB"].map((t) => `## Task ${t}\n\nContext\n\n${file}\n\n${image}`).join("\n\n") + `\n\n${literal}`);
// An uploaded file renders the reference the caller used, not its blob key.
const uploads = { ...session, resolveFile: (ref) => (ref === "file://upload-1" ? "blob-key" : session.resolveFile(ref)) };
const upload = '<file src="file://upload-1">report.pdf</file>';
insertContractBlocks(uploads, p.blocks, p.note, parseContractMarkdown(upload, uploads));
const source = markdownOf(session, p.doc, docId).markdown;
assert.ok(source.endsWith(upload), source);
const before = media(p),
  text = children(p.note).find((id) => p.blocks.get(id).get("prop:text")?.toString() === '<file src="file://same-blob">clip.mp4</file>');
assert.equal(before.length, 5);

assert.deepEqual(legacy(p, source), []);
assert.deepEqual(media(p), before, "an identical legacy replacement recreated or converted a media block");
assert.equal(p.blocks.get(text)?.get("sys:flavour"), "affine:paragraph", "the literal file-tag paragraph changed");
assert.equal(markdownOf(session, p.doc, docId).markdown, source);

// Another copy of the uploaded file holds the same blob, so it shows the same file.
assert.deepEqual(legacy(p, `${source}\n\n${upload}`), []);
const after = media(p);
assert.deepEqual(after.slice(0, 5), before);
assert.deepEqual([after.length, after[5].flavour, after[5].sourceId], [6, "affine:attachment", "blob-key"]);
assert.equal(markdownOf(session, p.doc, docId).markdown, `${source}\n\n${upload}`);
p.doc.destroy();
console.log("PASS legacy replace keeps every unchanged attachment and image block ID, and a file-tag text paragraph stays text");
