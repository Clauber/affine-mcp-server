import { createHash } from "node:crypto";
import { invalid } from "./errors.js";
export type Page<T> = {
  results: T[];
  has_more: boolean;
  next_cursor: string | null;
};
export function paginate<T>(
  items: T[],
  page_size = 100,
  start_cursor?: string | null,
  max = 100,
  query: unknown = "default",
): Page<T> {
  if (!Number.isInteger(page_size) || page_size < 1) invalid("page_size must be a positive integer.");
  const fingerprint = createHash("sha256").update(JSON.stringify(query)).digest("hex").slice(0, 24);
  let offset = 0;
  if (start_cursor) {
    let cursor: { f?: unknown; o?: unknown } | null;
    try {
      cursor = JSON.parse(Buffer.from(start_cursor, "base64url").toString());
    } catch {
      invalid("Invalid cursor.");
    }
    if (!cursor || cursor.f !== fingerprint || !Number.isSafeInteger(cursor.o) || (cursor.o as number) < 0)
      invalid("Cursor does not belong to this query.");
    offset = cursor.o as number;
  }
  const size = Math.min(page_size, max);
  const results = items.slice(offset, offset + size);
  const has_more = offset + size < items.length;
  return {
    results,
    has_more,
    next_cursor: has_more
      ? Buffer.from(JSON.stringify({ o: offset + size, f: fingerprint })).toString("base64url")
      : null,
  };
}
