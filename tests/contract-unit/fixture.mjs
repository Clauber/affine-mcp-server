import * as Y from "yjs";
import { attach, newBlock } from "../../dist/affine/contractSession.js";
import { insertContractBlocks, parseContractMarkdown } from "../../dist/contract/markdown.js";
import { parseContractRef, formatContractRef } from "../../dist/contract/ids.js";
// Shared in-memory page fixture for the contract unit tests.
export const ws = "59ac60e0-8e14-4eac-90e5-52d146f2afe5",
  docId = "6c22ee1d-f4c6-4aa5-866a-14644c84dc3a";
export const session = {
  ref: (id) => parseContractRef(id, ws),
  format: (ref) => formatContractRef(ref, ws, "https://affine.example.com"),
  resolveFile: (ref) => ref.replace(/^file:\/\//, ""),
};
export function page(markdown) {
  const doc = new Y.Doc(),
    blocks = doc.getMap("blocks"),
    root = newBlock("affine:page", {}, "root");
  blocks.set("root", root);
  const note = newBlock("affine:note", {}, "note");
  attach(blocks, root, note);
  insertContractBlocks(session, blocks, note, parseContractMarkdown(markdown, session));
  return { doc, blocks, note };
}
