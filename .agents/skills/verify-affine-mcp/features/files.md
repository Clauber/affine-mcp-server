# Files

An agent uploads a local file with a multipart POST to a server-issued URL, embeds it in a page, and reads it back by its `file://` reference.

## Sub-features

- `step-6` uploads a generated PNG, embeds `suggested_markdown` after `## Context`, and confirms the image reference in the fetched Markdown.
- `C25-create_file_upload` returns an upload URL that accepts the POST.
- `C26-create_attachment` creates an attachment from `text_content`.
- `C27-get_file_content` returns the text as text, and the PNG as base64 of the exact uploaded bytes.
- `C28-get_file_download_urls` embeds the uploaded PNG on a page, resolves the attached reference to a usable download URL, and lists unknown references in `unresolved`.

## How to get to it (user POV)

- Call `affine_create_file_upload`, then POST multipart to `upload_url` with `headers` and the file under `form_field`.
- Call `affine_create_attachment`, `affine_get_file_content` and `affine_get_file_download_urls`.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.

- **Upload and embed.** Run `verify.sh acceptance`. `acceptance-step-6.json` passes. `outputs.multipart_post.status` is 2xx, and `outputs.image_markdown` holds the same `file://` reference.
- **Read back.** Run `verify.sh conformance`. The `C25` to `C28` receipts pass.

## Gotchas

- In stdio mode, the upload URL is a loopback listener inside the MCP server process. It dies with that server.
- Upload header values are redacted in receipts.
- AFFiNE 0.27.5 enforces source-scoped blob downloads (`/blobs/v1/:key?sourceType=currentDoc&docId=...` discovered via `/readable-blob-manifest/v1`). An unattached upload has no usable AFFiNE HTTP download URL and stays in `unresolved` until embedded in a readable page.
