import { pageIsTrashed } from "../../affine/metadata.js";
import { discussionKey } from "../../contract/keys.js";
import { ContractTools, str, paging, type ContractContext } from "./context.js";
import { normalizeCommentContent } from "../../util/commentContent.js";
import { paginate } from "../../contract/pagination.js";
import { invalid, missing } from "../../contract/errors.js";
import type { ContractSession } from "../../affine/contractSession.js";
async function comments(s: ContractSession, docId: string) {
  const result: any[] = [];
  let after: string | undefined;
  do {
    const d = await s.gql.request<any>(
      `query ContractComments($workspaceId:String!,$docId:String!,$after:String){workspace(id:$workspaceId){comments(docId:$docId,pagination:{first:100,after:$after}){pageInfo{hasNextPage endCursor} edges{node{id content createdAt resolved user{id name} replies{id content createdAt user{id name}}}}}}}`,
      { workspaceId: s.workspaceId, docId, after },
    );
    const c = d.workspace.comments;
    result.push(...c.edges.map((e: any) => e.node));
    after = c.pageInfo.hasNextPage ? c.pageInfo.endCursor : undefined;
  } while (after);
  return result;
}
function commentMarkdown(content: any): string {
  if (typeof content?.contractMarkdown === "string") return content.contractMarkdown;
  if (typeof content?.markdown === "string") return content.markdown;
  const walk = (v: any): string =>
    typeof v === "string"
      ? v
      : Array.isArray(v)
        ? v.map(walk).join("")
        : v && typeof v === "object"
          ? (v.insert ?? v.text ?? v.text?.content ?? walk(v.children ?? v.delta ?? v.content ?? []))
          : "";
  return walk(content);
}
export function registerContractCommentTools(context: ContractContext) {
  const tools = new ContractTools(context);
  tools.registerTool(
    "affine_create_comment",
    { page_id: str.optional(), discussion_id: str.optional(), markdown: str },
    async (s, a) => {
      if (!!a.page_id === !!a.discussion_id) invalid("Provide page_id or discussion_id.");
      const content = { ...normalizeCommentContent(a.markdown), contractMarkdown: a.markdown };
      if (a.page_id) {
        const docId = s.pageRef(a.page_id).docId,
          entry = s.entry(docId);
        const d = await context.gql.request<any>(
          "mutation ContractComment($input:CommentCreateInput!){createComment(input:$input){id}}",
          {
            input: { workspaceId: s.workspaceId, docId, docMode: "page", docTitle: entry.get("title") ?? "", content },
          },
        );
        s.meta.set(discussionKey(d.createComment.id), docId);
        await s.saveMeta();
        return { comment_id: d.createComment.id, discussion_id: d.createComment.id, warnings: [] };
      }
      let docId = s.meta.get(discussionKey(a.discussion_id)) as string | undefined;
      if (!docId)
        for (const p of s.pages()) {
          if (pageIsTrashed(p)) continue;
          if ((await comments(s, p.get("id"))).some((c) => c.id === a.discussion_id)) {
            docId = p.get("id");
            break;
          }
        }
      if (!docId) missing("Discussion not found.");
      const entry = s.entry(docId);
      const d = await context.gql.request<any>(
        "mutation ContractReply($input:ReplyCreateInput!){createReply(input:$input){id commentId}}",
        { input: { commentId: a.discussion_id, docTitle: entry.get("title") ?? "", docMode: "page", content } },
      );
      return { comment_id: d.createReply.id, discussion_id: d.createReply.commentId, warnings: [] };
    },
  );
  tools.registerTool("affine_get_comments", { page_id: str, ...paging }, async (s, a) => {
    const docId = s.pageRef(a.page_id).docId;
    s.entry(docId);
    const all = await comments(s, docId),
      page = paginate(all, a.page_size, a.start_cursor, 100, [s.workspaceId, "comments", docId]);
    return {
      discussions: page.results.map((c) => ({
        id: c.id,
        resolved: c.resolved,
        comments: [c, ...c.replies].map((x: any) => ({
          id: x.id,
          author: x.user,
          markdown: commentMarkdown(x.content),
          created_time: x.createdAt,
        })),
      })),
      has_more: page.has_more,
      next_cursor: page.next_cursor,
    };
  });
}
