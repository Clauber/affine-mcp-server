import { z } from "zod";
const shapes: Record<string, Record<string, z.ZodType>> = {
  affine_get_self: {
    workspace: z.object({ id: z.string(), name: z.string() }),
    user: z.object({ id: z.string(), name: z.string(), email: z.string(), type: z.string() }),
  },
  affine_get_users: { results: z.array(z.unknown()), next_cursor: z.string().nullable() },
  affine_get_teams: { results: z.array(z.unknown()) },
  affine_search: { results: z.array(z.unknown()), next_cursor: z.string().nullable() },
  affine_list_page_backlinks: { backlinks: z.array(z.unknown()) },
  affine_fetch: { id: z.string(), url: z.string() },
  affine_get_block_children: { results: z.array(z.unknown()), next_cursor: z.string().nullable() },
  affine_get_page_property: { type: z.string(), value: z.unknown(), next_cursor: z.string().nullable() },
  affine_create_pages: { pages: z.array(z.unknown()), warnings: z.array(z.unknown()) },
  affine_update_page: { page_id: z.string(), warnings: z.array(z.unknown()) },
  affine_append_blocks: { results: z.array(z.unknown()) },
  affine_move_pages: { moved: z.array(z.unknown()) },
  affine_duplicate_page: { async_task: z.object({ task_id: z.string() }).passthrough() },
  affine_delete_pages: { trashed: z.array(z.string()) },
  affine_restore_pages: { restored: z.array(z.string()) },
  affine_get_async_task: {
    status: z.enum(["queued", "running", "retrying", "succeeded", "failed"]),
    poll_after_seconds: z.number(),
  },
  affine_create_database: {
    database_id: z.string(),
    data_source_id: z.string(),
    url: z.string(),
    properties: z.record(z.string(), z.unknown()),
  },
  affine_update_data_source: { data_source_id: z.string(), properties: z.record(z.string(), z.unknown()) },
  affine_query_data_source: {
    results: z.array(z.unknown()),
    has_more: z.boolean(),
    next_cursor: z.string().nullable(),
  },
  affine_list_views: { results: z.array(z.unknown()) },
  affine_fetch_view: { view_id: z.string(), name: z.string(), type: z.string() },
  affine_create_view: { view_id: z.string(), url: z.string() },
  affine_update_view: { view_id: z.string() },
  affine_delete_databases: { trashed: z.array(z.string()) },
  affine_create_file_upload: {
    file_upload_id: z.string(),
    upload_url: z.string(),
    headers: z.record(z.string(), z.string()),
    form_field: z.string(),
    suggested_markdown: z.string(),
  },
  affine_create_attachment: { file_upload_id: z.string(), suggested_markdown: z.string() },
  affine_get_file_content: { content: z.string(), encoding: z.string() },
  affine_get_file_download_urls: { files: z.array(z.unknown()), unresolved: z.array(z.string()) },
  affine_create_comment: { comment_id: z.string(), discussion_id: z.string() },
  affine_get_comments: { discussions: z.array(z.unknown()) },
};
export function contractOutputSchemaFor(name: string) {
  const shape = Object.hasOwn(shapes, name) ? shapes[name] : undefined;
  if (!shape) return;
  const success = z.object(shape).passthrough();
  const error = z
    .object({
      code: z.enum(["object_not_found", "validation_error", "unauthorized", "rate_limited"]),
      message: z.string(),
      retry_after_seconds: z.number().optional(),
    })
    .passthrough();
  const shared = z
    .object({ ok: z.literal(false), error: z.string(), code: z.string(), retryable: z.boolean() })
    .passthrough();
  const async = z.object({ async_task: z.object({ task_id: z.string() }).passthrough() }).passthrough();
  const union = [
    success,
    error,
    shared,
    ...(["affine_create_pages", "affine_update_page"].includes(name) ? [async] : []),
  ];
  return z
    .object(Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, v.optional()])))
    .passthrough()
    .refine(
      (value) => union.some((branch) => branch.safeParse(value).success),
      "Expected the contract success shape or a structured error.",
    );
}
