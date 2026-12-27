# Linked Notion databases

An agent migrates linked Notion databases shaped like Persona Library, Creative Reference Library and Creative Briefs into existing Client Brain hub skeletons on AFFiNE 0.27.5. Relations stay ordered row-page links with a persisted Notion-to-AFFiNE ID map and repairable missing targets, files use AFFiNE's native Attachment column with 0.27.5 blob-reference handling, three Creative Briefs views keep their columns, nested filters and grouping across reloads, and inline databases land at their source positions without recreating skeleton doc or block IDs.

## Sub-features

- `K00` creates a fresh workspace on disposable AFFiNE 0.27.5.
- `K01` converts existing hub skeletons in place using `affine_create_database({ position: { after_block_id } })` and `position: { before_block_id }`, keeping the skeleton doc IDs and every pre-existing heading, paragraph and footer block ID intact while rejecting cross-page anchors, dual anchors and database-row anchors.
- `K02` verifies `relation_not_native` warnings on relation column creation and migrated row writes, ordered `LinkedPage` links across multiple targets (`[evB, evA]`), and persistence of `source_id_map` across a second fresh MCP server process (plus rejects database-row placement anchors).
- `K03` verifies `relation_target_missing` warnings naming unmigrated Notion source IDs without writing broken dangling links, records `pending_relations`, migrates the missing target later, runs `affine_update_data_source({ repair_relations: true })` to insert the link at its exact original position and sync the dual reverse column (`Research Evidence.Personas`) without changing existing database, column, row or doc IDs, and confirms repeat repair is idempotent.
- `K04` uploads real PNG and PDF files into a native `attachment` column (`Reference Image`) with row-page embeds so AFFiNE 0.27.5 `/blobs/v1/` downloads, `affine_get_file_content`, and `affine_fetch` export all pass from a second server process, while verifying `file_external_url_not_stored`, `attachment_blob_unreferenced` (on create and `update_properties`), `ui_export_drops_attachments` and `ui_export_drops_database_attachments` warnings.
- `K05` creates and queries three Creative Briefs views (`Default view`, `In Progress` with nested AND/OR + `group_by` `hide_empty: false`, and `Completed` with `is_one_of` + OR + exact ascending sort order on non-sorted inputs) plus verifies `view_filter_not_native` and strict subset filtering (`3/6` rows) on a relation-filtered saved view.
- `KU00` to `KU04` (browser) sign in from the signed-out base URL and verify inline placement order after reload, Persona Two's specific `Research Evidence & Signals` cell mention order and click navigation to the repaired target row doc, row-page media and Attachment column thumbnail rendering, and all three Creative Briefs views (tab names, visible column order, hidden `Notes` column, empty and non-empty groups, exact DOM row sets and sort order) before and after a full page reload.

## How to get to it (user POV)

- Call `affine_create_database` with `position: { after_block_id }` on an existing skeleton doc to place each database under its heading.
- Pass `source_id` on `affine_create_pages` (or `affine_update_page`) so the workspace stores the Notion-to-AFFiNE ID map, and reference targets by `{ source_id }`.
- After migrating late targets, call `affine_update_data_source({ data_source_id, repair_relations: true })` or `affine_update_page({ page_id, command: "repair_relations" })`.
- Store migrated row files in `files` (native `attachment` column) and embed them on the row page for AFFiNE 0.27.5 `/blobs/v1/` downloads and export survival.
- Create Creative Briefs views with `initial_view` and `affine_create_view` using `properties`, `filter` (including `is_one_of`), `sorts` and `group_by`.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.
- Chrome is installed for Playwright on the host.

- **API and browser.** Run `verify.sh linked`. `linked-databases-summary.json` and `linked-databases-ui-summary.json` must show zero failures and `secret_leaks: []`. Screenshots and a video are in `$RECEIPTS_DIR/linked-ui`.

## Gotchas

- The browser half reads `linked-databases-ids.json` from the API half's `RECEIPTS_DIR`, so run them in that order with the same directory.
- AFFiNE 0.27.5's `doc_blob_refs` extractor does not index blob keys inside `affine:database` `prop:cells` (`attachment` columns). Blobs must also be referenced by a doc block (such as on the row's linked page) for `/blobs/v1/` downloads, GC protection and browser loading.
