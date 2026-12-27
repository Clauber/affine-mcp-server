import { invalid } from "./errors.js";
export type ContractRef =
  | {
      kind: "page";
      docId: string;
    }
  | {
      kind: "block";
      docId: string;
      blockId: string;
    }
  | {
      kind: "view";
      docId: string;
      blockId: string;
      viewId: string;
    };
export const normalizeId = (id: string) =>
  /^[a-f0-9]{32}$/i.test(id)
    ? id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5").toLowerCase()
    : /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
      ? id.toLowerCase()
      : id;
export function parseContractRef(input: string, workspaceId: string): ContractRef {
  if (typeof input !== "string" || !input.trim()) invalid("An object ID is required.");
  let parts: string[];
  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return invalid("Invalid AFFiNE URL.");
    }
    if (url.username || url.password) invalid("AFFiNE URLs cannot contain credentials.");
    let path: string[];
    try {
      path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      return invalid("Malformed URL encoding.");
    }
    const i = path.indexOf("workspace");
    if (i < 0 || path.length !== i + 3) invalid("Expected an AFFiNE workspace document URL.");
    if (normalizeId(path[i + 1]) !== normalizeId(workspaceId)) invalid("The URL belongs to another workspace.");
    parts = [path[i + 2]];
    const block = url.searchParams.get("blockIds");
    const view = url.searchParams.get("viewId");
    if (block) parts.push(block);
    if (view) {
      if (!block) invalid("A view URL requires blockIds.");
      parts.push(view);
    }
  } else parts = input.split(":");
  if (parts.length > 3 || parts.some((p) => !p || /[\s/?#\\:]/.test(p))) invalid("Invalid object ID.");
  parts = parts.map(normalizeId);
  const [docId, blockId, viewId] = parts;
  return viewId
    ? { kind: "view", docId, blockId, viewId }
    : blockId
      ? { kind: "block", docId, blockId }
      : { kind: "page", docId };
}
export function formatContractRef(ref: ContractRef, workspaceId: string, baseUrl: string) {
  const url = new URL(
    `${baseUrl.replace(/\/+$/, "")}/workspace/${encodeURIComponent(workspaceId)}/${encodeURIComponent(ref.docId)}`,
  );
  let id = ref.docId;
  if (ref.kind !== "page") {
    id += `:${ref.blockId}`;
    url.searchParams.set("blockIds", ref.blockId);
  }
  if (ref.kind === "view") {
    id += `:${ref.viewId}`;
    url.searchParams.set("viewId", ref.viewId);
  }
  return { id, url: url.href };
}
