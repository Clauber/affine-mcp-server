import { pageIsTrashed } from "../../affine/metadata.js";
import { z } from "zod";
import { ContractTools, str, paging, type ContractContext } from "./context.js";
import { children, pageFor, type ContractSession } from "../../affine/contractSession.js";
import { markdownOf } from "../../contract/markdown.js";
import { rowDocId, propertiesForPage, nativeRow, rowProperties } from "../../contract/database.js";
import { schemaOf } from "../../contract/schema.js";
import { plain } from "../../contract/properties.js";
import { viewResult, findView } from "../../contract/views.js";
import { paginate } from "../../contract/pagination.js";
import { missing, invalid } from "../../contract/errors.js";
import { databaseAttachmentCount, exportWarnings } from "../../contract/attachments.js";
import { sourceIdProp } from "../../contract/keys.js";
import { databaseSourceIdSummary } from "../../contract/relations.js";
function pageChildren(blocks: import("yjs").Map<any>): string[] {
  return children(pageFor(blocks)).flatMap((id) => {
    const block = blocks.get(id);
    return block?.get("sys:flavour") === "affine:note" ? children(block) : [];
  });
}

export async function fetchPage(s: ContractSession, docId: string) {
  const entry = s.entry(docId),
    { doc, blocks } = await s.load(docId),
    content = markdownOf(s, doc, docId);
  const sourceId = entry.get(sourceIdProp);
  return {
    ...s.format({ kind: "page", docId }),
    ...(typeof sourceId === "string" ? { source_id: sourceId } : {}),
    title: entry.get("title") ?? pageFor(blocks).get("prop:title")?.toString() ?? "",
    icon: entry.get("contractIcon") ?? null,
    cover: entry.get("contractCover") ?? null,
    parent: entry.get("contractParent") ?? { workspace_id: s.workspaceId },
    path: entry.get("contractParent")?.page_id ? [entry.get("contractParent").page_id] : [],
    properties: await propertiesForPage(s, docId),
    markdown: content.markdown,
    unknown_block_ids: content.unknown_block_ids,
    last_edited_time: new Date(entry.get("updatedDate") ?? entry.get("createDate") ?? 0).toISOString(),
    truncated: false,
    warnings: exportWarnings(blocks),
  };
}
export function registerReadTools(context: ContractContext) {
  const tools = new ContractTools(context);
  tools.registerTool("affine_fetch", { id: str }, async (s, a) => {
    const ref = s.ref(a.id);
    if (ref.kind === "page") return fetchPage(s, ref.docId);
    if (ref.kind === "view") {
      const { block, view } = await findView(s, a.id);
      return viewResult(s, ref.docId, ref.blockId, view, block);
    }
    const row = await nativeRow(s, a.id);
    if (row)
      return {
        ...s.format(row.ref),
        title: row.row.get("prop:text")?.toString() ?? "",
        icon: null,
        cover: null,
        parent: { data_source_id: row.databaseId },
        path: [],
        properties: rowProperties(s, row.database, row.ref.blockId),
        markdown: "",
        unknown_block_ids: [],
        last_edited_time: new Date(s.entry(row.ref.docId).get("updatedDate") ?? 0).toISOString(),
        truncated: false,
      };
    const { loaded, block } = await s.database(a.id),
      id = s.format(ref),
      schema = schemaOf(block),
      title = block.get("prop:title")?.toString() ?? "",
      relSummary = databaseSourceIdSummary(s, block, loaded.blocks),
      attachCount = databaseAttachmentCount(block),
      warnings = attachCount
        ? [
            {
              code: "ui_export_drops_database_attachments",
              message: `This database holds ${attachCount} Attachment column file(s). affine_fetch keeps file:// references in row properties, but AFFiNE UI Markdown export omits database attachment binaries; keep a doc block reference on the row page for AFFiNE 0.27.5 /blobs/v1/ access.`,
            },
          ]
        : [];
    return {
      ...id,
      database_id: id.id,
      data_source_id: id.id,
      title,
      data_sources: [{ data_source_id: id.id, name: title }],
      views: (block.get("prop:views")?.toArray() ?? []).map((v: any) => viewResult(s, ref.docId, ref.blockId, v, block)),
      schema,
      properties: schema,
      ...(Object.keys(relSummary.source_id_map).length ? { source_id_map: relSummary.source_id_map } : {}),
      ...(relSummary.pending_relations.length ? { pending_relations: relSummary.pending_relations } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  });
  tools.registerTool(
    "affine_get_block_children",
    {
      block_id: str,
      recursive: z.boolean().optional(),
      max_depth: z.number().int().min(0).max(100).optional(),
      ...paging,
    },
    async (s, a) => {
      const ref = s.ref(a.block_id),
        { blocks } = await s.load(ref.docId),
        parent = ref.kind === "page" ? pageFor(blocks) : blocks.get(ref.blockId);
      if (!parent) missing("Block not found.");
      const results: any[] = [],
        seen = new Set<string>();
      const visit = async (id: string, depth: number, docId = ref.docId, currentBlocks = blocks) => {
        const key = s.format({ kind: "block", docId, blockId: id }).id;
        if (seen.has(key)) return;
        seen.add(key);
        const b = currentBlocks.get(id);
        if (!b) return;
        const type = b.get("sys:flavour").replace(/^affine:/, ""),
          linked = rowDocId(b),
          text = b.get("prop:text");
        if ((linked && text?.toDelta?.().length === 1) || type === "embed-linked-doc") {
          const pageId = type === "embed-linked-doc" ? b.get("prop:pageId") : linked;
          const entry = s.pages().find((p) => p.get("id") === pageId);
          if (!entry || pageIsTrashed(entry)) return;
          const isChild = entry.get("contractParent")?.page_id === docId;
          const child = isChild ? await s.load(pageId) : null;
          const childIds = child ? pageChildren(child.blocks) : [];
          results.push({
            ...s.format(isChild ? { kind: "page", docId: pageId } : { kind: "block", docId, blockId: id }),
            ...(isChild ? { block_id: s.format({ kind: "block", docId, blockId: id }).id } : {}),
            type: isChild ? "child_page" : "link_to_page",
            has_children: childIds.length > 0,
            content: { title: entry.get("title") ?? "", page_id: pageId },
          });
          if (a.recursive && depth < (a.max_depth ?? 100) && child)
            for (const childId of childIds) await visit(childId, depth + 1, pageId, child.blocks);
          return;
        }
        const formatted = s.format({ kind: "block", docId, blockId: id });
        results.push({
          ...formatted,
          type: type === "database" ? "child_database" : type,
          has_children: children(b).length > 0,
          content: {
            ...Object.fromEntries(
              [...b.entries()].filter(([k]) => k.startsWith("prop:")).map(([k, v]) => [k.slice(5), plain(v)]),
            ),
            text: b.get("prop:text")?.toString() ?? b.get("prop:title")?.toString() ?? "",
          },
          ...(type === "database"
            ? { child_database_id: formatted.id, database_id: formatted.id, data_source_id: formatted.id }
            : {}),
        });
        if (a.recursive && depth < (a.max_depth ?? 100))
          for (const child of children(b)) await visit(child, depth + 1, docId, currentBlocks);
      };
      for (const id of ref.kind === "page" ? pageChildren(blocks) : children(parent)) await visit(id, 0);
      return paginate(results, a.page_size, a.start_cursor, 100, [
        s.workspaceId,
        "children",
        a.block_id,
        a.recursive,
        a.max_depth,
      ]);
    },
  );
  tools.registerTool(
    "affine_get_page_property",
    { page_id: str, property_id: str.optional(), name: str.optional(), ...paging },
    async (s, a) => {
      const id = s.pageRef(a.page_id).docId,
        properties = await propertiesForPage(s, id),
        key = a.property_id ?? a.name;
      if (!key) invalid("property_id or name is required.");
      const value = properties[key] ?? Object.values(properties).find((p: any) => p.id === key);
      if (!value) missing("Page property not found.");
      const type = value.type,
        payload = value[type] ?? value.value;
      if (Array.isArray(payload)) {
        const page = paginate(payload, 25, a.start_cursor, 25, [s.workspaceId, "property", id, key]);
        return { type, value: page.results, next_cursor: page.next_cursor, has_more: page.has_more };
      }
      return { type, value: payload, next_cursor: null, has_more: false };
    },
  );
}
