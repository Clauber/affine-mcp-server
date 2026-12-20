import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GraphQLClient } from "../../graphqlClient.js";
import { TaskStore } from "../../contract/tasks.js";
import { UploadStore } from "../../contract/uploads.js";
import { registerDiscoveryTools } from "./discovery.js";
import { registerReadTools } from "./read.js";
import { registerPageTools } from "./pages.js";
import { registerDatabaseTools } from "./databases.js";
import { registerFileTools } from "./files.js";
import { registerContractCommentTools } from "./comments.js";
export function registerContractTools(
  server: McpServer,
  gql: GraphQLClient,
  defaults: {
    workspaceId?: string;
    publicBaseUrl?: string;
    httpMode?: boolean;
  } = {},
) {
  const context = {
    server,
    gql,
    ...defaults,
    tasks: new TaskStore(),
    uploads: new UploadStore(gql, defaults.publicBaseUrl, defaults.httpMode),
  };
  const previousClose = server.server.onclose;
  server.server.onclose = () => {
    context.uploads.close();
    previousClose?.();
  };
  registerDiscoveryTools(context);
  registerReadTools(context);
  registerPageTools(context);
  registerDatabaseTools(context);
  registerFileTools(context);
  registerContractCommentTools(context);
}
