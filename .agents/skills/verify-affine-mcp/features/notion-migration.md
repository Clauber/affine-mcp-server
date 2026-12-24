# Notion database migration

An agent migrates a Notion database, the VibeGate feature database from `tests/contract/fixtures/notion-vibegate-features.json`, and the AFFiNE web app shows the same title, rows, column order, option colors and view as the source. A database built earlier with the old tools is repaired in place without changing its IDs.

## Sub-features

- `N01`, `N02` give one native title property, Name, and a row that opens as a linked page titled from it.
- `N03` to `N05` keep all 16 properties in source type and order, in the schema and in the default view, with the row values intact.
- `N06` to `N08`, `N12` to `N14` map Notion option colors to AFFiNE tag colors, store brown as gray with one `color_fallback` warning, reject unknown names, default a color-less option to white and keep option IDs on color updates.
- `N09` to `N11`, `N15` to `N18` cover the view: its name, rename, reorder and hiding after a reload, the default name, the order in `create_view`, the title column that cannot be hidden, and unknown properties.
- `L00` to `L10` build the live pilot's exact shape (old tools plus the web app's first open: no database title, null header, the `{id: "title", width: 260}` view entry, U+200B row text and doc titles), repair it in one `affine_update_data_source` call (`L10`: title, Name as title, colors by id), keep database, column, option, row and linked-doc IDs, drop the stray view entry, rename the view, and repeat the repair with no change to the full read-back or the stored doc (`L07`).
- `N19`, `N20` check the old `update_database_row` title write on a linked row.
- `W42` to `W45` keep native state edits cannot express: an additive `affine_update_data_source` keeps the pilot's title stand-in view entry, `repair_media` with `move_captions` keeps a next paragraph that has a comment and center alignment and warns `native_state_preserved`, a board keeps its hidden group when `group_by` names the same property and resets it on another property, and the old `update_database_row` refuses an empty title on a linked row without writing.
- `W51` to `W53` keep native state through round-4 edits: title promotion carries underline, background and a comment that cover a row's whole text onto its linked-page reference without a warning and warns `native_state_dropped` naming the row and attribute for mixed formatting, removing a column group keeps a continuation note that has comments and warns `native_state_preserved` naming it (fetch keeps the text before and after), and `affine_update_view` with `properties` on the unpromoted pilot shape keeps the title stand-in's position, width and visibility.
- `W55`, `W56` keep native state through round-5 rewrites: title promotion keeps an existing reference's alias, params, underline, background and comment beside plain text equal to the title with no warning, and warns `native_state_dropped` naming the reference attribute when the row text links another page; removing a column group keeps a continuation note with a red or light and dark background and warns `native_state_preserved` naming `prop:background`, while a background equal to the previous note's merges with no warning.
- `W62` to `W64`, `W67`, `W68` keep native state through round-6 writes: the old `replace_doc_with_markdown` with `strict: true` and identical Markdown keeps a paragraph's comment range, background and center alignment with `lossy: false` and no warnings; with changed text `strict: true` is refused with the export and paragraph unchanged, and without it the replace is lossy, warns `native_state_dropped` naming the comment on the deleted characters, and the paragraph keeps center alignment and its red background; removing a column group after a red first note keeps `After` in its own default-background note and warns `native_state_preserved` naming `prop:background`, while equal default backgrounds merge with no warning; title promotion of a row holding two identical aliased references to its page warns `native_state_dropped` naming the row; and an edgeless-only note with index `z9` on a column page keeps `z9` after the old `append_markdown` and `append_block`.
- `W69` to `W73` keep native state on its own block through round-7 page-body replacements, by the old `replace_doc_with_markdown` and by `replace_content`: an identical strict replace keeps a comment under the second of two identical paragraphs with no warnings, dropping the first section keeps it under the remaining one, and reversing three identical sections leaves each paragraph with its own section's comment or a warning names the block; a block link keeps its target ID through an identical strict replace, and removing the target is lossy with a `native_state_dropped` warning naming the target ID; moving a column group before `Middle` with `update_content` or `replace_content` keeps the red/blue and default/red backgrounds of `Middle` and `After` in the requested order; a paragraph with a child numbered list starting at 42 exports, `lossy: false`, as an ordered list starting at 42; and an old replace that leaves a bookmark unchanged keeps the bookmark's block ID.
- `W74` to `W79` keep native state at its certain place through round-8 page-body writes, or the write refuses or names the block: with a real discussion and a red background on Section 1's copy of two `Context / Repeated text` sections, reordering the sections keeps both in Section 1 with no warning, and deleting Section 1 is a `validation_error` from `replace_content` naming the block and its ambiguous place with the page unchanged, warns `native_state_dropped` with `allow_deleting_content` and `user_confirmed`, is refused by `update_content` and by the old `replace_doc_with_markdown` with `strict: true`, and is `lossy: true` without strict; inserting a section at the start, middle or end of sections whose neighbours repeat at depth 2 or 3 keeps every state with no warning; a paragraph inserted inside a section that repeats the annotated text never takes that state; rewriting red `A`/`B` and blue `C`/`D` notes as `C D A B` is refused by the old replace with `strict: true` naming `note background`, is `lossy: true` with that warning without strict, and is refused by `replace_content` without confirmation, while an identical rewrite and a reorder within one note give no warning; the old replace with empty Markdown (`"\n"`, because the schema refuses `""`) and `allowEmpty: true` on a body of one empty paragraph leaves no paragraph with `removedEmptyParagraphs: 1`, and an identical non-empty replace keeps the empty paragraph's ID; and an empty paragraph with a background between repeated sections never moves onto a heading or text through `replace_content`.
- `P01` to `P03` keep three-level nested lists and turn an HTML block into an html code block with an `unsupported_markdown` warning.
- `U00` to `U06` (browser) sign in from the signed-out base URL and check the title column, column order, hidden column, view name and every option chip's color after a reload.

## How to get to it (user POV)

- Call `affine_create_database` with the Notion properties and colors and `initial_view`, then `affine_create_pages` under its `data_source_id`.
- Call `affine_create_view` and `affine_update_view` with a `properties` list for order and visibility.
- Repair an old database with `affine_update_data_source` `update_properties: {Name: {type: "title"}}`, then fix colors by option ID and rename the view.
- Open the page in the AFFiNE web app.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.
- Chrome is installed for Playwright on the host.

- **API and browser.** Run `verify.sh notion`. `notion-migration-summary.json` and `notion-migration-ui-summary.json` show no failures. Screenshots and a video are in `$RECEIPTS_DIR/ui`.

## Gotchas

- The browser half reads `notion-migration-ids.json` from the API half's `RECEIPTS_DIR`, so run them in that order with the same directory.
- Receipt keys named `headers` are redacted by the harness.
- AFFiNE 0.27.4 has no brown tag color; gray is the documented fallback.
