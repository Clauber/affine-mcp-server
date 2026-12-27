# Rows, schema and views

An agent reads a database schema, queries rows with filters and sorts, creates rows with typed values, and changes the schema additively without disturbing other properties or option IDs.

## Sub-features

- `step-3` creates a Sales Call row that sets all 14 writable property types and has a full Markdown body. It reads the row back in canonical `{id,type,[type]}` form, and the schema property count does not change.
- `step-4` adds one property, and every other property is byte-identical afterwards.
- `C17-create_database`, `C18-update_data_source`, `C19-query_data_source` (two-level and/or filter, sort), `C20-list_views`, `C21-fetch_view`, `C22-create_view`, `C23-update_view` (partial update).
- `E04-validation_error-unknown-option` never creates a select option implicitly. `E06-validation_error-view-types` rejects list, calendar, gallery and timeline.
- `P01-option-ids-preserved`, `P02-add-properties-isolated`, `G01-pagination`.
- `W68-linked-row-reference-title-update` (in `verify.sh regressions`, AEK-427) verifies that writing a linked row's own native `LinkedPage` reference delta back in `cells.Title` succeeds through both `update_database_row` and `update_database_rows` while preserving the reference and linked document title, and that empty/whitespace titles and mismatched `LinkedPage` title references are refused with nothing written.

## How to get to it (user POV)

- Call `affine_fetch` on a data source ID, `affine_query_data_source`, `affine_create_pages` with `parent.data_source_id`, and `affine_update_data_source`.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.

- **Typed row.** Run `verify.sh acceptance`. `acceptance-step-3.json` passes. `inputs.row_values` and the fetch call in `calls` show each value written and read.
- **Additive schema.** `acceptance-step-4.json` passes, and `outputs.unchanged_properties` lists every pre-existing property.
- **Rules.** Run `verify.sh conformance`. The `C17` to `C24`, `E04`, `E06`, `P01`, `P02` and `G01` receipts pass.

## Gotchas

- Filters use Notion filter JSON, such as `{property, status:{equals}}` and `{or:[...]}`. Sorts use `{property|timestamp, direction}`.
- A view query passes `{data_source_id, view_id}`.
- `created_time`, `last_edited_time` and `unique_id` are read-only. Rows never set them.
