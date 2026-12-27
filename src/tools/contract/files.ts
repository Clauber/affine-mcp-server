import { z } from "zod";
import { ContractTools, str, type ContractContext } from "./context.js";
import { blobUrl, blobV1Url, fetchAttachment } from "../../contract/uploads.js";
import { findBlobSourceDocs, listWorkspaceBlobs } from "../../contract/attachments.js";
import { invalid, missing, ContractError } from "../../contract/errors.js";
import { openWorkspaceBlob, readWorkspaceBlobBytes, validateBlobRedirect } from "../blobStorage.js";
import { cancelResponseBody } from "../../util/httpResponse.js";
export function registerFileTools(context: ContractContext) {
  const tools = new ContractTools(context),
    store = context.uploads;
  const formatContent = (key: string, data: Buffer, contentType: string) => {
    const isText = /^(text\/)|json|xml|javascript/.test(contentType);
    return {
      file_ref: `file://${key}`,
      content: data.toString(isText ? "utf8" : "base64"),
      encoding: isText ? "utf8" : "base64",
      content_type: contentType,
    };
  };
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
    const key = store.resolve(a.file_ref, s.workspaceId, s.meta);
    const { supported, docByKey } = await findBlobSourceDocs(context.gql, s.workspaceId, new Set([key]));
    const docId = docByKey.get(key);
    if (!supported || docId) {
      const response = await openWorkspaceBlob(context.gql, s.workspaceId, key, docId, AbortSignal.timeout(30000));
      if (response.status === 404) {
        cancelResponseBody(response);
        missing("File not found.");
      }
      if ([401, 403].includes(response.status)) {
        cancelResponseBody(response);
        throw new ContractError("unauthorized", "AFFiNE file access denied.");
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after")) || 1;
        cancelResponseBody(response);
        throw new ContractError("rate_limited", "AFFiNE file download rate limited.", retryAfter);
      }
      if (response.status !== 200 || response.headers.has("content-range")) {
        cancelResponseBody(response);
        const unexpectedSuccess = response.ok ? " instead of a complete HTTP 200 blob" : "";
        throw new Error(`Blob download failed with HTTP ${response.status}${unexpectedSuccess}.`);
      }
      let data: Buffer;
      try {
        data = await readWorkspaceBlobBytes(response, 20 * 1024 * 1024);
      } catch (error) {
        if (error instanceof Error && /the configured limit/i.test(error.message)) {
          invalid("File exceeds 20 MiB.");
        }
        throw error;
      }
      const content_type = response.headers.get("content-type") ?? "application/octet-stream";
      return formatContent(key, data, content_type);
    }
    const blobs = await listWorkspaceBlobs(context.gql, s.workspaceId);
    const info = blobs?.get(key);
    if (!info) missing("File not found.");
    const cached = store.cachedUpload(s.workspaceId, key);
    if (cached) return formatContent(key, cached.data, info.type || cached.contentType);
    invalid("AFFiNE requires a file to be attached to a readable page before downloading its bytes.");
  });
  tools.registerTool("affine_get_file_download_urls", { references: z.array(str) }, async (s, a) => {
    const files: any[] = [],
      unresolved: string[] = [];
    const resolved: Array<{ reference: string; key?: string }> = [];
    const wanted = new Set<string>();
    for (const reference of a.references) {
      try {
        const key = store.resolve(reference, s.workspaceId, s.meta);
        resolved.push({ reference, key });
        wanted.add(key);
      } catch (error) {
        if (error instanceof ContractError && error.code === "object_not_found") resolved.push({ reference });
        else throw error;
      }
    }
    const { supported, docByKey } = await findBlobSourceDocs(context.gql, s.workspaceId, wanted);
    const auth = await context.gql.getConnectionAuth();
    const headReadable = async (url: string): Promise<boolean> => {
      const res = await fetch(url, { method: "HEAD", headers: auth.headers, redirect: "manual", signal: AbortSignal.timeout(10000) });
      try {
        if (res.ok) return true;
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          if (!location) return false;
          const source = new URL(url);
          validateBlobRedirect(new URL(location, source), source);
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        await res.body?.cancel();
      }
    };
    for (const { reference, key } of resolved) {
      if (!key) {
        unresolved.push(reference);
        continue;
      }
      const docId = docByKey.get(key);
      if (docId) {
        const url = blobV1Url(context.gql, s.workspaceId, key, docId);
        if (await headReadable(url)) files.push({ reference, url });
        else unresolved.push(reference);
      } else if (!supported) {
        const url = blobUrl(context.gql, s.workspaceId, key);
        if (await headReadable(url)) files.push({ reference, url });
        else unresolved.push(reference);
      } else {
        // Source-scoped AFFiNE 0.27.5 has no usable HTTP download URL until a readable doc embeds the blob.
        unresolved.push(reference);
      }
    }
    return { files, unresolved };
  });
}
