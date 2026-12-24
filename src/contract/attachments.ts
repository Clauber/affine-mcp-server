import * as Y from "yjs";
import type { GraphQLClient } from "../graphqlClient.js";
import { children, type MarkdownSession } from "../affine/contractSession.js";
import type { Warning } from "./errors.js";
import { pendingFile } from "./keys.js";
import { insertContractBlocks, parseContractMarkdown, type MarkdownSpan, type RenderedMarkdown } from "./markdown.js";
import { isPlayableVideo, mediaSystemProps, nativeBlockState } from "./nativeState.js";
import { plain } from "./properties.js";

export type BlobInfo = { type: string; size: number };
export type BlobLookup = (sourceId: string) => Promise<BlobInfo | null>;

export function blobLookup(gql: GraphQLClient, workspaceId: string): BlobLookup {
  const cache = new Map<string, Promise<BlobInfo | null>>();
  const head = async (key: string): Promise<BlobInfo | null> => {
    const auth = await gql.getConnectionAuth();
    const url = `${gql.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/blobs/${encodeURIComponent(key)}`;
    try {
      const res = await fetch(url, { method: "HEAD", headers: auth.headers, redirect: "error", signal: AbortSignal.timeout(10000) });
      if (!res.ok) return null;
      const size = Number(res.headers.get("content-length"));
      return {
        type: res.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream",
        size: Number.isFinite(size) ? size : 0,
      };
    } catch {
      return null;
    }
  };
  return (key) => {
    if (/^https?:/.test(key)) return Promise.resolve(null);
    if (!cache.has(key)) cache.set(key, head(key));
    return cache.get(key)!;
  };
}

/** Gives each attachment the contract created its blob's type and size, and plays videos inline. */
export async function completePendingFiles(blocks: Y.Map<any>, lookup: BlobLookup): Promise<Warning[]> {
  const warnings: Warning[] = [];
  for (const block of [...blocks.values()]) {
    if (!block.get("prop:" + pendingFile)) continue;
    block.delete("prop:" + pendingFile);
    const info = await lookup(String(block.get("prop:sourceId") ?? ""));
    if (!info) {
      warnings.push({
        code: "file_not_found",
        message: `The file of block "${block.get("sys:id")}" (${block.get("prop:name") ?? "file"}) could not be read, so it keeps type application/octet-stream and size 0: AFFiNE shows a file card, and a video will not play inline. Run repair_media once the file is readable.`,
      });
      continue;
    }
    block.set("prop:type", info.type);
    block.set("prop:size", info.size);
    // A recreated block keeps the embed choice it inherited from the block it replaced.
    if (!block.has("prop:embed") && isPlayableVideo(info.type, info.size)) block.set("prop:embed", true);
  }
  return warnings;
}

/**
 * The legacy importer has no media syntax, so it builds a file tag or a file:// image as a text paragraph.
 * Each such paragraph whose Markdown matches a media block on the page becomes a media block, built as the
 * contract writers build it, so reconciliation keeps the old block wherever its place is certain.
 */
export function legacyMedia(
  session: MarkdownSession,
  doc: Y.Doc,
  rendered: RenderedMarkdown,
  built: Y.Doc,
  sources: Map<string, string>,
) {
  const media = new Set<string>();
  const visit = (nodes: MarkdownSpan[]): void =>
    nodes.forEach((node) => {
      if (mediaSystemProps[node.flavour]) media.add(node.ownMarkdown.trim());
      visit(node.children);
    });
  visit(rendered.roots);
  // A copy of an uploaded file takes the blob the page already shows for that reference.
  const files = new Map<string, string>();
  for (const block of doc.getMap<Y.Map<any>>("blocks").values()) {
    const file = plain(block.get("prop:contractFileReference"));
    if (file) files.set(file.reference, file.sourceId);
  }
  const resolving = { ...session, resolveFile: (ref: string) => files.get(ref) ?? session.resolveFile(ref) };
  const blocks = built.getMap<Y.Map<any>>("blocks");
  for (const [id, source] of sources) {
    // A retried plan finds the paragraph already replaced.
    if (!media.has(source) || !blocks.has(id)) continue;
    const parent = [...blocks.values()].find((block) => children(block).includes(id))!,
      index = children(parent).indexOf(id);
    (parent.get("sys:children") as Y.Array<string>).delete(index, 1);
    blocks.delete(id);
    insertContractBlocks(resolving, blocks, parent, parseContractMarkdown(source, resolving), index);
  }
}

type Repaired = { block_id: string; type: string; size: number; embed: boolean; caption: string };

/**
 * Repairs video attachments in place: real type and size from the blob, embed on, and with
 * moveCaptions the plain paragraph right after the video becomes its caption. IDs and sources stay.
 */
export async function repairVideos(
  blocks: Y.Map<any>,
  lookup: BlobLookup,
  blockIds: string[] | undefined,
  moveCaptions: boolean,
) {
  const warnings: Warning[] = [],
    repaired: Repaired[] = [];
  const targets = blockIds ?? [...blocks.keys()].filter((id) => blocks.get(id)?.get("sys:flavour") === "affine:attachment");
  const parentOf = (id: string) =>
    [...blocks.values()].find((b) => (b.get("sys:children") as Y.Array<string> | undefined)?.toArray().includes(id));
  for (const id of targets) {
    const block = blocks.get(id);
    if (block?.get("sys:flavour") !== "affine:attachment") {
      warnings.push({ code: "not_an_attachment", message: `Block "${id}" is not a file attachment; left unchanged.` });
      continue;
    }
    const info = await lookup(String(block.get("prop:sourceId") ?? ""));
    if (!info) {
      warnings.push({ code: "file_not_found", message: `The file of block "${id}" could not be read; left unchanged.` });
      continue;
    }
    if (!isPlayableVideo(info.type, info.size)) {
      // Without explicit IDs, other attachments on the page are not videos to repair.
      if (blockIds) warnings.push({ code: "not_a_video", message: `Block "${id}" holds ${info.type} (${info.size} bytes), not a playable video; left unchanged.` });
      continue;
    }
    block.set("prop:type", info.type);
    block.set("prop:size", info.size);
    block.set("prop:embed", true);
    const parent = parentOf(id),
      siblings = (parent?.get("sys:children") as Y.Array<string> | undefined)?.toArray() ?? [],
      next = blocks.get(siblings[siblings.indexOf(id) + 1]),
      text = next?.get("prop:text");
    if (
      moveCaptions &&
      !block.get("prop:caption") &&
      next?.get("sys:flavour") === "affine:paragraph" &&
      next.get("prop:type") === "text" &&
      text instanceof Y.Text &&
      text.length > 0 &&
      !(next.get("sys:children") as Y.Array<string>)?.length
    ) {
      // A caption is a plain string, so a paragraph with comments, alignment or other native state stays.
      const state = nativeBlockState(next);
      if (state.length)
        warnings.push({
          code: "native_state_preserved",
          message: `Paragraph "${next.get("sys:id")}" after video "${id}" stays a paragraph, not the caption, because a caption cannot hold its ${state.join(", ")}.`,
        });
      else {
        if (text.toDelta().some((delta: any) => delta.attributes))
          warnings.push({ code: "caption_formatting_dropped", message: `Caption of block "${id}" keeps the text of block "${next.get("sys:id")}" without its formatting.` });
        block.set("prop:caption", text.toString());
        (parent!.get("sys:children") as Y.Array<string>).delete(siblings.indexOf(id) + 1, 1);
        blocks.delete(next.get("sys:id"));
      }
    }
    repaired.push({ block_id: id, type: info.type, size: info.size, embed: true, caption: block.get("prop:caption") ?? "" });
  }
  return { repaired, warnings };
}

/** AFFiNE's own Export to Markdown drops attachments and their captions; fetch keeps both. */
export function exportWarnings(blocks: Y.Map<any>): Warning[] {
  const ids = [...blocks.keys()].filter((id) => blocks.get(id)?.get("sys:flavour") === "affine:attachment");
  return ids.length
    ? [
        {
          code: "ui_export_drops_attachments",
          message: `This page holds ${ids.length} file attachment(s) (${ids.join(", ")}). affine_fetch keeps each file and its caption, but AFFiNE's UI Export to Markdown drops them.`,
        },
      ]
    : [];
}
