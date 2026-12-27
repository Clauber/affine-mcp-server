import { writeCoordinator, lockScope } from "../../util/writeCoordinator.js";
import { nativeBlockState } from "../../contract/nativeState.js";
import { editContent, insertAfterSelection, replaceMarkdown } from "../../contract/reconcile.js";
import { readIncomingLinks, withIncomingLinks } from "../../contract/backlinks.js";
import { requireToolGroup } from "../../toolSurface.js";
import { trashKey, parentLinkKey, parentLinkMarker, sourceIdProp } from "../../contract/keys.js";
import {
  createRelationResolveCache,
  recordSourceId,
  validateSourceIdAvailable,
  resolveRelationTarget,
  repairDatabaseRelations,
  syncDualRelationTargets,
  previousRelationIdsForDualSync,
  setDualSyncPending,
  type RelationResolveCache,
} from "../../contract/relations.js";
import { z } from "zod";
import * as Y from "yjs";
import { ContractTools, str, any, object, parent, type ContractContext } from "./context.js";
import {
  ContractSession,
  parentChain,
  attach,
  children,
  newBlock,
  ensureNote,
  pageEndNote,
  pageFor,
  textValue,
  copyBlocksInto,
} from "../../affine/contractSession.js";
import { layoutColumns } from "../../contract/columns.js";
import {
  parseContractMarkdown,
  insertContractBlocks,
  markdownOf,
  unsupportedMarkdownWarnings,
} from "../../contract/markdown.js";
import { columnsOf } from "../../contract/schema.js";
import { propertyCodecs, columnType, inputValue, richText } from "../../contract/properties.js";
import {
  trashDatabase,
  validateRow,
  linkRow,
  propertiesForPage,
  setCell,
  nativeRow,
  duplicateInlineRows,
} from "../../contract/database.js";
import { invalid, type Warning } from "../../contract/errors.js";
import { blobLookup, repairVideos } from "../../contract/attachments.js";
const idList = z.array(str);
export function confirmed(a: any, key: string) {
  if (a.user_confirmed !== true) invalid("user_confirmed: true is required.");
  if (a[key].length > 20) invalid("At most 20 IDs may be processed at once.");
}
export async function withSession<T>(
  context: ContractContext,
  workspaceId: string,
  fn: (s: ContractSession) => Promise<T>,
  scopeWorkspaceId: string | null = workspaceId,
) {
  const { endpoint } = await context.gql.getConnectionAuth();
  return writeCoordinator.run(lockScope(endpoint, scopeWorkspaceId), async () => {
    const s = await ContractSession.open(context.gql, workspaceId);
    s.resolveFile = (reference) => context.uploads.resolve(reference, workspaceId, s.meta);
    s.resolveFileInfo = (reference) => context.uploads.resolveInfo(reference, workspaceId, s.meta);
    try {
      return await fn(s);
    } finally {
      s.close();
    }
  });
}
export async function checkParent(s: ContractSession, p: any) {
  if (!p || Object.keys(p).filter((k) => p[k] !== undefined).length !== 1) invalid("Provide exactly one parent.");
  if (p.workspace_id) {
    if (s.ref(p.workspace_id).docId !== s.workspaceId) invalid("Parent belongs to another workspace.");
    return;
  }
  if (p.page_id) {
    await s.load(s.pageRef(p.page_id).docId);
    return;
  }
  if (p.data_source_id || p.database_id) {
    await s.database(p.data_source_id ?? p.database_id);
    return;
  }
  invalid("Invalid page parent.");
}
export async function linkToPage(s: ContractSession, parentId: string, docId: string) {
  const { blocks } = await s.load(parentId),
    note = pageEndNote(blocks),
    b = newBlock("affine:paragraph", { type: "text", text: textValue(""), [parentLinkMarker]: docId });
  attach(blocks, note, b);
  (b.get("prop:text") as Y.Text).applyDelta([
    { insert: " ", attributes: { reference: { type: "LinkedPage", pageId: docId } } },
  ]);
  s.entry(docId).set("contractParent", { page_id: parentId });
  s.entry(docId).set(parentLinkKey, b.get("sys:id"));
  await s.save(parentId);
}
async function detach(s: ContractSession, docId: string): Promise<Warning[]> {
  const warnings: Warning[] = [];
  const entry = s.entry(docId),
    old = entry.get("contractParent");
  if (!old || old.workspace_id) return warnings;
  const parentId = old.page_id ?? s.ref(old.data_source_id).docId;
  const { blocks } = await s.load(parentId),
    target = entry.get("contractRowId");
  for (const [id, block] of [...blocks]) {
    const text = block.get("prop:text");
    const deltas = text instanceof Y.Text ? text.toDelta() : [];
    const singleReference =
      deltas.length === 1 &&
      deltas[0].insert === " " &&
      deltas[0].attributes?.reference?.type === "LinkedPage" &&
      deltas[0].attributes.reference.pageId === docId &&
      Object.keys(deltas[0].attributes).length === 1 &&
      !children(block).length;
    const marked = id === entry.get(parentLinkKey) || block.get("prop:" + parentLinkMarker) === docId;
    if (marked && id !== target) {
      block.delete("prop:" + parentLinkMarker);
      const state = nativeBlockState(block);
      if (state.length) {
        warnings.push({
          code: "native_state_preserved",
          message: `Kept parent-link block "${id}" because it carries ${state.join(", ")}.`,
        });
        continue;
      }
    }
    if (id === target || (marked && singleReference)) {
      const state = nativeBlockState(block);
      if (state.length)
        warnings.push({
          code: "native_state_dropped",
          message: `Block "${id}" would lose ${state.join(", ")}.`,
        });
      for (const parent of blocks.values()) {
        const array = parent.get("sys:children");
        if (array instanceof Y.Array) {
          const i = array.toArray().indexOf(id);
          if (i >= 0) array.delete(i, 1);
        }
      }
      blocks.delete(id);
    }
  }
  if (old.data_source_id) {
    const { block } = await s.database(old.data_source_id);
    (block.get("prop:cells") as Y.Map<any>).delete(target);
  }
  entry.delete("contractRowId");
  entry.delete(parentLinkKey);
  await s.save(parentId);
  return warnings;
}
function rowCodecContext(
  s: ContractSession,
  warnings: Warning[],
  isMigrationWrite: boolean,
  sharedCache?: RelationResolveCache,
) {
  let cache = sharedCache;
  return {
    resolveFile: s.resolveFile,
    resolveFileInfo: s.resolveFileInfo,
    resolveRelationTarget: (item: any) => {
      cache ??= createRelationResolveCache(s);
      return resolveRelationTarget(s, item, cache);
    },
    warnings,
    isMigrationWrite,
  };
}

function warnUnreferencedAttachments(
  blocks: Y.Map<any>,
  columns: ReturnType<typeof columnsOf>,
  encoded: Record<string, any>,
  warnings: Warning[],
) {
  // Match AFFiNE 0.27.5 doc_blob_refs.rs: only count media blocks reachable from the page root via sys:children.
  const pageBlobKeys = new Set<string>();
  const root = [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:page");
  if (root) {
    const queue = [String(root.get("sys:id") ?? "")];
    const visited = new Set<string>();
    while (queue.length) {
      const id = queue.shift()!;
      if (!id || visited.has(id)) continue;
      visited.add(id);
      const b = blocks.get(id);
      if (!b) continue;
      const flavour = String(b.get("sys:flavour") ?? "");
      if (flavour === "affine:image" || flavour === "affine:attachment") {
        const key = String(b.get("prop:sourceId") ?? "");
        if (key) pageBlobKeys.add(key);
      }
      for (const childId of children(b)) queue.push(childId);
    }
  }
  for (const col of columns) {
    if (columnType(col) !== "files" || !Array.isArray(encoded[col.id])) continue;
    for (const entryFile of encoded[col.id]) {
      if (entryFile?.key && !pageBlobKeys.has(entryFile.key)) {
        warnings.push({
          code: "attachment_blob_unreferenced",
          message: `Property "${col.name}" stores blob "${entryFile.key}" (${entryFile.name}) in the Attachment column without an image/attachment block on the row page. AFFiNE 0.27.5 does not index database cell blobs in doc_blob_refs, so /blobs/v1/ downloads and fresh-browser thumbnails require a block reference on a readable doc.`,
        });
      }
    }
  }
}

export function registerPageTools(context: ContractContext) {
  const tools = new ContractTools(context);
  const createBatch = async (s: ContractSession, a: any) => {
    await checkParent(s, a.parent);
    if (!a.pages.length) invalid("pages must not be empty.");
    const dbId = a.parent.data_source_id ?? a.parent.database_id,
      db = dbId ? await s.database(dbId) : null,
      columns = db ? columnsOf(db.block) : [];
    const plans = [];
    const seenBatchSourceIds = new Set<string>();
    const batchResolveCache = db ? createRelationResolveCache(s) : undefined;
    for (const page of a.pages) {
      if (page.source_id !== undefined) {
        const normalized = validateSourceIdAvailable(s, page.source_id);
        if (seenBatchSourceIds.has(normalized)) {
          invalid(`Duplicate source_id "${normalized}" in the same create_pages request.`);
        }
        seenBatchSourceIds.add(normalized);
      }
      if (page.template_id) await s.load(s.pageRef(page.template_id).docId);
      const previewWarnings: Warning[] = [];
      const encoded = db
        ? validateRow(
            page.properties,
            columns,
            true,
            rowCodecContext(s, previewWarnings, Boolean(page.source_id), batchResolveCache),
          )
        : null;
      const title = db
        ? encoded![columns.find((c) => columnType(c) === "title")!.id]
        : richText(inputValue(page.properties.title ?? page.properties.Title, "title"));
      if (!title) invalid("A non-empty title is required.");
      const markdown =
        page.content_markdown ??
        (page.template_id
          ? markdownOf(s, (await s.load(s.pageRef(page.template_id).docId)).doc, s.pageRef(page.template_id).docId)
              .markdown
          : "");
      const parsed = parseContractMarkdown(markdown, s);
      if (parsed.some((o) => o.type === "database"))
        invalid("New pages cannot reference another page's inline database.");
      plans.push({ page, title, markdown, parsed });
    }
    const pages: any[] = [],
      warnings: Warning[] = plans.flatMap((plan) => unsupportedMarkdownWarnings(plan.page.content_markdown ?? ""));
    for (const plan of plans) {
      let id: string | undefined;
      try {
        const created = await s.create(plan.title);
        id = created.id;
        insertContractBlocks(s, created.loaded.blocks, ensureNote(created.loaded.blocks), plan.parsed);
        warnings.push(...layoutColumns(created.loaded.blocks));
        const entry = s.entry(id);
        if (!dbId) entry.set("contractParent", { workspace_id: s.workspaceId });
        if (!dbId && plan.page.source_id !== undefined) recordSourceId(s, plan.page.source_id, id);
        if (plan.page.icon !== undefined) entry.set("contractIcon", plan.page.icon);
        if (plan.page.cover !== undefined) entry.set("contractCover", plan.page.cover);
        if (!db)
          entry.set(
            "contractProperties",
            Object.fromEntries(
              Object.entries(plan.page.properties).filter(([name]) => !["title", "Title"].includes(name)),
            ),
          );
        await s.save(id);
        if (dbId) {
          const finalEncoded = validateRow(
            plan.page.properties,
            columns,
            true,
            rowCodecContext(s, warnings, Boolean(plan.page.source_id), batchResolveCache),
          );
          warnUnreferencedAttachments(created.loaded.blocks, columns, finalEncoded, warnings);
          await linkRow(s, dbId, id, finalEncoded, warnings, plan.page.source_id);
          if (batchResolveCache) {
            batchResolveCache.activePages.set(id, entry);
            batchResolveCache.allPageIds.add(id);
            const recordedSource = entry.get(sourceIdProp);
            if (typeof recordedSource === "string") batchResolveCache.sourceMap[recordedSource] = id;
          }
        } else if (a.parent.page_id) await linkToPage(s, s.pageRef(a.parent.page_id).docId, id);
        pages.push({
          ...s.format({ kind: "page", docId: id }),
          ...(plan.page.source_id !== undefined ? { source_id: entry.get(sourceIdProp) } : {}),
          properties: await propertiesForPage(s, id),
        });
      } catch (error) {
        if (!pages.length && !id) throw error;
        if (id && !pages.some((page) => page.id === id)) pages.push({ ...s.format({ kind: "page", docId: id }) });
        warnings.push({
          code: "partial_write",
          message: `Page creation stopped${id ? ` after creating ${id}` : ""}. Read back completed pages before retrying.`,
        });
        break;
      }
    }
    return { pages, warnings };
  };
  tools.registerTool(
    "affine_create_pages",
    {
      parent,
      pages: z.array(
        z.object({
          properties: object,
          source_id: str.optional(),
          content_markdown: str.optional(),
          icon: any.optional(),
          cover: any.optional(),
          template_id: str.optional(),
        }),
      ),
      allow_async: z.boolean().optional(),
    },
    async (s, a) => {
      if (a.allow_async && (a.pages.length > 50 || JSON.stringify(a.pages).length > 100000))
        return {
          async_task: context.tasks.start(s.workspaceId, () =>
            withSession(
              context,
              s.workspaceId,
              (t) => createBatch(t, a),
              a.workspace_id ?? context.workspaceId ?? null,
            ),
          ),
        };
      return createBatch(s, a);
    },
  );
  const update = async (s: ContractSession, a: any) => {
    const row = await nativeRow(s, a.page_id);
    if (row) {
      if (a.command === "repair_relations") {
        requireToolGroup("docs.database");
        const rep = await repairDatabaseRelations(
          s,
          { ref: { docId: row.ref.docId, blockId: row.database.get("sys:id") }, loaded: row.loaded, block: row.database },
          new Set([row.ref.blockId]),
        );
        for (const docId of rep.dirtyDocs) if (docId !== row.ref.docId) await s.save(docId);
        if (rep.dirtyDocs.has(row.ref.docId)) await s.save(row.ref.docId);
        return {
          page_id: s.format(row.ref).id,
          repaired_rows: rep.repairedRows,
          resolved_links: rep.resolvedLinks,
          remaining_missing: rep.remainingMissing,
          warnings: rep.warnings,
        };
      }
      if (a.command !== "update_properties") invalid("Native UI rows support update_properties and repair_relations only.");
      if (!a.properties || typeof a.properties !== "object") invalid("properties is required.");
      requireToolGroup("docs.database");
      const warnings: Warning[] = [];
      const columns = columnsOf(row.database),
        encoded = validateRow(a.properties, columns, false, rowCodecContext(s, warnings, false));
      warnUnreferencedAttachments(row.loaded.blocks, columns, encoded, warnings);
      for (const column of columns)
        if (encoded[column.id] !== undefined) {
          setCell(row.database.get("prop:cells"), row.ref.blockId, column, encoded[column.id]);
          if (columnType(column) === "title") row.row.set("prop:text", textValue(encoded[column.id]));
        }
      await s.save(row.ref.docId);
      return { page_id: s.format(row.ref).id, warnings };
    }
    const ref = s.pageRef(a.page_id),
      entry = s.entry(ref.docId),
      loaded = await s.load(ref.docId),
      warnings: Warning[] = [];
    const dirtyDocs = new Set<string>();
    let repaired: any[] | undefined;
    const linked = <T>(write: () => T) =>
      withIncomingLinks(
        s,
        ref.docId,
        () => readIncomingLinks(s.socket, s.workspaceId, ref.docId, { pageIds: s.pages().map((p) => p.get("id")), open: s.loaded }),
        write,
      );
    let crossDocUpdateOps:
      | {
          dbDocId: string;
          cells: Y.Map<any>;
          rowId: string;
          ops: Array<{ col: ReturnType<typeof columnsOf>[number]; prevIds: string[]; resolvedIds: string[]; removedIds: string[] }>;
        }
      | undefined;
    switch (a.command) {
      case "update_properties": {
        if (!a.properties || typeof a.properties !== "object") invalid("properties is required.");
        if (a.source_id !== undefined) recordSourceId(s, a.source_id, ref.docId);
        const parent = entry.get("contractParent");
        if (parent?.data_source_id) {
          requireToolGroup("docs.database");
          const { block, ref: dbRef } = await s.database(parent.data_source_id),
            columns = columnsOf(block),
            rowId = entry.get("contractRowId"),
            cells = block.get("prop:cells") as Y.Map<any>,
            encoded = validateRow(
              a.properties,
              columns,
              false,
              rowCodecContext(s, warnings, Boolean(a.source_id || entry.get(sourceIdProp))),
            );
          warnUnreferencedAttachments(loaded.blocks, columns, encoded, warnings);
          const pendingCrossOps: Array<{ col: (typeof columns)[number]; prevIds: string[]; resolvedIds: string[]; removedIds: string[] }> = [];
          for (const c of columns)
            if (encoded[c.id] !== undefined) {
              const prevIds =
                columnType(c) === "relation" && c.data?.dualPropertyName
                  ? previousRelationIdsForDualSync(s, cells, rowId, c)
                  : [];
              setCell(cells, rowId, c, encoded[c.id]);
              if (columnType(c) === "title") {
                entry.set("title", encoded[c.id]);
                pageFor(loaded.blocks).set("prop:title", textValue(encoded[c.id]));
              }
              if (columnType(c) === "relation" && c.data?.dualPropertyName) {
                const val = encoded[c.id];
                const resolvedIds = (Array.isArray(val) ? val : (val?.resolved ?? []))
                  .map((x: any) => x?.id)
                  .filter((x: any): x is string => typeof x === "string");
                const resolvedSet = new Set(resolvedIds);
                const removedIds = prevIds.filter((id) => !resolvedSet.has(id));
                let targetDocId: string | undefined;
                try {
                  targetDocId = c.data.relationTarget ? s.ref(c.data.relationTarget).docId : undefined;
                } catch {
                  targetDocId = undefined;
                }
                if (targetDocId === dbRef.docId) {
                  const synced = await syncDualRelationTargets(s, c, ref.docId, prevIds, resolvedIds, dirtyDocs, warnings);
                  if (!synced) setDualSyncPending(cells, rowId, c.id, { add_ids: resolvedIds, remove_ids: removedIds });
                } else if (resolvedIds.length || removedIds.length) {
                  // Two-phase WAL for cross-doc dual updates: commit forward db with pending marker first.
                  setDualSyncPending(cells, rowId, c.id, { add_ids: resolvedIds, remove_ids: removedIds });
                  pendingCrossOps.push({ col: c, prevIds, resolvedIds, removedIds });
                }
              }
            }
          if (pendingCrossOps.length) {
            crossDocUpdateOps = { dbDocId: dbRef.docId, cells, rowId, ops: pendingCrossOps };
          }
          dirtyDocs.add(dbRef.docId);
        } else {
          const props = { ...(entry.get("contractProperties") ?? {}) };
          for (const [name, value] of Object.entries(a.properties)) {
            if (name === "title" || name === "Title") {
              const title = richText(inputValue(value, "title"));
              if (!title) invalid("Title cannot be empty.");
              entry.set("title", title);
              pageFor(loaded.blocks).set("prop:title", textValue(title));
            } else props[name] = value;
          }
          entry.set("contractProperties", props);
        }
        if (a.icon !== undefined) entry.set("contractIcon", a.icon);
        if (a.cover !== undefined) entry.set("contractCover", a.cover);
        break;
      }
      case "update_content": {
        if (!Array.isArray(a.content_updates)) invalid("content_updates is required.");
        let changed = false;
        const onUpdate = () => {
          changed = true;
        };
        loaded.doc.on("update", onUpdate);
        try {
          warnings.push(...(await linked(() => editContent(s, ref.docId, loaded.doc, a.content_updates))));
        } finally {
          loaded.doc.off("update", onUpdate);
        }
        if (!changed) return { page_id: ref.docId, warnings };
        break;
      }
      case "replace_content": {
        if (typeof a.new_str !== "string") invalid("new_str is required.");
        const newMarkdown = a.new_str;
        if (a.allow_deleting_content === true && a.user_confirmed !== true)
          invalid("Destructive replacement requires user_confirmed: true.");
        const preview = new Y.Doc();
        try {
          Y.applyUpdate(preview, Y.encodeStateAsUpdate(loaded.doc));
          warnings.push(
            ...(await linked(() => replaceMarkdown(s, ref.docId, preview, newMarkdown, a.allow_deleting_content === true))),
          );
        } finally {
          preview.destroy();
        }
        if (a.allow_deleting_content === true) {
          const removed = [...loaded.blocks.entries()]
            .filter(([, block]) => block.get("sys:flavour") === "affine:database")
            .filter(([blockId]) => {
              const db = s.format({ kind: "block", docId: ref.docId, blockId });
              return !newMarkdown.includes(db.id) && !newMarkdown.includes(db.url);
            });
          for (const [blockId] of removed) {
            const trash = await trashDatabase(s, s.format({ kind: "block", docId: ref.docId, blockId }).id);
            dirtyDocs.add(trash.holdingDocId);
          }
          for (const page of s.pages())
            if (page.get("contractParent")?.page_id === ref.docId && !newMarkdown.includes(page.get("id"))) {
              page.set("trash", true);
              page.set("trashDate", Date.now());
              page.delete("inTrash");
            }
        }
        await linked(() => replaceMarkdown(s, ref.docId, loaded.doc, newMarkdown, a.allow_deleting_content === true));
        break;
      }
      case "insert_content_after": {
        if (typeof a.selection !== "string" || !a.selection || typeof a.new_str !== "string")
          invalid("selection and new_str are required.");
        warnings.push(...(await linked(() => insertAfterSelection(s, ref.docId, loaded.doc, a.selection, a.new_str))));
        if (warnings.some((w) => w.code === "no_match")) return { page_id: ref.docId, warnings };
        break;
      }
      case "repair_media": {
        const ids = a.block_ids?.map((id: string) => {
          if (loaded.blocks.has(id)) return id;
          const block = s.ref(id);
          if (block.kind !== "block" || block.docId !== ref.docId) invalid(`Block "${id}" is not on this page.`);
          return block.blockId;
        });
        const result = await repairVideos(loaded.blocks, (s.blobs ??= blobLookup(s.gql, s.workspaceId)), ids, a.move_captions === true);
        warnings.push(...result.warnings);
        repaired = result.repaired.map((r) => ({ ...r, block_id: s.format({ kind: "block", docId: ref.docId, blockId: r.block_id }).id }));
        if (!repaired.length) return { page_id: ref.docId, repaired, warnings };
        break;
      }
      case "repair_relations": {
        requireToolGroup("docs.database");
        const parent = entry.get("contractParent");
        let repairedRows = 0;
        let resolvedLinks = 0;
        const remainingMissing: Array<{ row_id: string; property: string; source_id: string }> = [];
        if (parent?.data_source_id) {
          const db = await s.database(parent.data_source_id);
          const rep = await repairDatabaseRelations(s, db, new Set([String(entry.get("contractRowId"))]));
          repairedRows += rep.repairedRows;
          resolvedLinks += rep.resolvedLinks;
          remainingMissing.push(...rep.remainingMissing);
          warnings.push(...rep.warnings);
          for (const d of rep.dirtyDocs) dirtyDocs.add(d);
        } else {
          for (const [blockId, block] of loaded.blocks) {
            if (block.get("sys:flavour") !== "affine:database") continue;
            const rep = await repairDatabaseRelations(s, { ref: { docId: ref.docId, blockId }, loaded, block });
            repairedRows += rep.repairedRows;
            resolvedLinks += rep.resolvedLinks;
            remainingMissing.push(...rep.remainingMissing);
            warnings.push(...rep.warnings);
            for (const d of rep.dirtyDocs) dirtyDocs.add(d);
          }
        }
        const primaryRepairDocId = parent?.data_source_id ? s.ref(parent.data_source_id).docId : ref.docId;
        for (const docId of dirtyDocs) if (docId !== primaryRepairDocId) await s.save(docId);
        if (dirtyDocs.has(primaryRepairDocId)) await s.save(primaryRepairDocId);
        return {
          page_id: ref.docId,
          repaired_rows: repairedRows,
          resolved_links: resolvedLinks,
          remaining_missing: remainingMissing,
          warnings,
        };
      }
      default:
        invalid("Unknown update command.");
    }
    dirtyDocs.add(ref.docId);
    for (const docId of dirtyDocs) await s.save(docId);
    if (crossDocUpdateOps) {
      const reverseDirtyDocs = new Set<string>();
      const syncedCols: ReturnType<typeof columnsOf> = [];
      for (const op of crossDocUpdateOps.ops) {
        const synced = await syncDualRelationTargets(s, op.col, ref.docId, op.prevIds, op.resolvedIds, reverseDirtyDocs, warnings);
        if (synced) syncedCols.push(op.col);
      }
      for (const revDocId of reverseDirtyDocs) {
        if (revDocId !== crossDocUpdateOps.dbDocId) await s.save(revDocId);
      }
      if (syncedCols.length) {
        for (const col of syncedCols) setDualSyncPending(crossDocUpdateOps.cells, crossDocUpdateOps.rowId, col.id, undefined);
        await s.save(crossDocUpdateOps.dbDocId);
      }
    }
    return { page_id: ref.docId, ...(repaired ? { repaired } : {}), warnings };
  };
  tools.registerTool(
    "affine_update_page",
    {
      page_id: str,
      // repair_media plays existing video attachments inline in place; repair_relations resolves deferred links in place.
      command: z.enum([
        "update_properties",
        "update_content",
        "replace_content",
        "insert_content_after",
        "repair_media",
        "repair_relations",
      ]),
      source_id: str.optional(),
      block_ids: z.array(str).optional(),
      move_captions: z.boolean().optional(),
      properties: object.optional(),
      icon: any.optional(),
      cover: any.optional(),
      content_updates: z
        .array(z.object({ old_str: str, new_str: str, replace_all_matches: z.boolean().optional() }))
        .optional(),
      new_str: str.optional(),
      selection: str.optional(),
      allow_deleting_content: z.boolean().optional(),
      user_confirmed: z.boolean().optional(),
      allow_async: z.boolean().optional(),
    },
    async (s, a) => {
      if (a.allow_async && JSON.stringify(a).length > 100000)
        return {
          async_task: context.tasks.start(s.workspaceId, () =>
            withSession(context, s.workspaceId, (t) => update(t, a), a.workspace_id ?? context.workspaceId ?? null),
          ),
        };
      return update(s, a);
    },
  );
  tools.registerTool(
    "affine_append_blocks",
    { block_id: str, children: z.array(any), after: str.optional() },
    async (s, a) => {
      if (a.children.length > 100) invalid("append_blocks accepts at most 100 children.");
      const ref = s.ref(a.block_id),
        { blocks } = await s.load(ref.docId),
        // On a page split by column groups, the page's text ends in its last text note.
        after = a.after ? s.ref(a.after) : undefined,
        target =
          ref.kind !== "page"
            ? blocks.get(ref.blockId)
            : after?.kind === "block"
              ? [...blocks.values()].find((b) => b.get("sys:flavour") === "affine:note" && children(b).includes(after.blockId))
              : pageEndNote(blocks);
      if (!target) invalid("Target block not found.");
      if (target.get("sys:flavour") === "affine:database") requireToolGroup("docs.database");
      const translate = (b: any): any => {
        const type = b.type ?? "paragraph",
          body = b[type] ?? b;
        const text =
          typeof b.content === "string"
            ? b.content
            : typeof b.text === "string"
              ? b.text
              : richText(body.rich_text ?? body.text ?? "");
        if (["image", "file"].includes(type)) {
          const source =
            body.external?.url ??
            body.file?.url ??
            body.url ??
            body.source ??
            (body.file_upload?.id ? `file://${body.file_upload.id}` : null);
          if (!source) invalid("Media requires a URL or upload reference.");
          return {
            type,
            source,
            caption: richText(body.caption ?? b.caption ?? ""),
            name: body.name ?? b.name ?? "file",
          };
        }
        const aliases: Record<string, any> = {
          heading_1: { type: "heading", level: 1 },
          heading_2: { type: "heading", level: 2 },
          heading_3: { type: "heading", level: 3 },
          bulleted_list_item: { type: "list", style: "bulleted" },
          numbered_list_item: { type: "list", style: "numbered" },
          to_do: { type: "list", style: "todo", checked: body.checked ?? false },
          toggle: { type: "toggle" },
          quote: { type: "quote" },
        };
        return {
          ...body,
          ...(aliases[type] ?? { type }),
          icon: body.icon?.emoji ?? body.icon?.unicode ?? body.icon,
          color: body.color?.replace(/_background$/, ""),
          text,
          children: (b.children ?? body.children ?? []).map(translate),
        };
      };
      const operations = a.children.map(translate);
      let index: number | undefined;
      if (after) {
        if (after.kind === "page") invalid("after must identify a child block.");
        index = children(target).indexOf(after.blockId);
        if (index < 0) invalid("after is not a child of block_id.");
        index++;
      }
      const ids = insertContractBlocks(s, blocks, target, operations, index);
      const warnings = layoutColumns(blocks);
      await s.save(ref.docId);
      return {
        results: ids.map((id) => ({
          ...s.format({ kind: "block", docId: ref.docId, blockId: id }),
          type: blocks
            .get(id)
            ?.get("sys:flavour")
            ?.replace(/^affine:/, ""),
        })),
        warnings,
      };
    },
  );
  tools.registerTool("affine_move_pages", { page_ids: idList, new_parent: parent }, async (s, a) => {
    await checkParent(s, a.new_parent);
    const ids = a.page_ids.map((id: string) => s.pageRef(id).docId),
      dbId = a.new_parent.data_source_id ?? a.new_parent.database_id;
    for (const id of ids) {
      if (s.entry(id).get("contractParent")?.data_source_id) {
        requireToolGroup("docs.database");
      }
      s.entry(id);
      const parentId = a.new_parent.page_id ?? a.new_parent.data_source_id ?? a.new_parent.database_id;
      if (parentId && parentChain(s, s.ref(parentId).docId).some((page) => page.get("id") === id))
        invalid("Moving would create a page cycle.");
    }
    const moved: any[] = [],
      warnings: Warning[] = [];
    for (const id of ids) {
      let encoded: any = null;
      if (dbId) {
        const { block } = await s.database(dbId),
          columns = columnsOf(block),
          props = await propertiesForPage(s, id),
          compatible = Object.fromEntries(
            columns
              .filter((c) => {
                const type = columnType(c);
                return type && !propertyCodecs[type].readOnly;
              })
              .filter((c) => props[c.name])
              .map((c) => [c.name, props[c.name]]),
          );
        compatible[columns.find((c) => columnType(c) === "title")!.name] = s.entry(id).get("title");
        encoded = validateRow(compatible, columns, true, { resolveFile: s.resolveFile, resolveFileInfo: s.resolveFileInfo });
      }
      try {
        warnings.push(...(await detach(s, id)));
        if (dbId) await linkRow(s, dbId, id, encoded);
        else if (a.new_parent.page_id) await linkToPage(s, s.pageRef(a.new_parent.page_id).docId, id);
        else s.entry(id).set("contractParent", { workspace_id: s.workspaceId });
        await s.saveMeta();
        moved.push({ ...s.format({ kind: "page", docId: id }), parent: s.entry(id).get("contractParent") });
      } catch (error) {
        if (!moved.length) throw error;
        warnings.push({ code: "partial_write", message: "Some pages moved. Read back page parents before retrying." });
        break;
      }
    }
    return { moved, warnings };
  });
  tools.registerTool("affine_duplicate_page", { page_id: str }, async (s, a) => {
    const docId = s.pageRef(a.page_id).docId;
    const source = await s.load(docId);
    if (
      s.entry(docId).get("contractParent")?.data_source_id ||
      [...source.blocks.values()].some((b) => b.get("sys:flavour") === "affine:database")
    ) {
      requireToolGroup("docs.database");
    }
    return {
      async_task: context.tasks.start(s.workspaceId, () =>
        withSession(
          context,
          s.workspaceId,
          async (t) => {
            const source = await t.load(docId),
              entry = t.entry(docId),
              copy = await t.create(entry.get("title") ?? "Untitled");
            copyBlocksInto(source.blocks, copy.loaded.blocks);
            await duplicateInlineRows(t, docId, copy.id);
            for (const key of ["contractIcon", "contractCover", "contractProperties"])
              if (entry.has(key)) t.entry(copy.id).set(key, entry.get(key));
            await t.save(copy.id);
            const parent = entry.get("contractParent");
            if (parent?.data_source_id) {
              const { block } = await t.database(parent.data_source_id),
                columns = columnsOf(block),
                properties = await propertiesForPage(t, docId);
              const writable = Object.fromEntries(
                columns
                  .filter((c) => {
                    const type = columnType(c);
                    return type && !propertyCodecs[type].readOnly;
                  })
                  .map((c) => [c.name, properties[c.name]]),
              );
              await linkRow(
                t,
                parent.data_source_id,
                copy.id,
                validateRow(writable, columns, true, { resolveFile: t.resolveFile, resolveFileInfo: t.resolveFileInfo }),
              );
            }
            if (parent?.page_id) await linkToPage(t, parent.page_id, copy.id);
            return { ...t.format({ kind: "page", docId: copy.id }), warnings: [] };
          },
          a.workspace_id ?? context.workspaceId ?? null,
        ),
      ),
    };
  });
  tools.registerTool(
    "affine_delete_pages",
    { page_ids: idList, user_confirmed: z.boolean().optional() },
    async (s, a) => {
      confirmed(a, "page_ids");
      const ids = a.page_ids.map((id: string) => s.pageRef(id).docId);
      ids.forEach((id: string) => s.entry(id, true));
      for (const id of ids) {
        const p = s.entry(id, true);
        p.set("trash", true);
        p.set("trashDate", Date.now());
        p.delete("inTrash");
      }
      await s.saveMeta();
      return { trashed: ids, warnings: [] };
    },
  );
  tools.registerTool(
    "affine_restore_pages",
    { page_ids: idList, user_confirmed: z.boolean().optional() },
    async (s, a) => {
      confirmed(a, "page_ids");
      const refs = a.page_ids.map((id: string) => s.ref(id));
      for (const ref of refs) {
        if (ref.kind === "page") s.entry(ref.docId, true);
        else {
          const id = s.format(ref).id;
          if (!s.meta.get(trashKey(id))) invalid("Database is not in trash.");
        }
      }
      const restored = [];
      for (const ref of refs) {
        if (ref.kind === "page") {
          const p = s.entry(ref.docId, true);
          p.set("trash", false);
          p.delete("trashDate");
          p.delete("inTrash");
          restored.push(ref.docId);
          continue;
        }
        const id = s.format(ref).id,
          trash = s.meta.get(trashKey(id)),
          holding = await s.load(trash.docId, true),
          target = await s.load(ref.docId);
        const clone = (blockId: string) => {
          const b = holding.blocks.get(blockId);
          target.blocks.set(blockId, b.clone());
          children(b).forEach(clone);
        };
        clone(ref.blockId);
        const p = target.blocks.get(trash.parentBlockId) ?? ensureNote(target.blocks),
          a = p.get("sys:children") as Y.Array<string>;
        a.insert(Math.min(trash.index, a.length), [ref.blockId]);
        s.meta.delete(trashKey(id));
        await s.save(ref.docId);
        restored.push(id);
      }
      await s.saveMeta();
      return { restored, warnings: [] };
    },
  );
  tools.registerTool("affine_get_async_task", { task_id: str }, async (s, a) =>
    context.tasks.get(a.task_id, s.workspaceId),
  );
}
