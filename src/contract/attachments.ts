import * as Y from "yjs";
import type { GraphQLClient } from "../graphqlClient.js";
import { ContractError, contractError, type Warning } from "./errors.js";
import { pendingFile } from "./keys.js";
import { isPlayableVideo, nativeBlockState } from "./nativeState.js";

export type BlobInfo = { type: string; size: number };
export type BlobLookup = (sourceId: string) => Promise<BlobInfo | null>;

/** Lists workspace blob metadata via GraphQL (works on AFFiNE 0.27.5 even before a blob is embedded in a page). */
export async function listWorkspaceBlobs(
  gql: GraphQLClient,
  workspaceId: string,
  options: { fallbackOnUnsupported?: boolean } = {},
): Promise<Map<string, BlobInfo> | null> {
  const result = new Map<string, BlobInfo>();
  let after: string | undefined;
  try {
    for (let page = 0; page < 50; page++) {
      const data = await gql.request<{
        workspace?: { blobs?: Array<{ key?: unknown; size?: unknown; mime?: unknown }> } | null;
      }>(
        "query ContractWorkspaceBlobs($id:String!,$first:Int!,$after:String){workspace(id:$id){blobs(first:$first,after:$after){key size mime}}}",
        { id: workspaceId, first: 1000, ...(after ? { after } : {}) },
      );
      const rows = data?.workspace?.blobs;
      if (!Array.isArray(rows)) {
        if (options.fallbackOnUnsupported) return null;
        throw new Error("Workspace blob listing returned an invalid response.");
      }
      for (const row of rows) {
        if (typeof row?.key !== "string" || !row.key) continue;
        result.set(row.key, {
          type: typeof row.mime === "string" && row.mime.trim() ? row.mime.split(";")[0].trim() : "application/octet-stream",
          size: typeof row.size === "number" && Number.isFinite(row.size) ? row.size : 0,
        });
      }
      if (rows.length < 1000) break;
      const last = rows.at(-1)?.key;
      if (typeof last !== "string" || !last || last === after) break;
      after = last;
    }
    return result;
  } catch (error) {
    const mapped = contractError(error);
    if (mapped && (mapped.code === "unauthorized" || mapped.code === "rate_limited")) throw mapped;
    if (!options.fallbackOnUnsupported) throw error;
    return null;
  }
}

/** Finds readable source docIds for blobs via AFFiNE 0.27.5's readable-blob-manifest/v1 endpoint. */
export async function findBlobSourceDocs(
  gql: GraphQLClient,
  workspaceId: string,
  wantedKeys: ReadonlySet<string>,
): Promise<{ supported: boolean; docByKey: Map<string, string> }> {
  const docByKey = new Map<string, string>();
  if (!wantedKeys.size) return { supported: true, docByKey };
  const auth = await gql.getConnectionAuth();
  let cursor: string | undefined;
  for (let page = 0; page < 200; page++) {
    const url = new URL(`${gql.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/readable-blob-manifest/v1`);
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const res = await fetch(url, {
      headers: auth.headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      await res.body?.cancel();
      return { supported: false, docByKey };
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new ContractError("unauthorized", "AFFiNE file access denied.");
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after")) || 1;
      await res.body?.cancel();
      throw new ContractError("rate_limited", "AFFiNE file lookup rate limited.", retryAfter);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Readable blob manifest failed with HTTP ${res.status}.`);
    }
    const body = (await res.json()) as {
      entries?: Array<{ key?: unknown; source?: { docId?: unknown } | null }>;
      nextCursor?: unknown;
    };
    for (const entry of body.entries ?? []) {
      if (typeof entry?.key === "string" && wantedKeys.has(entry.key) && !docByKey.has(entry.key)) {
        const docId = entry.source?.docId;
        if (typeof docId === "string" && docId) docByKey.set(entry.key, docId);
      }
    }
    if (docByKey.size >= wantedKeys.size) break;
    if (typeof body.nextCursor !== "string" || !body.nextCursor || body.nextCursor === cursor) break;
    cursor = body.nextCursor;
  }
  return { supported: true, docByKey };
}

export function blobLookup(gql: GraphQLClient, workspaceId: string): BlobLookup {
  const cache = new Map<string, Promise<BlobInfo | null>>();
  let listed: Promise<Map<string, BlobInfo> | null> | undefined;
  const head = async (key: string): Promise<BlobInfo | null> => {
    const map = await (listed ??= listWorkspaceBlobs(gql, workspaceId, { fallbackOnUnsupported: true }));
    if (map?.has(key)) return map.get(key)!;
    // Refresh once if a blob was uploaded after the initial listing in the same session.
    if (map) {
      const refreshed = await listWorkspaceBlobs(gql, workspaceId, { fallbackOnUnsupported: true });
      if (refreshed) {
        listed = Promise.resolve(refreshed);
        if (refreshed.has(key)) return refreshed.get(key)!;
      }
    }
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
  const warnings: Warning[] = [];
  const ids = [...blocks.keys()].filter((id) => blocks.get(id)?.get("sys:flavour") === "affine:attachment");
  if (ids.length) {
    warnings.push({
      code: "ui_export_drops_attachments",
      message: `This page holds ${ids.length} file attachment(s) (${ids.join(", ")}). affine_fetch keeps each file and its caption, but AFFiNE's UI Export to Markdown drops them.`,
    });
  }
  const dbAttachCount = [...blocks.values()]
    .filter((b) => b?.get("sys:flavour") === "affine:database")
    .reduce((sum, db) => sum + databaseAttachmentCount(db), 0);
  if (dbAttachCount > 0) {
    warnings.push({
      code: "ui_export_drops_database_attachments",
      message: `This page holds ${dbAttachCount} database Attachment cell file(s). affine_fetch keeps file:// references in row properties, but AFFiNE UI Markdown export omits database attachment binaries; keep a doc block reference on the row page for AFFiNE 0.27.5 /blobs/v1/ access.`,
    });
  }
  return warnings;
}

export function databaseAttachmentCount(db: Y.Map<any>): number {
  const colsRaw = db.get("prop:columns");
  const cols = colsRaw && typeof colsRaw.toJSON === "function" ? colsRaw.toJSON() : Array.isArray(colsRaw) ? colsRaw : [];
  const attachColIds = new Set<string>(cols.filter((c: any) => c?.type === "attachment" && typeof c.id === "string").map((c: any) => c.id));
  if (!attachColIds.size) return 0;
  const cellsRaw = db.get("prop:cells");
  const cells = cellsRaw && typeof cellsRaw.toJSON === "function" ? cellsRaw.toJSON() : (cellsRaw ?? {});
  let count = 0;
  for (const row of Object.values(cells) as any[]) {
    if (!row || typeof row !== "object") continue;
    for (const colId of attachColIds) {
      const val = row[colId]?.value;
      if (val && typeof val === "object") count += Object.keys(val).length;
    }
  }
  return count;
}
