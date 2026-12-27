import { fileKey } from "./keys.js";
import { randomUUID, createHash } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import fetch from "node-fetch";
import FormData from "form-data";
import { ContractSession } from "../affine/contractSession.js";
import type { GraphQLClient } from "../graphqlClient.js";
import { normalizeBlockUrl } from "../urlSafety.js";
import { ContractError, contractError, invalid, missing } from "./errors.js";
export type PendingUpload = {
  id: string;
  filename: string;
  content_type: string;
  expiresAt: number;
  blobKey?: string;
};
const LIMIT = 20 * 1024 * 1024;
const MAX_CACHED_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_CACHED_UPLOAD_BYTES = 16 * 1024 * 1024;
type UploadRecord = PendingUpload & {
  workspaceId: string;
  gql: GraphQLClient;
  uploading?: boolean;
  data?: Buffer;
};
const pending = new Map<string, UploadRecord>();
function cacheUploadBytes(record: UploadRecord, bytes: Buffer) {
  if (bytes.length > MAX_CACHED_UPLOAD_BYTES) return;
  record.data = Buffer.from(bytes);
  let total = 0;
  for (const item of pending.values()) total += item.data?.length ?? 0;
  for (const item of pending.values()) {
    if (total <= MAX_TOTAL_CACHED_UPLOAD_BYTES) break;
    if (item === record || !item.data) continue;
    total -= item.data.length;
    item.data = undefined;
  }
}
export function blobUrl(gql: GraphQLClient, workspaceId: string, key: string) {
  return `${gql.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/blobs/${encodeURIComponent(key)}`;
}
export function blobV1Url(gql: GraphQLClient, workspaceId: string, key: string, docId: string) {
  const url = new URL(`${gql.baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/blobs/v1/${encodeURIComponent(key)}`);
  url.searchParams.set("sourceType", "currentDoc");
  url.searchParams.set("docId", docId);
  return url.href;
}
export async function uploadBlob(gql: GraphQLClient, workspaceId: string, data: Buffer, contentType: string) {
  if (data.length > LIMIT) invalid("Files are limited to 20 MiB.");
  if (/[\r\n\0]/.test(contentType)) invalid("Invalid file metadata.");
  const form = new FormData();
  form.append(
    "operations",
    JSON.stringify({
      query: "mutation ContractBlob($workspaceId:String!,$blob:Upload!){setBlob(workspaceId:$workspaceId,blob:$blob)}",
      variables: { workspaceId, blob: null },
    }),
  );
  form.append("map", JSON.stringify({ "0": ["variables.blob"] }));
  form.append("0", data, { filename: createHash("sha256").update(data).digest("base64url"), contentType });
  const auth = await gql.getConnectionAuth();
  const headers = { ...auth.headers, ...form.getHeaders() };
  for (const k of Object.keys(headers)) if (k.toLowerCase() === "content-length") delete headers[k];
  const response = await fetch(auth.endpoint, {
    method: "POST",
    headers,
    body: form as any,
    signal: AbortSignal.timeout(60000),
  });
  if (response.status === 401 || response.status === 403)
    throw new ContractError("unauthorized", "AFFiNE upload access denied.");
  if (response.status === 429)
    throw new ContractError(
      "rate_limited",
      "AFFiNE upload rate limited.",
      Number(response.headers.get("retry-after")) || 1,
    );
  if (!response.ok) throw new Error(`AFFiNE blob upload failed with HTTP ${response.status}.`);
  const body = (await response.json()) as any;
  if (!body.data?.setBlob) throw new Error("AFFiNE did not acknowledge the blob upload.");
  return String(body.data.setBlob);
}
export function privateAddress(ip: string) {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(s) === 6) s = new URL(`http://[${s}]`).hostname.slice(1, -1);
  if (isIP(s) === 4) {
    const [a, b] = s.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  return (
    s.startsWith("64:ff9b::") ||
    s.startsWith("::") ||
    s.startsWith("fc") ||
    s.startsWith("fd") ||
    s.startsWith("fe8") ||
    s.startsWith("fe9") ||
    s.startsWith("fea") ||
    s.startsWith("feb") ||
    s.startsWith("ff")
  );
}
export async function fetchAttachment(
  input: string,
  redirects = 0,
  deadline = Date.now() + 30000,
): Promise<{
  data: Buffer;
  contentType: string;
  filename: string;
}> {
  let url: URL;
  try {
    url = new URL(normalizeBlockUrl(input, "bookmark"));
  } catch {
    return invalid("Invalid attachment URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    invalid("Attachments require an HTTP URL without credentials.");
  let filename: string;
  try {
    filename = decodeURIComponent(url.pathname.split("/").pop() || "attachment");
  } catch {
    return invalid("Attachment URL has an invalid filename encoding.");
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return invalid("Attachment download timed out.");
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const answers = await Promise.race([
    lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true }),
    new Promise<never>((_, reject) => {
      dnsTimer = setTimeout(
        () => reject(new ContractError("validation_error", "Attachment DNS lookup timed out.")),
        remaining,
      );
      dnsTimer.unref();
    }),
  ]).finally(() => clearTimeout(dnsTimer));
  if (!answers.length || answers.some((a) => privateAddress(a.address)))
    invalid("Private attachment addresses are not allowed.");
  const address = answers[0];
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        lookup: ((_host: any, opts: any, cb: any) =>
          opts?.all ? cb(null, [address]) : cb(null, address.address, address.family)) as any,
        timeout: 30000,
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) {
          res.resume();
          if (redirects >= 3 || !res.headers.location) {
            reject(new ContractError("validation_error", "Too many attachment redirects."));
            return;
          }
          fetchAttachment(new URL(res.headers.location, url).href, redirects + 1, deadline).then(resolve, reject);
          return;
        }
        if ((res.statusCode ?? 500) >= 400) {
          res.resume();
          reject(new ContractError("validation_error", `Attachment download failed with HTTP ${res.statusCode}.`));
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > LIMIT) {
            req.destroy(new ContractError("validation_error", "Files are limited to 20 MiB."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            data: Buffer.concat(chunks),
            contentType: res.headers["content-type"] ?? "application/octet-stream",
            filename,
          }),
        );
      },
    );
    const timer = setTimeout(
      () => req.destroy(new ContractError("validation_error", "Attachment download timed out.")),
      Math.max(1, deadline - Date.now()),
    );
    timer.unref();
    req.on("close", () => clearTimeout(timer));
    req.on("timeout", () => req.destroy(new ContractError("validation_error", "Attachment download timed out.")));
    req.on("error", reject);
    req.end();
  });
}
export async function handleContractUpload(req: IncomingMessage, res: ServerResponse) {
  const id = (req.url ?? "").split("?")[0].split("/").filter(Boolean).pop() ?? "";
  const item = pending.get(id);
  const respond = (status: number, data: unknown) => {
    res.statusCode = status;
    if (status === 413) res.setHeader("Connection", "close");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  };
  if (req.method !== "POST") {
    respond(405, { code: "validation_error", message: "POST required." });
    return;
  }
  if (!item || item.expiresAt < Date.now()) {
    pending.delete(id);
    respond(404, { code: "object_not_found", message: "Upload expired or not found." });
    return;
  }
  if (item.uploading || item.blobKey) {
    respond(409, { code: "validation_error", message: "Upload is already being processed or completed." });
    return;
  }
  const boundary = req.headers["content-type"]
    ?.match(/boundary=(?:"([^"]+)"|([^;]+))/)
    ?.slice(1)
    .find(Boolean)
    ?.trim();
  if (!boundary || boundary.length > 200) {
    respond(400, { code: "validation_error", message: "multipart/form-data required." });
    return;
  }
  item.uploading = true;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > LIMIT + 65536) {
        respond(413, { code: "validation_error", message: "Files are limited to 20 MiB." });
        req.resume();
        return;
      }
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks),
      marker = Buffer.from(`--${boundary}`);
    // The multipart scan accepts only a single name="file" part.
    const fileParts: Buffer[] = [];
    let position = body.indexOf(marker);
    while (position >= 0) {
      const next = body.indexOf(marker, position + marker.length);
      if (next < 0) break;
      const part = body.subarray(position + marker.length + 2, next - 2);
      const at = part.indexOf(Buffer.from("\r\n\r\n"));
      if (at >= 0 && /name="file"/.test(part.subarray(0, at).toString())) fileParts.push(part.subarray(at + 4));
      position = next;
    }
    if (fileParts.length !== 1) {
      respond(400, { code: "validation_error", message: "Exactly one file form field is required." });
      return;
    }
    if (fileParts[0].length > LIMIT) {
      respond(413, { code: "validation_error", message: "Files are limited to 20 MiB." });
      return;
    }
    item.blobKey = await uploadBlob(item.gql, item.workspaceId, fileParts[0], item.content_type);
    cacheUploadBytes(item, fileParts[0]);
    const session = await ContractSession.open(item.gql, item.workspaceId);
    try {
      session.meta.set(fileKey(item.id), item.blobKey);
      session.meta.set(`${fileKey(item.blobKey)}:meta`, { name: item.filename, mime: item.content_type });
      await session.saveMeta();
    } finally {
      session.close();
    }
    respond(200, { file_upload_id: item.id, file_ref: `file://${item.id}` });
  } catch (error) {
    const mapped = contractError(error);
    if (!res.headersSent) {
      const status = mapped
        ? { unauthorized: 401, rate_limited: 429, object_not_found: 404, validation_error: 400 }[mapped.code]
        : 502;
      respond(status, {
        code: mapped?.code ?? "validation_error",
        message: mapped?.message ?? "Upload did not complete.",
        ...(mapped?.retry_after_seconds === undefined ? {} : { retry_after_seconds: mapped.retry_after_seconds }),
      });
    }
  } finally {
    item.uploading = false;
  }
}
export class UploadStore {
  readonly pending = pending;
  private listener?: Server;
  private listenerUrl?: Promise<string>;
  constructor(
    readonly gql: GraphQLClient,
    readonly publicBaseUrl?: string,
    readonly httpMode = false,
  ) {}
  private url() {
    if (this.publicBaseUrl) return Promise.resolve(this.publicBaseUrl.replace(/\/+$/, "") + "/contract-uploads");
    if (this.httpMode) invalid("HTTP uploads require AFFINE_MCP_PUBLIC_BASE_URL.");
    return (this.listenerUrl ??= new Promise<string>((resolve, reject) => {
      this.listener = createServer((req, res) => {
        void handleContractUpload(req, res);
      });
      this.listener.on("error", reject);
      this.listener.listen(0, "127.0.0.1", () => {
        const address = this.listener!.address();
        if (typeof address === "object" && address) resolve(`http://127.0.0.1:${address.port}/contract-uploads`);
      });
      this.listener.unref();
    }));
  }
  close() {
    this.listener?.close();
    this.listener = undefined;
    this.listenerUrl = undefined;
    for (const item of pending.values()) {
      if (item.gql === this.gql) item.data = undefined;
    }
  }

  get(id: string, workspaceId: string) {
    const item = pending.get(id);
    if (!item || item.workspaceId !== workspaceId || (!item.blobKey && item.expiresAt < Date.now())) {
      if (item && item.expiresAt < Date.now()) pending.delete(id);
      return missing("Upload expired or not found.");
    }
    return item;
  }
  async create(workspaceId: string, filename: string, content_type: string, includeUrl = true) {
    if (!filename || /[\r\n\0]/.test(filename + content_type)) invalid("Invalid file metadata.");
    for (const [id, p] of pending) if (p.expiresAt < Date.now()) pending.delete(id);
    const base = includeUrl ? await this.url() : null;
    const item: UploadRecord = {
      id: randomUUID(),
      filename,
      content_type,
      expiresAt: Date.now() + 3600000,
      workspaceId,
      gql: this.gql,
    };
    pending.set(item.id, item);
    return {
      file_upload_id: item.id,
      upload_url: base ? `${base}/${item.id}` : undefined,
      headers: {},
      form_field: "file",
      suggested_markdown: `![${filename}](file://${item.id})`,
    };
  }
  async attach(workspaceId: string, data: Buffer, filename: string, contentType: string) {
    const created = await this.create(workspaceId, filename, contentType, false),
      item = this.get(created.file_upload_id, workspaceId);
    item.blobKey = await uploadBlob(this.gql, workspaceId, data, contentType);
    cacheUploadBytes(item, data);
    return { file_upload_id: item.id, suggested_markdown: `![${filename}](file://${item.blobKey})` };
  }
  cachedUpload(workspaceId: string, key: string): { data: Buffer; contentType: string } | undefined {
    const now = Date.now();
    for (const [id, item] of pending) {
      if (item.expiresAt < now) {
        pending.delete(id);
        continue;
      }
      if (item.workspaceId === workspaceId && item.blobKey === key && item.data) {
        return { data: item.data, contentType: item.content_type };
      }
    }
    return undefined;
  }
  resolve(ref: string, workspaceId: string, meta?: import("yjs").Map<any>) {
    const key = ref.startsWith("file://") ? ref.slice(7) : ref;
    if (!key || /[\r\n]/.test(key)) invalid("Invalid file reference.");
    const stored = meta?.get(fileKey(key));
    if (stored) return stored;
    const item = pending.get(key);
    if (item) {
      const live = this.get(key, workspaceId);
      if (!live.blobKey) invalid("File upload has not completed.");
      return live.blobKey;
    }
    return key;
  }
  resolveInfo(ref: string, workspaceId: string, meta?: import("yjs").Map<any>): { key: string; name?: string; mime?: string } {
    const rawKey = ref.startsWith("file://") ? ref.slice(7) : ref;
    const key = this.resolve(ref, workspaceId, meta);
    const pendingItem = pending.get(rawKey) ?? [...pending.values()].find((p) => p.workspaceId === workspaceId && p.blobKey === key);
    const storedMeta = meta?.get(`${fileKey(key)}:meta`);
    const metaObj = storedMeta && typeof storedMeta.toJSON === "function" ? storedMeta.toJSON() : storedMeta;
    return {
      key,
      name: pendingItem?.filename ?? (typeof metaObj?.name === "string" ? metaObj.name : undefined),
      mime: pendingItem?.content_type ?? (typeof metaObj?.mime === "string" ? metaObj.mime : undefined),
    };
  }
}
