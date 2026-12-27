import { requireToolGroup } from "../../toolSurface.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { GraphQLClient } from "../../graphqlClient.js";
import { parseContractRef } from "../../contract/ids.js";
import { ContractSession } from "../../affine/contractSession.js";
import { ContractError, contractError, invalid, resultWrapper } from "../../contract/errors.js";
import { TaskStore } from "../../contract/tasks.js";
import type { UploadStore } from "../../contract/uploads.js";
export const str = z.string();
export const any = z.any();
export const object = z.record(z.string(), z.any());
export const paging = {
  page_size: z.number().int().positive().describe("Maximum results per page, clamped to the tool limit.").optional(),
  start_cursor: z
    .string()
    .nullable()
    .describe("Opaque cursor returned by the previous page of the same query.")
    .optional(),
};
export const parent = z.object({
  page_id: str.optional(),
  database_id: str.optional(),
  data_source_id: str.optional(),
  workspace_id: str.optional(),
});
export type ContractContext = {
  server: McpServer;
  gql: GraphQLClient;
  workspaceId?: string;
  tasks: TaskStore;
  uploads: UploadStore;
};
export class ContractTools {
  constructor(readonly context: ContractContext) {}
  registerTool(
    name: string,
    inputSchema: Record<string, any>,
    handler: (s: ContractSession, args: any) => Promise<Record<string, any>>,
  ) {
    const c = this.context;
    const shape = {
      workspace_id: str.describe("AFFiNE workspace ID. Defaults to the configured workspace.").optional(),
      ...inputSchema,
    };
    const validation = z.object(shape);
    // SDK 1.32 validates before the handler; metadata advertises the schema while this boundary returns contract errors.
    const advertised = z
      .object({})
      .passthrough()
      .meta(z.toJSONSchema(validation, { io: "input" }));
    c.server.registerTool(
      name,
      {
        title: name.replace(/^affine_/, "").replaceAll("_", " "),
        description: `Notion-compatible AFFiNE ${name.replace(/^affine_/, "").replaceAll("_", " ")}. See docs/notion-contract.md for result shapes and limits.`,
        inputSchema: advertised,
      },
      resultWrapper(async (args: any) => {
        const checked = validation.safeParse(args);
        if (!checked.success) invalid(checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        args = checked.data;
        if (
          args.allow_deleting_content === true ||
          args.remove_properties !== undefined ||
          ["affine_delete_pages", "affine_delete_databases", "affine_restore_pages"].includes(name)
        )
          requireToolGroup("destructive");
        if (
          args.parent?.data_source_id ||
          args.parent?.database_id ||
          args.new_parent?.data_source_id ||
          args.new_parent?.database_id
        )
          requireToolGroup("docs.database");
        let workspaceId = args.workspace_id ?? c.workspaceId;
        if (!workspaceId) {
          const data = await c.gql.request<{
            workspaces: {
              id: string;
            }[];
          }>("query ContractWorkspaces { workspaces { id } }");
          workspaceId = data.workspaces[0]?.id;
        }
        if (!workspaceId) invalid("workspace_id is required.");
        workspaceId = parseContractRef(workspaceId, workspaceId).docId;
        const session = await ContractSession.open(c.gql, workspaceId);
        session.resolveFile = (reference: string) => c.uploads.resolve(reference, session.workspaceId, session.meta);
        session.resolveFileInfo = (reference: string) => c.uploads.resolveInfo(reference, session.workspaceId, session.meta);
        try {
          const result = await handler(session, args);
          // Test stand-ins for ContractSession may carry no save warnings.
          if (session.warnings?.length) result.warnings = [...(result.warnings ?? []), ...session.warnings];
          return result;
        } catch (error) {
          if (session.writeAttempts === 0) throw error;
          const cause = contractError(error);
          const wrapped = new ContractError(
            cause?.code ?? "validation_error",
            cause?.message ?? "AFFiNE write failed. Inspect the target objects before retrying.",
            cause?.retry_after_seconds,
          );
          wrapped.cause = error;
          wrapped.warnings = [
            ...(cause?.warnings ?? []),
            {
              code: "partial_write",
              message: "Some writes may have applied. Inspect the target objects before retrying.",
            },
          ];
          throw wrapped;
        } finally {
          session.close();
        }
      }) as any,
    );
  }
}
