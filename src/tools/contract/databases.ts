import { pageIsTrashed } from "../../affine/metadata.js";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import * as Y from "yjs";
import { ContractTools, str, any, object, parent, paging, type ContractContext } from "./context.js";
import { attach, children, newBlock, pageEndNote, textValue } from "../../affine/contractSession.js";
import { columnFromInput, columnsOf, schemaOf, validateColumns, yValue } from "../../contract/schema.js";
import { columnType, optionsFor, plain, propertyCodecs, type Column } from "../../contract/properties.js";
import { trashDatabase, readCell, rowProperties, rowDocId, promoteTitleRows } from "../../contract/database.js";
import { repairDatabaseRelations } from "../../contract/relations.js";
import {
  collectFilterReferences,
  collectNativeFilterReferences,
  compileFilter,
  compileSorts,
  contractFilterMatchesNative,
} from "../../contract/filters.js";
import {
  buildView,
  viewResult,
  findView,
  orderViewColumns,
  setTitleColumn,
  mergeGroupProperties,
  resetGroupPropertiesOrder,
  isDefaultGroupOrder,
  liveOptionGroupEntries,
  hasExplicitManualOrder,
} from "../../contract/views.js";
import { paginate } from "../../contract/pagination.js";
import { invalid, type Warning } from "../../contract/errors.js";
import { confirmed, checkParent } from "./pages.js";
import type { ContractSession } from "../../affine/contractSession.js";

async function withPeopleOptions(s: ContractSession, spec: any) {
  if (spec?.type !== "people") return spec;
  const { workspace } = await s.gql.request<any>(
    "query ContractPropertyMembers($id:String!){workspace(id:$id){members{id name}}}",
    { id: s.workspaceId },
  );
  return { ...spec, options: workspace.members.map((m: any) => ({ id: m.id, name: m.name })) };
}

export function registerDatabaseTools(context: ContractContext) {
  const tools = new ContractTools(context);
  tools.registerTool(
    "affine_create_database",
    {
      parent,
      title: str,
      is_inline: z.boolean(),
      properties: object,
      initial_view: any.optional(),
      position: z
        .object({
          after_block_id: str.optional(),
          before_block_id: str.optional(),
        })
        .optional(),
    },
    async (s, a) => {
      if (a.is_inline !== true || !a.parent.page_id) invalid("Databases must be inline in a parent page.");
      await checkParent(s, a.parent);
      const columns: ReturnType<typeof columnFromInput>[] = [],
        warnings: Warning[] = [];
      for (const [name, spec] of Object.entries(a.properties))
        columns.push(columnFromInput(name, await withPeopleOptions(s, spec), undefined, warnings));
      validateColumns(columns);
      const docId = s.pageRef(a.parent.page_id).docId,
        { blocks } = await s.load(docId);
      let container: Y.Map<any> = pageEndNote(blocks);
      let insertIndex: number | undefined;
      if (a.position !== undefined) {
        const hasAfter = a.position.after_block_id !== undefined;
        const hasBefore = a.position.before_block_id !== undefined;
        if (hasAfter === hasBefore) invalid("position requires exactly one of after_block_id or before_block_id.");
        const rawAnchor = (hasAfter ? a.position.after_block_id : a.position.before_block_id)!;
        let anchorBlockId = rawAnchor;
        if (!blocks.has(anchorBlockId)) {
          const anchorRef = s.ref(rawAnchor);
          if (anchorRef.kind !== "block" || anchorRef.docId !== docId)
            invalid(`Anchor block "${rawAnchor}" is not on the parent page.`);
          anchorBlockId = anchorRef.blockId;
        }
        // AFFiNE 0.27.5 database-model.ts declares `affine:note` as the sole valid parent of `affine:database`.
        const ALLOWED_DB_PARENTS = new Set(["affine:note"]);
        const hostParent = [...blocks.values()].find(
          (b) => b.get("sys:flavour") !== "affine:page" && children(b).includes(anchorBlockId),
        );
        if (!hostParent) invalid(`Anchor block "${rawAnchor}" was not found in a page container.`);
        if (!ALLOWED_DB_PARENTS.has(String(hostParent.get("sys:flavour") ?? ""))) {
          invalid(
            `Anchor block "${rawAnchor}" sits inside "${hostParent.get("sys:flavour")}", which cannot host an inline database.`,
          );
        }
        // Reject anchors nested anywhere inside another database or edgeless surface.
        let cursorId = String(hostParent.get("sys:id") ?? "");
        const visited = new Set<string>();
        while (cursorId && !visited.has(cursorId)) {
          visited.add(cursorId);
          const parentBlock = [...blocks.values()].find((b) => children(b).includes(cursorId));
          if (!parentBlock) break;
          const parentFlavour = String(parentBlock.get("sys:flavour") ?? "");
          if (parentFlavour === "affine:database" || parentFlavour === "affine:surface") {
            invalid(`Anchor block "${rawAnchor}" is nested inside "${parentFlavour}", which cannot host an inline database.`);
          }
          cursorId = String(parentBlock.get("sys:id") ?? "");
        }
        const idx = children(hostParent).indexOf(anchorBlockId);
        container = hostParent;
        insertIndex = hasAfter ? idx + 1 : idx;
      }
      const block = newBlock("affine:database", { title: textValue(a.title), columns: columns, cells: {}, views: [] });
      const blockId = attach(blocks, container, block, insertIndex),
        view = buildView(block, { name: "Default view", type: "table", ...(a.initial_view ?? {}) }, undefined, warnings);
      (block.get("prop:views") as Y.Array<any>).push([view]);
      await s.save(docId);
      const ref = s.format({ kind: "block", docId, blockId });
      return { ...ref, database_id: ref.id, data_source_id: ref.id, properties: schemaOf(block), warnings };
    },
  );
  tools.registerTool(
    "affine_update_data_source",
    {
      data_source_id: str,
      title: str.optional(),
      add_properties: object.optional(),
      update_properties: object.optional(),
      remove_properties: z.array(str).optional(),
      repair_relations: z.boolean().optional(),
      user_confirmed: z.boolean().optional(),
    },
    async (s, a) => {
      if (a.remove_properties && (a.add_properties || a.update_properties))
        invalid("remove_properties is a separate operation.");
      if (a.remove_properties && a.user_confirmed !== true)
        invalid("Removing properties requires user_confirmed: true.");
      const db = await s.database(a.data_source_id),
        { ref, block } = db,
        old = columnsOf(block),
        columns = old.map((c) => structuredClone(c)),
        warnings: Warning[] = [];
      let promoted: Column | undefined;
      for (const [name, spec] of Object.entries(a.add_properties ?? {})) {
        if (columns.some((c) => c.name === name)) invalid(`Property "${name}" already exists.`);
        columns.push(columnFromInput(name, await withPeopleOptions(s, spec), undefined, warnings));
      }
      for (const [key, patch] of Object.entries(a.update_properties ?? {})) {
        const index = columns.findIndex((c) => c.id === key || c.name === key);
        if (index < 0) invalid(`Property "${key}" not found.`);
        const prev = columns[index],
          requestedType = (patch as any)?.type,
          promote = requestedType === "title" && columnType(prev) !== "title";
        // Check saved view filters before columnFromInput rejects a type change so any refusal on a filtered
        // property always names the saved view.
        if (requestedType !== undefined && requestedType !== columnType(prev)) {
          for (const view of (block.get("prop:views") as Y.Array<any>).toArray()) {
            if (!(view instanceof Y.Map)) continue;
            const viewName = String(view.get("name") ?? view.get("id") ?? "unnamed view");
            const rawFilter = plain(view.get("filter"));
            const rawContractFilter = plain(view.get("contractFilter"));
            const active = contractFilterMatchesNative(rawContractFilter, rawFilter, old);
            const refs = active ? collectFilterReferences(rawContractFilter, old) : collectNativeFilterReferences(rawFilter);
            if (refs.colIds.has(prev.id)) {
              invalid(`Cannot change the type of property "${prev.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
        }
        // Repair of a database the old tools built without a title: its rich-text column becomes the title in place.
        if (promote && columnType(prev) !== "rich_text")
          invalid(`Only a rich_text property can become the title. "${prev.name}" is ${columnType(prev) ?? prev.type}.`);
        if (promote && columns.some((c) => columnType(c) === "title"))
          invalid(`The database already has a title property, so "${prev.name}" cannot become one.`);
        const next = columnFromInput(prev.name, patch, promote ? { ...prev, type: "title" } : prev, warnings);
        if (promote) promoted = next;
        columns[index] = next;
        const removed = optionsFor(prev).filter((o) => !optionsFor(next).some((n) => n.id === o.id));
        for (const o of removed)
          if (
            children(block).some((row) => {
              const value = readCell(block.get("prop:cells"), row, prev);
              return Array.isArray(value) ? value.includes(o.id) : value === o.id;
            })
          )
            warnings.push({
              code: "option_removed_in_use",
              message: `Option "${o.name}" was removed from property "${prev.name}" but remains in existing cells.`,
            });
      }
      for (const name of a.remove_properties ?? []) {
        const i = columns.findIndex((c) => c.name === name || c.id === name);
        if (i < 0) invalid(`Property "${name}" not found.`);
        columns.splice(i, 1);
      }
      validateColumns(columns, old.some((c) => columnType(c) === "title"));
      // Refuse removing or renaming any column or option referenced by a saved view filter instead of
      // rewriting filters; leave native filters not written by this tool untouched with a warning.
      const removedCols = old.filter((prev) => !columns.some((next) => next.id === prev.id));
      const renamedOrRetypedCols = old
        .map((prev) => ({ prev, next: columns.find((next) => next.id === prev.id) }))
        .filter((pair): pair is { prev: Column; next: Column } =>
          Boolean(pair.next && (pair.prev.name !== pair.next.name || columnType(pair.prev) !== columnType(pair.next))),
        );
      const removedOptsByCol: Array<{ col: Column; opt: { id: string; name: string } }> = [];
      const renamedOptsByCol: Array<{ col: Column; prevOpt: { id: string; name: string }; nextOpt: { id: string; name: string } }> = [];
      for (const prev of old) {
        const next = columns.find((c) => c.id === prev.id);
        if (!next) continue;
        const prevOpts = optionsFor(prev);
        const nextOpts = optionsFor(next);
        for (const prevOpt of prevOpts) {
          const nextOpt = nextOpts.find((o) => o.id === prevOpt.id);
          if (!nextOpt) removedOptsByCol.push({ col: prev, opt: prevOpt });
          else if (nextOpt.name !== prevOpt.name) renamedOptsByCol.push({ col: prev, prevOpt, nextOpt });
        }
      }
      const schemaPropsChanged = Boolean(a.add_properties || a.update_properties || a.remove_properties);
      const untouchedFilterWarnings: Warning[] = [];
      for (const view of (block.get("prop:views") as Y.Array<any>).toArray()) {
        if (!(view instanceof Y.Map)) continue;
        const viewName = String(view.get("name") ?? view.get("id") ?? "unnamed view");
        const rawFilter = plain(view.get("filter"));
        const rawContractFilter = plain(view.get("contractFilter"));
        const contractFilterActive = contractFilterMatchesNative(rawContractFilter, rawFilter, old);
        if (contractFilterActive) {
          const refs = collectFilterReferences(rawContractFilter, old);
          for (const col of removedCols) {
            if (refs.colIds.has(col.id)) {
              invalid(`Cannot remove property "${col.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
          for (const { prev, next } of renamedOrRetypedCols) {
            if (refs.colIds.has(prev.id)) {
              const verb = prev.name !== next.name ? "rename" : "change the type of";
              invalid(`Cannot ${verb} property "${prev.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
          for (const { col, opt } of removedOptsByCol) {
            if (refs.optIdsByCol.get(col.id)?.has(opt.id)) {
              invalid(`Cannot remove option "${opt.name}" from property "${col.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
          for (const { col, prevOpt } of renamedOptsByCol) {
            if (refs.optIdsByCol.get(col.id)?.has(prevOpt.id)) {
              invalid(`Cannot rename option "${prevOpt.name}" of property "${col.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
        } else if (rawFilter) {
          const nativeRefs = collectNativeFilterReferences(rawFilter);
          for (const col of removedCols) {
            if (nativeRefs.colIds.has(col.id)) {
              invalid(`Cannot remove property "${col.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
          for (const { prev, next } of renamedOrRetypedCols) {
            if (columnType(prev) !== columnType(next) && nativeRefs.colIds.has(prev.id)) {
              invalid(`Cannot change the type of property "${prev.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
          for (const { col, opt } of removedOptsByCol) {
            if (nativeRefs.optIdsByCol.get(col.id)?.has(opt.id)) {
              invalid(`Cannot remove option "${opt.name}" from property "${col.name}" because saved view "${viewName}" filters on it. Update the view filter first.`);
            }
          }
          if (schemaPropsChanged && nativeRefs.hasConditions) {
            untouchedFilterWarnings.push({
              code: "view_filter_untouched",
              message: `Saved view "${viewName}" has a filter not written by this tool; left untouched during schema update.`,
            });
          }
        }
      }
      warnings.push(...untouchedFilterWarnings);
      const raw = block.get("prop:columns") as Y.Array<any>;
      for (let i = raw.length - 1; i >= 0; i--) {
        const previous = plain(raw.get(i)),
          next = columns.find((c) => c.id === previous.id);
        if (!next) raw.delete(i, 1);
        else if (!same(previous, next)) {
          const target = raw.get(i);
          if (target instanceof Y.Map) {
            for (const [key, value] of Object.entries(next))
              if (!same(plain(target.get(key)), value)) target.set(key, yValue(value));
          } else {
            raw.delete(i, 1);
            raw.insert(i, [yValue(next)]);
          }
        }
      }
      for (const column of columns) if (!old.some((c) => c.id === column.id)) raw.push([yValue(column)]);
      const added = columns.filter((c) => !old.some((o) => o.id === c.id));
      // AFFiNE keeps a {id: "title"} stand-in entry in each view while no column is the title, so only
      // promotion makes it stray. Entries of removed columns go too; every other entry stays as it is.
      const stray = (id: unknown) =>
        old.some((c) => c.id === id && !columns.some((n) => n.id === id)) ||
        (promoted !== undefined && id === "title" && !columns.some((c) => c.id === id));
      for (const view of (block.get("prop:views") as Y.Array<any>).toArray()) {
        if (!(view instanceof Y.Map)) continue;
        const cols = view.get("columns") as Y.Array<any>;
        if (cols instanceof Y.Array) {
          for (let i = cols.length - 1; i >= 0; i--) if (stray(plain(cols.get(i))?.id)) cols.delete(i, 1);
          for (const c of added) cols.push([yValue({ id: c.id, width: 200, hide: false })]);
        }
        const gb = plain(view.get("groupBy"));
        if (gb?.columnId) {
          const prevCol = old.find((c) => c.id === gb.columnId);
          const groupedCol = columns.find((c) => c.id === gb.columnId);
          if (!groupedCol) {
            view.set("groupBy", null);
            view.set("groupProperties", yValue([]));
            view.set("contractGroupOrder", null);
          } else if (propertyCodecs[columnType(groupedCol)!]?.acceptsOptions) {
            const rawGroups = plain(view.get("groupProperties"));
            const livePrevGroups = liveOptionGroupEntries(rawGroups, prevCol);
            const rawContractOrder = plain(view.get("contractGroupOrder"));
            const explicitManual = hasExplicitManualOrder(rawContractOrder, livePrevGroups, prevCol);
            if (!explicitManual && livePrevGroups.length > 0 && isDefaultGroupOrder(livePrevGroups, prevCol)) {
              const updated = resetGroupPropertiesOrder(livePrevGroups, columns, gb.columnId);
              if (!same(updated, rawGroups)) view.set("groupProperties", yValue(updated));
              if (rawContractOrder != null) view.set("contractGroupOrder", null);
            } else {
              const nextLiveGroups = liveOptionGroupEntries(rawGroups, groupedCol);
              if (Array.isArray(rawGroups) && !same(nextLiveGroups, rawGroups)) {
                view.set("groupProperties", yValue(nextLiveGroups));
              }
              if (Array.isArray(rawContractOrder)) {
                const validIds = new Set(optionsFor(groupedCol).map((o) => o.id));
                const nextOrder = rawContractOrder.filter((k: any) => k === "Ungroups" || validIds.has(k));
                const normalized = nextOrder.length > 0 ? nextOrder : null;
                if (!same(normalized, rawContractOrder)) {
                  view.set("contractGroupOrder", normalized ? yValue(normalized) : null);
                }
              }
            }
          }
        }
        const rawSort = plain(view.get("sort"));
        if (Array.isArray(rawSort?.sortBy)) {
          const validColIds = new Set(columns.map((c) => c.id));
          const liveSortBy = rawSort.sortBy.filter(
            (s: any) =>
              s?.ref?.name === "created_time" ||
              s?.ref?.name === "last_edited_time" ||
              validColIds.has(s?.ref?.name),
          );
          if (liveSortBy.length !== rawSort.sortBy.length) {
            view.set("sort", yValue({ ...rawSort, sortBy: liveSortBy }));
            view.set("contractSorts", yValue([]));
          }
        }
      }
      const titleColumn = columns.find((c) => columnType(c) === "title");
      if (titleColumn) setTitleColumn(block.get("prop:views"), titleColumn.id);
      if (promoted) warnings.push(...(await promoteTitleRows(s, db, promoted)));
      if (a.title !== undefined && String(block.get("prop:title") ?? "") !== a.title) block.set("prop:title", textValue(a.title));
      const schemaTouched = Boolean(
        a.title !== undefined || a.add_properties || a.update_properties || a.remove_properties || promoted,
      );
      let docChanged = schemaTouched || !a.repair_relations;
      let repairStats:
        | { repaired_rows: number; resolved_links: number; remaining_missing: Array<{ row_id: string; property: string; source_id: string }> }
        | undefined;
      if (a.repair_relations === true) {
        const rep = await repairDatabaseRelations(s, db);
        warnings.push(...rep.warnings);
        if (rep.docChanged) docChanged = true;
        repairStats = {
          repaired_rows: rep.repairedRows,
          resolved_links: rep.resolvedLinks,
          remaining_missing: rep.remainingMissing,
        };
      }
      if (docChanged) await s.save(ref.docId);
      return {
        data_source_id: s.format({ ...ref, kind: "block" }).id,
        properties: schemaOf(block),
        ...(repairStats ?? {}),
        warnings,
      };
    },
  );
  tools.registerTool(
    "affine_query_data_source",
    {
      data_source_id: str.optional(),
      mode: z.enum(["rows", "view"]).optional(),
      view_id: str.optional(),
      filter: any.optional(),
      sorts: z.array(any).optional(),
      ...paging,
    },
    async (s, a) => {
      if (!a.data_source_id && !a.view_id) invalid("data_source_id or view_id is required.");
      const view = a.view_id ? await findView(s, a.view_id) : null;
      const db = view ?? (await s.database(a.data_source_id));
      const columns = columnsOf(db.block);
      const v = view ? viewResult(s, view.ref.docId, view.ref.blockId, view.view, view.block) : null;
      const filter = a.filter ?? v?.filter,
        sorts = a.sorts ?? v?.sorts;
      const compiledFilter = compileFilter(filter, columns);
      const compiledSorts = compileSorts(sorts, columns);
      const results: any[] = [];
      for (const rowId of children(db.block)) {
        const row = db.loaded.blocks.get(rowId);
        if (!row) continue;
        const docId = rowDocId(row);
        const entry = docId ? s.pages().find((p) => p.get("id") === docId) : s.entry(db.ref.docId);
        if (!entry || pageIsTrashed(entry)) continue;
        const properties = rowProperties(s, db.block, rowId, docId);
        if (compiledFilter.test(properties))
          results.push({
            ...s.format(docId ? { kind: "page", docId } : { kind: "block", docId: db.ref.docId, blockId: rowId }),
            properties,
            created_time: new Date(entry.get("createDate") ?? 0).toISOString(),
            last_edited_time: new Date(entry.get("updatedDate") ?? 0).toISOString(),
          });
      }
      const warnings = results.flatMap((r) =>
        Object.entries(r.properties)
          .filter(([, p]: [string, any]) => p.read_only && p.raw_text !== undefined)
          .map(([name]) => ({
            code: "unsupported_native_value",
            message: `Property "${name}" has a native value returned read-only.`,
          })),
      );
      return {
        ...paginate(results.sort(compiledSorts.compare), a.page_size, a.start_cursor, 100, [
          s.workspaceId,
          "rows",
          a.data_source_id,
          a.view_id,
          filter,
          sorts,
        ]),
        warnings,
      };
    },
  );
  tools.registerTool("affine_list_views", { database_id: str, ...paging }, async (s, a) => {
    const { ref, block } = await s.database(a.database_id);
    return paginate(
      (block.get("prop:views")?.toArray() ?? []).map((v: any) => viewResult(s, ref.docId, ref.blockId, v, block)),
      a.page_size,
      a.start_cursor,
      100,
      [s.workspaceId, "views", a.database_id],
    );
  });
  tools.registerTool("affine_fetch_view", { view_id: str }, async (s, a) => {
    const { ref, block, view } = await findView(s, a.view_id);
    return viewResult(s, ref.docId, ref.blockId, view, block);
  });
  tools.registerTool(
    "affine_create_view",
    {
      database_id: str,
      data_source_id: str,
      name: str,
      type: z.enum(["table", "board", "list", "calendar", "gallery", "timeline"]),
      filter: any.optional(),
      sorts: z.array(any).optional(),
      group_by: any.optional(),
      properties: z.array(any).optional(),
    },
    async (s, a) => {
      const db = await s.database(a.database_id),
        source = await s.database(a.data_source_id);
      if (s.format({ ...db.ref, kind: "block" }).id !== s.format({ ...source.ref, kind: "block" }).id)
        invalid("database_id and data_source_id must identify the same database.");
      const warnings: Warning[] = [];
      const view = buildView(db.block, a, undefined, warnings);
      (db.block.get("prop:views") as Y.Array<any>).push([view]);
      await s.save(db.ref.docId);
      const ref = s.format({ kind: "view", docId: db.ref.docId, blockId: db.ref.blockId, viewId: view.get("id") });
      return { ...ref, view_id: ref.id, warnings };
    },
  );
  tools.registerTool(
    "affine_update_view",
    {
      view_id: str,
      name: str.optional(),
      filter: any.optional(),
      sorts: z.array(any).optional(),
      group_by: any.optional(),
      properties: z.array(any).optional(),
    },
    async (s, a) => {
      const { ref, block, view, views } = await findView(s, a.view_id),
        current = viewResult(s, ref.docId, ref.blockId, view, block),
        preservedGroupBy =
          current.group_by && !Object.hasOwn(a, "group_by")
            ? { property: current.group_by.property, hide_empty: current.group_by.hide_empty, sort: current.group_by.sort }
            : current.group_by,
        merged = {
          ...current,
          group_by: preservedGroupBy,
          ...Object.fromEntries(
            Object.entries(a).filter(([k, v]) => k !== "workspace_id" && k !== "view_id" && v !== undefined),
          ),
          properties: a.properties,
        };
      const warnings: Warning[] = [];
      const next = buildView(block, merged, ref.viewId, warnings);
      const preview = new Y.Doc();
      preview.getArray("view").push([next]);
      // Hidden groups and manual card order are keyed by the grouping property's options, so they
      // reset only when the grouping moves to another property. When explicit manual order is given
      // on the same property, reorder while preserving existing hidden flags and card sort.
      const regrouped = plain(view.get("groupBy"))?.columnId !== plain(next.get("groupBy"))?.columnId;
      const groupSpec =
        Object.hasOwn(a, "group_by") && typeof a.group_by === "object" && a.group_by !== null ? a.group_by : null;
      const fields: Record<string, string[]> = {
        name: ["name"],
        filter: ["filter", "contractFilter"],
        sorts: ["sort", "contractSorts"],
        group_by: regrouped ? ["groupBy", "groupProperties", "contractGroupOrder"] : ["groupBy"],
      };
      for (const [key, nativeKeys] of Object.entries(fields))
        if (Object.hasOwn(a, key))
          for (const nativeKey of nativeKeys)
            view.set(nativeKey, next.get(nativeKey)?.clone?.() ?? next.get(nativeKey));
      if (!regrouped && groupSpec) {
        const cols = columnsOf(block);
        const colId = plain(next.get("groupBy"))?.columnId;
        const groupedCol = cols.find((c) => c.id === colId);
        const existingGroups = liveOptionGroupEntries(plain(view.get("groupProperties")), groupedCol);
        const nextGroups = Array.isArray(plain(next.get("groupProperties"))) ? plain(next.get("groupProperties")) : [];
        if (groupSpec.order !== undefined) {
          const mergedGroups = mergeGroupProperties(existingGroups, nextGroups);
          view.set("groupProperties", yValue(mergedGroups));
          view.set("contractGroupOrder", yValue(mergedGroups.map((e: any) => e.key)));
        } else if (groupSpec.sort === "manual") {
          const alreadyManual =
            hasExplicitManualOrder(plain(view.get("contractGroupOrder")), existingGroups, groupedCol) ||
            (existingGroups.length > 0 && !isDefaultGroupOrder(existingGroups, groupedCol));
          const finalGroups = alreadyManual ? existingGroups : mergeGroupProperties(existingGroups, nextGroups);
          view.set("groupProperties", yValue(finalGroups));
          view.set("contractGroupOrder", yValue(finalGroups.map((e: any) => e.key)));
        } else if (groupSpec.sort === "ascending" || groupSpec.sort === "descending") {
          view.set("groupProperties", yValue(resetGroupPropertiesOrder(existingGroups, cols, colId)));
          view.set("contractGroupOrder", null);
        }
      }
      // Repairs a board an older version wrote without (or with a non-array) groupProperties, which AFFiNE cannot render.
      if (!Array.isArray(plain(view.get("groupProperties"))))
        view.set("groupProperties", next.get("groupProperties").clone());
      // Versions before AEK-415 kept group_by in contractGroupBy; groupBy is now the only source.
      view.delete("contractGroupBy");
      if (a.properties !== undefined) {
        const rawColumns = view.get("columns") as Y.Array<any>,
          current = rawColumns.toArray().map(plain),
          ordered = orderViewColumns(columnsOf(block), a.properties, current);
        if (!same(current, ordered)) {
          rawColumns.delete(0, rawColumns.length);
          rawColumns.insert(0, ordered.map(yValue));
        }
      }
      await s.save(ref.docId);
      preview.destroy();
      return { view_id: s.format(ref).id, warnings };
    },
  );
  tools.registerTool(
    "affine_delete_databases",
    { database_ids: z.array(str), user_confirmed: z.boolean().optional() },
    async (s, a) => {
      confirmed(a, "database_ids");
      const plans = [];
      for (const id of a.database_ids) plans.push(await s.database(id));
      const trashed = [];
      const holdingDocs: string[] = [];
      const sourceDocs = new Set<string>();
      for (const plan of plans) {
        const trash = await trashDatabase(s, s.format({ ...plan.ref, kind: "block" }).id);
        trashed.push(trash.id);
        holdingDocs.push(trash.holdingDocId);
        sourceDocs.add(plan.ref.docId);
      }
      for (const docId of [...holdingDocs, ...sourceDocs]) await s.save(docId);
      return { trashed, warnings: [] };
    },
  );
}
