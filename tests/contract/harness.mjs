// Black-box harness for the Notion contract suites. It talks to the server only over MCP stdio,
// never imports src/, and writes one redacted JSON receipt per step or check.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const env = process.env;

export const config = {
  entry: path.resolve(env.AFFINE_MCP_ENTRY || path.join(repoDir, "dist", "index.js")),
  baseUrl: (env.AFFINE_BASE_URL || `http://localhost:${env.PORT || 3412}`).replace(/\/+$/, ""),
  email: env.AFFINE_ADMIN_EMAIL || env.AFFINE_EMAIL,
  password: env.AFFINE_ADMIN_PASSWORD || env.AFFINE_PASSWORD,
  timeout: Number(env.MCP_TOOL_TIMEOUT_MS || 60000),
  verbose: env.CONTRACT_VERBOSE === "1",
};
if (!config.email || !config.password) {
  throw new Error("Set AFFINE_ADMIN_EMAIL and AFFINE_ADMIN_PASSWORD (or AFFINE_EMAIL/AFFINE_PASSWORD) for the disposable stack.");
}

// The shared safety module refuses non-loopback targets unless explicitly confirmed.
env.AFFINE_BASE_URL = config.baseUrl;
const { testResourceName, testTempPath } = await import("../require-destructive-test-safety.mjs");
export { testResourceName, testTempPath };

// Resolved on first run so read-only callers (doctor) create nothing.
let receiptsDir;
function ensureReceiptsDir() {
  receiptsDir ??= env.RECEIPTS_DIR ? path.resolve(env.RECEIPTS_DIR) : mkdtempSync(path.join(tmpdir(), "affine-contract-receipts-"));
  mkdirSync(receiptsDir, { recursive: true, mode: 0o700 });
  return receiptsDir;
}

// ---------- secrets and receipts ----------

const secrets = new Set([config.password]);
export function registerSecret(value) {
  if (typeof value === "string" && value.length >= 6) secrets.add(value);
}
const SECRET_KEY = /cookie|password|passwd|token|secret|authorization|api[_-]?key|session/i;
const SECRET_QUERY = /([?&][^=&#\s"]*(?:token|sig|signature|secret|auth|key)[^=&#\s"]*=)[^&#\s"]+/gi;
const MAX_STRING = 6000;

export function redact(value, key = "") {
  if (typeof value === "string") {
    let out = value;
    for (const secret of secrets) out = out.split(secret).join("[redacted]");
    out = out.replace(SECRET_QUERY, "$1[redacted]");
    return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…[truncated ${out.length - MAX_STRING} chars]` : out;
  }
  if (Array.isArray(value)) return value.map(item => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (SECRET_KEY.test(k)) return [k, "[redacted]"];
      // Upload headers can carry one-time credentials; keep the names, drop the values.
      if (key === "headers" || k === "headers") {
        return [k, v && typeof v === "object" ? Object.fromEntries(Object.keys(v).map(h => [h, "[redacted]"])) : "[redacted]"];
      }
      return [k, redact(v, k)];
    }));
  }
  return value;
}

export function gitInfo(file) {
  const dir = path.dirname(file);
  try {
    const sha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim() !== "";
    return { sha, dirty };
  } catch {
    return { sha: null, dirty: null };
  }
}

// ---------- MCP server ----------

const INHERITED_AUTH = [
  "AFFINE_COOKIE", "AFFINE_API_TOKEN", "AFFINE_HEADERS_JSON", "AFFINE_WORKSPACE_ID", "AFFINE_ADMIN_PASSWORD",
  "AFFINE_TOOL_PROFILE", "AFFINE_DISABLED_GROUPS", "AFFINE_DISABLED_TOOLS", "MCP_TRANSPORT",
];

export async function startServer({ label = "main", workspaceId, email = config.email, password = config.password, loginAtStart = "sync", extraEnv = {} } = {}) {
  if (!existsSync(config.entry)) {
    throw new Error(`Server entry not found: ${config.entry}. Build it (npm run build) or set AFFINE_MCP_ENTRY.`);
  }
  registerSecret(password);
  const childEnv = { ...process.env };
  for (const name of INHERITED_AUTH) delete childEnv[name];
  Object.assign(childEnv, {
    AFFINE_BASE_URL: config.baseUrl,
    AFFINE_EMAIL: email,
    AFFINE_PASSWORD: password,
    AFFINE_LOGIN_AT_START: loginAtStart,
    XDG_CONFIG_HOME: testTempPath(`xdg-${label}`),
  }, extraEnv);
  if (workspaceId) childEnv.AFFINE_WORKSPACE_ID = workspaceId;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [config.entry],
    cwd: path.resolve(path.dirname(config.entry), ".."),
    env: childEnv,
    stderr: "pipe",
  });
  const tail = [];
  transport.stderr?.on("data", chunk => {
    const text = redact(String(chunk));
    if (config.verbose) process.stderr.write(`[mcp:${label}] ${text}`);
    tail.push(...text.split("\n").filter(Boolean));
    tail.splice(0, Math.max(0, tail.length - 60));
  });
  const client = new Client({ name: "affine-contract-harness", version: "1.0.0" });
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(`MCP server (${label}) failed to start: ${error.message}\n${tail.join("\n")}`);
  }

  return {
    label,
    stderrTail: () => tail.join("\n"),
    async toolNames() {
      const { tools } = await client.listTools();
      return tools.map(tool => tool.name);
    },
    async call(name, args = {}) {
      const started = Date.now();
      try {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: config.timeout });
        return { isError: Boolean(result.isError), payload: parsePayload(result), ms: Date.now() - started };
      } catch (error) {
        return { isError: true, payload: { transport_error: error.message }, ms: Date.now() - started };
      }
    },
    async close() {
      await client.close().catch(() => {});
    },
  };
}

function parsePayload(result) {
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  const text = (result.content || []).filter(part => part.type === "text").map(part => part.text).join("\n");
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

export const CONTRACT_TOOLS = [
  "affine_get_self", "affine_get_users", "affine_get_teams", "affine_search", "affine_list_page_backlinks",
  "affine_fetch", "affine_get_block_children", "affine_get_page_property", "affine_create_pages", "affine_update_page",
  "affine_append_blocks", "affine_move_pages", "affine_duplicate_page", "affine_delete_pages", "affine_restore_pages",
  "affine_get_async_task", "affine_create_database", "affine_update_data_source", "affine_query_data_source",
  "affine_list_views", "affine_fetch_view", "affine_create_view", "affine_update_view", "affine_delete_databases",
  "affine_create_file_upload", "affine_create_attachment", "affine_get_file_content", "affine_get_file_download_urls",
  "affine_create_comment", "affine_get_comments",
];

// Creates a disposable workspace with the existing create_workspace tool, then starts the server
// pinned to it so every affine_* call uses only contract arguments. Records into check `r`.
export async function freshWorkspaceServer(r, suite) {
  const bootstrap = await startServer({ label: `${suite}-bootstrap` });
  let workspaceId;
  try {
    const created = r.ok(await r.callOn(bootstrap, "create_workspace", { name: testResourceName(`notion-contract-${suite}`) }), "create_workspace");
    workspaceId = r.need(created.id, "create_workspace id");
  } finally {
    await bootstrap.close();
  }
  const server = await startServer({ label: suite, workspaceId });
  const tools = await server.toolNames();
  r.output("workspace_id", workspaceId);
  r.output("missing_contract_tools", CONTRACT_TOOLS.filter(name => !tools.includes(name)));
  return { server, workspaceId };
}

// ---------- shape checks ----------

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const describe = value => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
function typeMatches(value, type) {
  if (type === "any") return value !== undefined;
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isObject(value);
  return typeof value === type;
}

// spec: "string" | "number|null" | [itemSpec] | { key: spec, "optionalKey?": spec }
export function shapeProblems(value, spec, at = "$") {
  if (typeof spec === "string") {
    return spec.split("|").some(type => typeMatches(value, type)) ? [] : [`${at}: expected ${spec}, got ${describe(value)}`];
  }
  if (Array.isArray(spec)) {
    if (!Array.isArray(value)) return [`${at}: expected array, got ${describe(value)}`];
    return value.flatMap((item, index) => shapeProblems(item, spec[0], `${at}[${index}]`));
  }
  if (!isObject(value)) return [`${at}: expected object, got ${describe(value)}`];
  return Object.entries(spec).flatMap(([rawKey, sub]) => {
    const optional = rawKey.endsWith("?");
    const key = optional ? rawKey.slice(0, -1) : rawKey;
    if (value[key] === undefined) return optional ? [] : [`${at}.${key}: missing`];
    if (optional && value[key] === null) return [];
    return shapeProblems(value[key], sub, `${at}.${key}`);
  });
}

// Contract result shapes, transcribed from docs/notion-contract.md.
const WARNINGS = [{ code: "string", message: "string" }];
export const SHAPES = {
  get_self: { workspace: { id: "string", name: "string" }, user: { id: "string", name: "string", email: "string", type: "string" } },
  get_users: { results: [{ id: "string", name: "string", email: "string|null", type: "string" }], has_more: "boolean", next_cursor: "string|null" },
  get_teams: { results: [{ id: "string", name: "string" }] },
  search: {
    results: [{ id: "string", url: "string", type: "string", title: "string", path: "any", parent_id: "string|null", last_edited_time: "string|number" }],
    has_more: "boolean",
    next_cursor: "string|null",
  },
  list_page_backlinks: { backlinks: [{ type: "string", source: { id: "string", url: "string", title: "string", last_edited_time: "string|number" }, "block_id?": "string" }] },
  fetch_page: {
    id: "string", url: "string", title: "string", icon: "any|null", cover: "any|null", parent: "any", path: "any",
    properties: "object", markdown: "string", last_edited_time: "string|number", truncated: "boolean", unknown_block_ids: "array",
  },
  fetch_database: {
    id: "string", url: "string", title: "string",
    data_sources: [{ data_source_id: "string", name: "string" }],
    views: [{ view_id: "string", name: "string", type: "string" }],
    schema: "object",
  },
  fetch_data_source: { data_source_id: "string", database_id: "string", title: "string", properties: "object" },
  schema_property: { id: "string", type: "string", "options?": [{ id: "string", name: "string" }], "relation_target?": "any", "formula?": "any" },
  get_block_children: { results: [{ id: "string", type: "string", has_children: "boolean", content: "any", "child_database_id?": "string" }], has_more: "boolean", next_cursor: "string|null" },
  get_page_property: { type: "string", value: "any", next_cursor: "string|null" },
  create_pages: { pages: [{ id: "string", url: "string", properties: "object" }], warnings: WARNINGS },
  update_page: { page_id: "string", warnings: WARNINGS },
  append_blocks: { results: [{ id: "string", type: "string" }] },
  move_pages: { moved: [{ id: "string", url: "string", parent: "any" }] },
  async_task_ref: { async_task: "string|object" },
  get_async_task: { status: "string", poll_after_seconds: "number" },
  trashed: { trashed: ["string"] },
  restored: { restored: ["string"] },
  create_database: { database_id: "string", data_source_id: "string", url: "string", properties: "object" },
  update_data_source: { data_source_id: "string", properties: "object" },
  query_data_source: { results: [{ id: "string", url: "string", properties: "object" }], has_more: "boolean", next_cursor: "string|null" },
  view: { view_id: "string", name: "string", type: "string", filter: "any|null", sorts: "any|null", group_by: "any|null", properties: [{ property_id: "string", visible: "boolean" }] },
  create_view: { view_id: "string", url: "string" },
  update_view: { view_id: "string" },
  create_file_upload: { file_upload_id: "string", upload_url: "string", headers: "object", form_field: "string", suggested_markdown: "string" },
  create_attachment: { file_upload_id: "string", suggested_markdown: "string" },
  get_file_download_urls: { files: [{ reference: "string", url: "string" }], unresolved: "array" },
  create_comment: { comment_id: "string", discussion_id: "string" },
  get_comments: { discussions: [{ id: "string", resolved: "boolean", comments: [{ id: "string", author: "any", markdown: "string", created_time: "string|number" }] }] },
  error: { code: "string", message: "string" },
};
export const ERROR_CODES = new Set(["object_not_found", "validation_error", "unauthorized", "rate_limited"]);

// ---------- typed property values ----------
// One place decides the wire form of property values. It follows the Notion API typed form
// ({select:{name}}, {date:{start,end}}, ...) with the contract's own type names.

const richText = content => [{ type: "text", text: { content } }];
export function writeValue(type, value) {
  switch (type) {
    case "title": return { title: richText(value) };
    case "rich_text": return { rich_text: richText(value) };
    case "number": return { number: value };
    case "select": return { select: { name: value } };
    case "status": return { status: { name: value } };
    case "multi_select": return { multi_select: value.map(name => ({ name })) };
    case "date": return { date: { start: value.start, end: value.end ?? null } };
    case "checkbox": return { checkbox: value };
    case "url": return { url: value };
    case "email": return { email: value };
    case "phone": return { phone: value };
    case "people": return { people: value.map(id => ({ id })) };
    case "relation": return { relation: value.map(id => ({ id })) };
    case "files": return { files: value.map(file => ({ name: file.name, type: "file_upload", file_upload: { id: file.file_upload_id } })) };
    default: throw new Error(`No write form for read-only or unknown type ${type}`);
  }
}

export function writeProperties(schemaTypes, values) {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => {
    const type = schemaTypes[name];
    if (!type) throw new Error(`Template value for unknown property ${name}`);
    return [name, writeValue(type, value)];
  }));
}

const textOf = value => {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(part => (typeof part === "string" ? part : part.plain_text ?? part.text?.content ?? part.content ?? "")).join("");
  return value.content ?? value.plain_text ?? null;
};
const nameOf = option => (option == null ? null : typeof option === "string" ? option : option.name ?? null);
const idOf = item => (typeof item === "string" ? item : item?.id ?? null);

// Reads a value in either the typed form ({type, select:{...}}) or a flat form ("Sales Call").
export function readValue(type, raw) {
  const wireKey = type === "phone" && raw && typeof raw === "object" && "phone_number" in raw ? "phone_number" : type;
  const inner = raw && typeof raw === "object" && !Array.isArray(raw) && wireKey in raw ? raw[wireKey] : raw;
  switch (type) {
    case "title": case "rich_text": case "email": case "phone": case "url": return textOf(inner);
    case "select": case "status": return nameOf(inner);
    case "multi_select": return (inner ?? []).map(nameOf).sort();
    case "date": return inner == null ? null : typeof inner === "string" ? { start: inner, end: null } : { start: inner.start ?? null, end: inner.end ?? null };
    case "people": case "relation": return (inner ?? []).map(idOf).sort();
    default: return inner;
  }
}

// Output values use Notion's canonical shape {id, type, [type]: value}.
export function canonicalValueProblems(properties, schemaTypes) {
  return Object.entries(schemaTypes).flatMap(([name, type]) => {
    const value = properties?.[name];
    if (!isObject(value)) return [`${name}: expected {id,type,${type}}, got ${describe(value)}`];
    const problems = [];
    if (typeof value.id !== "string") problems.push(`${name}.id missing`);
    if (value.type !== type) problems.push(`${name}.type is ${value.type}, expected ${type}`);
    if (!(type in value)) problems.push(`${name}.${type} key missing`);
    return problems;
  });
}

// shortcut: tiny inline self-check of the codec; move to its own test file if it grows.
assert.equal(readValue("select", writeValue("select", "Sales Call")), "Sales Call");
assert.equal(readValue("select", { id: "x", type: "select", select: { id: "o", name: "A" } }), "A");
assert.equal(readValue("title", writeValue("title", "Row")), "Row");
assert.deepEqual(readValue("multi_select", writeValue("multi_select", ["b", "a"])), ["a", "b"]);
assert.deepEqual(readValue("date", writeValue("date", { start: "2026-01-02", end: "2026-01-03" })), { start: "2026-01-02", end: "2026-01-03" });
assert.equal(readValue("phone", { phone_number: "+1 555 0100" }), "+1 555 0100");
assert.deepEqual(readValue("relation", writeValue("relation", ["p2", "p1"])), ["p1", "p2"]);
assert.equal(readValue("number", 4), 4);

// ---------- IDs, files, uploads ----------

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FILE_REF = /file:\/\/[^\s)"'<>]+/;
export const randomUuid = () => crypto.randomUUID();

// A real 24x16 RGB PNG built from scratch, so uploads carry a decodable image.
export function pngBytes(width = 24, height = 16) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    rows.push(0);
    for (let x = 0; x < width; x += 1) rows.push((x * 10) & 255, (y * 15) & 255, 160);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Sends a file the way a client would after affine_create_file_upload: one multipart POST.
export async function postMultipart(upload, bytes, filename, contentType) {
  const headers = {};
  for (const [name, value] of Object.entries(upload.headers || {})) {
    registerSecret(String(value));
    if (name.toLowerCase() !== "content-type") headers[name] = String(value);
  }
  const form = new FormData();
  form.append(upload.form_field || "file", new Blob([bytes], { type: contentType }), filename);
  const response = await fetch(upload.upload_url, { method: "POST", headers, body: form });
  const body = await response.text();
  return { status: response.status, body: body.slice(0, 2000) };
}

// ---------- runs, checks, receipts ----------

class CheckFailure extends Error {}
class NotTestable extends Error {}

export function createRun(suite) {
  const results = [];
  const entryGit = gitInfo(config.entry);
  const receiptsDir = ensureReceiptsDir();
  const run = { server: null, suite };

  run.check = async (id, title, fn) => {
    const receipt = {
      suite, id, title, status: "fail",
      entry: config.entry, entry_sha: entryGit.sha, entry_dirty: entryGit.dirty,
      started_at: new Date().toISOString(), duration_ms: 0,
      inputs: {}, calls: [], outputs: {}, failures: [],
    };
    const fail = message => { throw new CheckFailure(message); };
    const r = {
      input: (key, value) => { receipt.inputs[key] = value; },
      output: (key, value) => { receipt.outputs[key] = value; },
      note: message => { receipt.outputs.notes = [...(receipt.outputs.notes || []), message]; },
      async callOn(server, tool, args = {}) {
        const res = await server.call(tool, args);
        receipt.calls.push({ server: server.label, tool, args, isError: res.isError, ms: res.ms, result: res.payload });
        return res;
      },
      call: (tool, args) => r.callOn(run.server, tool, args),
      // Calls a tool that must succeed, and checks its result shape when a spec is given.
      async tool(tool, args, spec, label = tool) {
        const payload = r.ok(await r.call(tool, args), label);
        return spec ? r.shape(payload, spec, label) : payload;
      },
      assert(condition, message) { if (!condition) fail(message); },
      need(value, what) {
        if (value === undefined || value === null) fail(`blocked: ${what} is unavailable because an earlier step or fixture failed`);
        return value;
      },
      ok(res, label) {
        if (res.isError) fail(`${label} returned an error: ${JSON.stringify(redact(res.payload)).slice(0, 600)}`);
        return res.payload;
      },
      shape(value, spec, label) {
        const problems = shapeProblems(value, spec);
        if (problems.length) fail(`${label} shape: ${problems.slice(0, 8).join("; ")}`);
        return value;
      },
      error(res, code, label) {
        if (!res.isError) fail(`${label}: expected error ${code}, got success ${JSON.stringify(redact(res.payload)).slice(0, 400)}`);
        const problems = shapeProblems(res.payload, SHAPES.error);
        if (problems.length) fail(`${label}: error is not {code,message}: ${JSON.stringify(redact(res.payload)).slice(0, 400)}`);
        if (res.payload.code !== code) fail(`${label}: expected code ${code}, got ${res.payload.code}: ${res.payload.message}`);
        return res.payload;
      },
      notTestable(reason) { throw new NotTestable(reason); },
    };

    const started = Date.now();
    try {
      await fn(r);
      receipt.status = "pass";
    } catch (error) {
      if (error instanceof NotTestable) {
        receipt.status = "not_testable";
        receipt.reason = error.message;
      } else {
        receipt.status = "fail";
        receipt.failures.push(error instanceof CheckFailure ? error.message : `unexpected: ${error.stack || error}`);
      }
    }
    receipt.duration_ms = Date.now() - started;
    const file = path.join(receiptsDir, `${suite}-${id}.json`);
    writeFileSync(file, `${JSON.stringify(redact(receipt), null, 2)}\n`, { mode: 0o600 });
    const reason = receipt.reason || receipt.failures[0] || "";
    results.push({ id, title, status: receipt.status, reason: redact(reason), receipt: path.basename(file) });
    console.log(`${receipt.status.toUpperCase().padEnd(12)} ${id} ${title}${reason ? ` :: ${redact(reason).slice(0, 300)}` : ""}`);
    return receipt.status === "pass";
  };

  run.finish = async ({ workspaceId } = {}) => {
    const leaks = readdirSync(receiptsDir)
      .filter(name => name.startsWith(`${suite}-`) && name.endsWith(".json"))
      .filter(name => {
        const text = readFileSync(path.join(receiptsDir, name), "utf8");
        return [...secrets].some(secret => text.includes(secret)) || /set-cookie|affine_session=/i.test(text);
      });
    const summary = {
      suite, entry: config.entry, entry_sha: entryGit.sha, entry_dirty: entryGit.dirty,
      base_url: config.baseUrl, workspace_id: workspaceId ?? null, finished_at: new Date().toISOString(),
      counts: Object.fromEntries(["pass", "fail", "not_testable"].map(s => [s, results.filter(x => x.status === s).length])),
      secret_leaks: leaks, results,
    };
    writeFileSync(path.join(receiptsDir, `${suite}-summary.json`), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    console.log(`\n${suite}: ${summary.counts.pass} pass, ${summary.counts.fail} fail, ${summary.counts.not_testable} not testable`);
    console.log(`entry ${config.entry} @ ${entryGit.sha ?? "unknown"}${entryGit.dirty ? " (dirty)" : ""}`);
    console.log(`receipts ${receiptsDir}`);
    if (leaks.length) console.error(`SECRET LEAK in receipts: ${leaks.join(", ")}`);
    await run.server?.close();
    return summary.counts.fail === 0 && leaks.length === 0 ? 0 : 1;
  };

  return run;
}

// Pages through a list tool until has_more is false, collecting results.
export async function collectAll(r, tool, args, { limit = 20 } = {}) {
  const all = [];
  let cursor;
  for (let page = 0; page < limit; page += 1) {
    const payload = r.ok(await r.call(tool, cursor ? { ...args, start_cursor: cursor } : args), tool);
    all.push(...(payload.results || []));
    if (!payload.has_more || !payload.next_cursor) return all;
    cursor = payload.next_cursor;
  }
  return all;
}
