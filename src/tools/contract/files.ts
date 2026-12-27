import { z } from "zod";
import { ContractTools, str, type ContractContext } from "./context.js";
import { blobUrl, fetchAttachment } from "../../contract/uploads.js";
import { invalid, missing, ContractError } from "../../contract/errors.js";
export function registerFileTools(context: ContractContext) {
  const tools = new ContractTools(context),
    store = context.uploads;
  tools.registerTool("affine_create_file_upload", { filename: str, content_type: str }, async (s, a) => ({
    ...(await store.create(s.workspaceId, a.filename, a.content_type)),
    warnings: [],
  }));
  tools.registerTool(
    "affine_create_attachment",
    { text_content: str.optional(), filename: str.optional(), url: str.optional(), file_upload_id: str.optional() },
    async (s, a) => {
      if ([a.text_content !== undefined, !!a.url, !!a.file_upload_id].filter(Boolean).length !== 1)
        invalid("Provide exactly one of text_content, url or file_upload_id.");
      if (a.file_upload_id) {
        const item = store.get(a.file_upload_id, s.workspaceId);
        if (!item.blobKey) invalid("Upload has not completed.");
        return {
          file_upload_id: item.id,
          suggested_markdown: `![${item.filename}](file://${item.blobKey})`,
          warnings: [],
        };
      }
      const source = a.url
        ? await fetchAttachment(a.url)
        : { data: Buffer.from(a.text_content), filename: a.filename ?? "attachment.txt", contentType: "text/plain" };
      if (a.text_content !== undefined && !a.filename) invalid("filename is required with text_content.");
      return {
        ...(await store.attach(s.workspaceId, source.data, a.filename ?? source.filename, source.contentType)),
        warnings: [],
      };
    },
  );
  tools.registerTool("affine_get_file_content", { file_ref: str }, async (s, a) => {
    const key = store.resolve(a.file_ref, s.workspaceId, s.meta),
      auth = await context.gql.getConnectionAuth(),
      response = await fetch(blobUrl(context.gql, s.workspaceId, key), {
        headers: auth.headers,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
    if (response.status === 404) missing("File not found.");
    if ([401, 403].includes(response.status)) throw new ContractError("unauthorized", "AFFiNE file access denied.");
    if (!response.ok) throw new Error(`Blob download failed with HTTP ${response.status}.`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body)
      for await (const chunk of response.body as any) {
        size += chunk.length;
        if (size > 20 * 1024 * 1024) {
          await response.body.cancel().catch(() => {});
          invalid("File exceeds 20 MiB.");
        }
        chunks.push(chunk);
      }
    const data = Buffer.concat(chunks),
      content_type = response.headers.get("content-type") ?? "application/octet-stream",
      isText = /^(text\/)|json|xml|javascript/.test(content_type);
    return {
      file_ref: `file://${key}`,
      content: data.toString(isText ? "utf8" : "base64"),
      encoding: isText ? "utf8" : "base64",
      content_type,
    };
  });
  tools.registerTool("affine_get_file_download_urls", { references: z.array(str) }, async (s, a) => {
    const files: any[] = [],
      unresolved: string[] = [];
    for (const reference of a.references) {
      try {
        const key = store.resolve(reference, s.workspaceId, s.meta),
          auth = await context.gql.getConnectionAuth(),
          res = await fetch(blobUrl(context.gql, s.workspaceId, key), {
            method: "HEAD",
            headers: auth.headers,
            redirect: "error",
            signal: AbortSignal.timeout(10000),
          });
        if (res.ok) files.push({ reference, url: blobUrl(context.gql, s.workspaceId, key) });
        else unresolved.push(reference);
      } catch (error) {
        if (error instanceof ContractError && error.code === "object_not_found") unresolved.push(reference);
        else throw error;
      }
    }
    return { files, unresolved };
  });
}
