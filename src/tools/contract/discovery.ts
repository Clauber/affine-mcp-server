import { pageIsTrashed } from "../../affine/metadata.js";
import { z } from "zod";
import { ContractTools, str, paging, type ContractContext } from "./context.js";
import { ContractSession, parentChain } from "../../affine/contractSession.js";
import { paginate } from "../../contract/pagination.js";
import { rowDocId } from "../../contract/database.js";

import { trashKey } from "../../contract/keys.js";

async function mapConcurrent<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        output[index] = await read(items[index]);
      }
    }),
  );
  return output;
}
function visible(s: ContractSession, p: any) {
  return (
    !pageIsTrashed(p) &&
    !p.get("contractHolding") &&
    !s.meta.has(trashKey(p.get("contractParent")?.data_source_id ?? ""))
  );
}
async function loadForDiscovery(s: ContractSession, id: string) {
  try {
    return await s.load(id);
  } catch {
    return null;
  }
}

export function registerDiscoveryTools(context: ContractContext) {
  const tools = new ContractTools(context);
  const me = async () => {
    const d = await context.gql.request<any>("query ContractSelf { currentUser { id name email } }");
    return { ...d.currentUser, type: "person" };
  };
  tools.registerTool("affine_get_self", {}, async (s) => ({
    workspace: { id: s.workspaceId, name: s.meta.get("name") ?? "" },
    user: await me(),
  }));
  tools.registerTool(
    "affine_get_users",
    { query: str.optional(), user_id: str.optional(), ...paging },
    async (s, a) => {
      const d = await context.gql.request<any>(
        "query ContractMembers($id:String!){workspace(id:$id){members{ id name email }}}",
        { id: s.workspaceId },
      );
      const self = a.user_id === "self" ? await me() : null;
      const users = (
        self
          ? [self]
          : d.workspace.members.map((u: any) => ({ id: u.id, name: u.name, email: u.email, type: "person" }))
      ).filter(
        (u: any) =>
          (!a.user_id || a.user_id === "self" || u.id === a.user_id) &&
          (!a.query || `${u.name} ${u.email}`.toLowerCase().includes(a.query.toLowerCase())),
      );
      return paginate(users, a.page_size, a.start_cursor, 100, [s.workspaceId, "users", a.query, a.user_id]);
    },
  );
  tools.registerTool("affine_get_teams", { ...paging }, async (s, a) => {
    const d = await context.gql.request<any>("query ContractTeams { workspaces { id } }");
    const results = [];
    for (const w of d.workspaces) {
      if (w.id === s.workspaceId) results.push({ id: w.id, name: s.meta.get("name") ?? "" });
      else {
        const other = await ContractSession.open(context.gql, w.id);
        try {
          results.push({ id: w.id, name: other.meta.get("name") ?? "" });
        } finally {
          other.close();
        }
      }
    }
    const collections = s.metadata.doc.getMap<any>("setting").get("collections");
    if (collections?.toJSON)
      for (const collection of collections.toJSON())
        if (typeof collection.id === "string" && typeof collection.name === "string")
          results.push({ id: collection.id, name: collection.name });
    return paginate(results, a.page_size, a.start_cursor, 100, [s.workspaceId, "teams"]);
  });
  tools.registerTool(
    "affine_search",
    {
      query: str,
      filter_type: z.enum(["page", "database", "all"]).optional(),
      ancestor_id: str.optional(),
      created_by: str.optional(),
      edited_by: str.optional(),
      sort: z.enum(["relevance", "last_edited"]).optional(),
      ...paging,
    },
    async (s, a) => {
      const results: any[] = [];
      const query = a.query.toLowerCase();
      const ancestor = a.ancestor_id ? s.ref(a.ancestor_id).docId : null;
      const batches = await mapConcurrent(
        s.pages().filter((p) => visible(s, p)),
        async (p) => {
          const found: any[] = [];
          if (
            (a.created_by && p.get("createdBy") !== a.created_by) ||
            (a.edited_by && p.get("updatedBy") !== a.edited_by)
          )
            return found;
          const docId = p.get("id"),
            parent = p.get("contractParent") ?? null,
            chain = parentChain(s, docId);
          if (ancestor && !chain.some((page) => page.get("id") === ancestor)) return found;
          const path = chain.reverse().map((page) => page.get("title") ?? ""),
            title = p.get("title") ?? "";
          const last_edited_time = new Date(p.get("updatedDate") ?? 0).toISOString();
          const titleMatch = title.toLowerCase().includes(query);
          const pageResult = () => ({
            ...s.format({ kind: "page", docId }),
            type: "page",
            title,
            path,
            parent_id: parent?.page_id ?? parent?.data_source_id ?? null,
            last_edited_time,
          });
          if (a.filter_type !== "database" && titleMatch) found.push(pageResult());
          // Database discovery still needs native blocks. Title-only page hits need no document fetch.
          const loaded = a.filter_type === "page" && titleMatch ? null : await loadForDiscovery(s, docId);
          if (!loaded) return found;
          if (
            a.filter_type !== "database" &&
            !titleMatch &&
            [...loaded.blocks.values()].some((b) => b.get("prop:text")?.toString().toLowerCase().includes(query))
          )
            found.push(pageResult());
          if (a.filter_type !== "page")
            for (const [blockId, b] of loaded.blocks)
              if (
                b.get("sys:flavour") === "affine:database" &&
                (b.get("prop:title")?.toString() ?? "").toLowerCase().includes(query)
              )
                found.push({
                  ...s.format({ kind: "block", docId, blockId }),
                  type: "database",
                  title: b.get("prop:title")?.toString() ?? "",
                  path,
                  parent_id: docId,
                  last_edited_time,
                });
          return found;
        },
      );
      results.push(...batches.flat());
      if (a.sort === "last_edited") results.sort((x, y) => y.last_edited_time.localeCompare(x.last_edited_time));
      return paginate(results, a.page_size ?? 50, a.start_cursor, 50, [
        s.workspaceId,
        "search",
        a.query,
        a.filter_type,
        a.ancestor_id,
        a.created_by,
        a.edited_by,
        a.sort,
      ]);
    },
  );
  tools.registerTool("affine_list_page_backlinks", { page_id: str, ...paging }, async (s, a) => {
    const target = s.pageRef(a.page_id).docId;
    s.entry(target);
    const backlinks: any[] = [];
    const batches = await mapConcurrent(
      s.pages().filter((p) => visible(s, p)),
      async (p) => {
        const found: any[] = [],
          docId = p.get("id"),
          loaded = await loadForDiscovery(s, docId);
        if (!loaded) return found;
        const { blocks } = loaded;
        for (const [id, b] of blocks) {
          const text = b.get("prop:text");
          if (
            rowDocId(b) === target ||
            text?.toDelta?.().some((d: any) => d.attributes?.reference?.pageId === target) ||
            text?.toString().includes(s.format({ kind: "page", docId: target }).url)
          )
            found.push({
              type: "page_mention",
              source: {
                ...s.format({ kind: "page", docId }),
                title: p.get("title") ?? "",
                last_edited_time: new Date(p.get("updatedDate") ?? 0).toISOString(),
              },
              block_id: s.format({ kind: "block", docId, blockId: id }).id,
            });
        }
        return found;
      },
    );
    backlinks.push(...batches.flat());
    const page = paginate(backlinks, a.page_size, a.start_cursor, 100, [s.workspaceId, "backlinks", target]);
    return { backlinks: page.results, has_more: page.has_more, next_cursor: page.next_cursor };
  });
}
