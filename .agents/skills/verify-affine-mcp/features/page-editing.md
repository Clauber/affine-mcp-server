# Page editing

An agent edits page Markdown with exact search-and-replace, inserts content after an anchor, links pages with mentions, and gets back the same Markdown it wrote.

## Sub-features

- `step-5` replaces a placeholder on a row page and inserts a `<mention-page>` after `## Key links` on Owner HQ.
- `C09-create_pages`, `C10-update_page` (update_properties), `C11-append_blocks`.
- `W01-no_match` returns a `no_match` warning and leaves the page unchanged.
- `W02-ambiguous-match` rejects a double match unless `replace_all_matches` is true.
- `W03-replace_content-guard` refuses to drop an inline database without `allow_deleting_content`.
- `W04-markdown-roundtrip` checks that fetch, then replace_content with the fetched Markdown, then fetch gives identical text.
- `W34` retains native linked-doc cards when a search-and-replace copies their unsupported token verbatim. Partial unsupported-token edits must fail atomically.
- `W35` fetches bracketed page titles as structured `<mention-page>` tags.
- `W36` permits removing the generated link of a trashed child.
- `W37` permits deleting an uncaptioned image while adding a divider. Native state dropped by intended deletion must warn.
- `W46` makes the old `append_markdown` with `strict: true` refuse an image inside a list item without writing, and keeps a heading inside a list item as the item's native child.
- `W47` lands an old `append_markdown` after a column group that ends the page, in fetch and in page order.
- `W48` makes the old `append_markdown` with `strict: true` refuse a horizontal rule inside a quote, alone and inside a list item, with a warning naming horizontal rules in blockquotes, and write nothing.
- `W49` keeps a list item's later paragraph and a horizontal rule inside an item as native children with `lossy: false`.
- `W50` keeps a bold link label and two links on one line as links with `lossy: false`.
- `W54` keeps a link label with a soft, two-space or backslash line break as one paragraph `Alpha\nBeta` linked throughout, `lossy: false`.
- `W57` makes the old `create_doc_from_markdown` with `strict: true` and no title give a linked, bold or code H1 a plain title and keep the H1 in the body, `lossy: false`; a plain H1 still becomes the title and leaves the body.
- `W58` makes the old `append_markdown` with `strict: true` refuse a link title, an empty link label, an aligned table and a `[!TIP]` alert with the content guard warning, and write nothing.
- `W59` stores `Before  \nAfter` as `Before\nAfter`.
- `W60` makes `update_content` refuse a toggle summary with a link title or an empty link label and leave the page unchanged.
- `W61` stores `**[T](LinkedPage:id)**` and `[**T**](LinkedPage:id)` as a bold page reference that exports as `**[id](LinkedPage:id)**`.
- `W65` makes the old `append_markdown` keep an ordered list's start with `lossy: false`: `42. Alpha\n43. Beta` exports a list starting at 42 and fetches as 42 and 43, `0. Zero` exports as 0, and `- Parent\n\n  5. child` exports unchanged.
- `W66` makes the old `append_markdown` with `strict: true` refuse `[**Alpha** Beta](LinkedPage:id)` with the content guard warning and the page unchanged, and accept `[**Alpha Beta**](LinkedPage:id)` as a bold page reference.
- `W67` checks `append_block`'s table header formatting contract (`tableCellDeltas` keeps explicit unbolded and bold header marks verbatim while plain `tableData` headers without deltas get `bold: true`) and proves via before/after `read_doc` that a rejected `LinkedPage` `update_table_cell` leaves the entire `tableCellDeltas` matrix and target `pageId` unchanged. The matching fast CI gate is `tests/test-table-header-deltas.mjs` and the full E2E check is `tests/test-block-editing.mjs`.
- Audit units cover table row backgrounds, column widths and cell annotations following content, UI numbered-list swaps, copied child-link marker removal, current UI aliases, and mentions inside collapsed toggles.

## How to get to it (user POV)

- Call `affine_update_page` with `command` set to `update_content`, `insert_content_after`, `replace_content` or `update_properties`. Call `affine_append_blocks`.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.

- **Patch and mention.** Run `verify.sh acceptance`. `acceptance-step-5.json` passes, and `outputs.owner_hq_markdown` shows the mention after Key links.
- **Rules.** Run `verify.sh conformance`. The `W01` to `W04` receipts pass. `W04` stores the first fetch in `outputs.first`.

## Gotchas

- AFFiNE 0.27.4 has no native columns block. Toggles are collapsible list items. The round trip compares Markdown text only.
- `affine_append_blocks` uses Notion API block objects. The contract does not define the block shape, so a mismatch is a contract question, not only an implementation bug.
