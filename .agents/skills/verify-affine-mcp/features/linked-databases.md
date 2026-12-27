# Linked Notion databases

An agent migrates linked Notion databases matching the real Persona Library (18 columns), VibeGate Creative Reference Library (21 columns) and Creative Briefs (19 columns) definitions into mirrored Client Brain hub skeletons (`Client & Persona Brain` and `Creative Briefs & Outputs` with linked-doc cards and single-empty-paragraph database docs) on AFFiNE 0.27.5. Relations stay ordered row-page links with a persisted Notion-to-AFFiNE ID map and repairable missing targets, files use AFFiNE's native Attachment column with 0.27.5 blob-reference handling, Creative Briefs keeps its exact three unsorted views (visible columns, nested filters, `hide_empty: true`, and manual `Brief Status` group order) across reloads, and inline databases land at their source positions without recreating skeleton doc or block IDs.

## Sub-features

- `K00` creates a fresh workspace on disposable AFFiNE 0.27.5.
- `K01` mirrors the live AFFiNE Client Brain skeletons (`Client & Persona Brain` hub with callout, `Evidence standard`, `Offer boundary`, `child_page` `Client, Services & Offer Truth`, and linked-doc cards for Persona Library, Research Evidence & Signals, and VibeGate Creative Reference Library; `Creative Briefs & Outputs` hub with callout, flow paragraph, inline `Ad Concepts`, linked-doc card for Creative Briefs, and `Nurture emails`; plus three single-empty-paragraph database skeleton docs verified to start with one empty paragraph), places the full 18/21/19-column inline databases in place on the two hubs using `affine_create_database({ position: { after_block_id } })` (including `child_page.block_id`) and `position: { before_block_id }`, also converts one empty single-paragraph skeleton doc in place with a title-only inline database, confirms all doc and sibling block IDs remain intact, verifies every column type and option name/color on readback for all three full schemas (including Notion brown `Learning Captured` -> `gray` fallback), and rejects cross-page, dual, and database-row anchors.
- `K02` verifies `relation_not_native` warnings on relation column creation and migrated Persona Library row writes, ordered `LinkedPage` links across multiple targets (`[evB, evA]`), atomic `source_id` uniqueness checks, and persistence of `source_id_map` across a second fresh MCP server process.
- `K03` verifies `relation_target_missing` warnings naming unmigrated Notion source IDs without writing broken dangling links, records `pending_relations`, migrates the missing target later with its own source-side links, runs `affine_update_data_source({ repair_relations: true })` per database to insert each deferred link at its exact original position in its own cell without changing existing database, column, row or doc IDs, verifies repeat repair is idempotent, and verifies that a later `affine_update_page({ command: "update_properties" })` edit to one side of a paired relation warns `dual_relation_not_synced` without mutating the other side.
- `K04` uploads real PNG and PDF files into VibeGate Creative Reference Library's native `attachment` column (`Reference Image`) with row-page embeds so AFFiNE 0.27.5 `/blobs/v1/` downloads, `affine_get_file_content`, and `affine_fetch` export all pass from a second server process, repairs Persona Library's own deferred `Creative Patterns & Concepts` link to the newly migrated reference row, and verifies `file_external_url_not_stored`, `attachment_blob_unreferenced` (on create and `update_properties`), `ui_export_drops_attachments` and `ui_export_drops_database_attachments` warnings.
- `K05` creates and queries the real 19-column Creative Briefs views (all three table views, zero sorts): `Default view` (9 visible + 10 hidden columns, no filter/group), `In Progress` (8 visible + 11 hidden columns, nested `AND(OR(Launch State = 'Not Launched', Launch State is_empty), Brief Status != 'Archived')`, `group_by` `Brief Status` with `hide_empty: true` and `sort: "manual"` + 8-entry `order`), and `Completed` (7 visible + 12 hidden columns, 4-way OR via `is_one_of` + `Brief Status = 'Archived'`, no group), verifying every visible and hidden column in order, exact row subsets, per-side repair of `VibeGate Creative Reference Library.Creative Briefs`, and `view_filter_not_native` on a relation-filtered view on `Research Evidence & Signals`.
- `KU00` to `KU04` (browser) sign in from the signed-out base URL and verify exact DOM order on both mirrored hubs after reload, exact 18-column Persona Library order, Persona Two's specific `Research Evidence & Signals` cell mention order and click navigation to the repaired target row doc, exact 21-column VibeGate Creative Reference Library order with row-page media and Attachment column thumbnail rendering, and all three Creative Briefs views (exact 3 tabs, exact 9/8/7 visible columns in order, exact 9/5/4 matching rows, `hide_empty: true` hiding empty groups, and exact manual `Brief Status` group order `Idea`, `Upcoming`, `Briefing Shared`, `Approved`, `No Brief Status`) before and after a full page reload.

## How to get to it (user POV)

- Call `affine_create_database` with `position: { after_block_id }` or `position: { before_block_id }` (including `child_page.block_id` returned by `affine_get_block_children`) on an existing skeleton doc to place each inline database at its exact Notion position.
- Pass `source_id` on `affine_create_pages` (or `affine_update_page`) so the workspace stores the Notion-to-AFFiNE ID map, and reference targets by `{ source_id }`.
- After migrating late targets, call `affine_update_data_source({ data_source_id, repair_relations: true })` or `affine_update_page({ page_id, command: "repair_relations" })`.
- Store migrated row files in `files` (native `attachment` column) and embed them on the row page for AFFiNE 0.27.5 `/blobs/v1/` downloads and export survival.
- Create Creative Briefs views with `initial_view` and `affine_create_view` using `properties`, `filter` (including `is_one_of`), and `group_by` (including `hide_empty: true`, `sort: "manual"`, and explicit `order`).

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.
- Chrome is installed for Playwright on the host.

- **API and browser.** Run `verify.sh linked`. `linked-databases-summary.json` and `linked-databases-ui-summary.json` must show zero failures and `secret_leaks: []`. Screenshots and a video are in `$RECEIPTS_DIR/linked-ui`.

## Gotchas

- The browser half reads `linked-databases-ids.json` from the API half's `RECEIPTS_DIR`, so run them in that order with the same directory.
- AFFiNE 0.27.5's `doc_blob_refs` extractor does not index blob keys inside `affine:database` `prop:cells` (`attachment` columns). Blobs must also be referenced by a doc block (such as on the row's linked page) for `/blobs/v1/` downloads, GC protection and browser loading.
- AFFiNE 0.27.5 orders groups natively using `view.groupProperties` (`sortByManually`) with `"Ungroups"` for empty values; passing `group_by.sort: "manual"` with `group_by.order` writes `groupProperties` in exact order while keeping `groupBy.sort.desc = false`.
