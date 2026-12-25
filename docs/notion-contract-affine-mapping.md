# How the Notion contract maps onto AFFiNE

[notion-contract.md](notion-contract.md) defines the `affine_*` tools. This page records how each Notion concept is stored in AFFiNE and where AFFiNE cannot match Notion.

## Object model

| Notion object | AFFiNE storage | Contract `id` |
| --- | --- | --- |
| Page | A doc | The doc ID |
| Database row | A doc. Its row in the database is an `affine:paragraph` child of the `affine:database` block, and the row title is a linked-doc reference to that doc. Typed cells live in the database block's `prop:cells`, keyed by the row block ID. | The row's doc ID |
| Database and data source | An inline `affine:database` block inside a host doc | `<docId>:<blockId>`, the same value in `database_id` and `data_source_id` |
| View | An entry in the database block's `prop:views` | `<docId>:<blockId>:<viewId>` |
| Block | Any block inside a doc | `<docId>:<blockId>` |
| File | A workspace blob | `file://<blobKey>` |
| Discussion | A top-level AFFiNE comment. Its replies are the discussion's comments. | The AFFiNE comment ID |

A row added in the AFFiNE UI can have no linked doc. `affine_query_data_source` returns it with ID `<docId>:<rowBlockId>` and its native properties. `affine_fetch` accepts that ID. `affine_update_page` accepts it for `update_properties`; its content remains in the database row. Contract-created rows use linked docs.

A row is a doc so that it has a global ID, a URL, a Markdown body, native trash and restore, title search and page mentions, as in Notion. The AFFiNE UI opens the row's doc from its title cell.

Every input ID may also be a full AFFiNE URL, `https://<host>/workspace/<workspaceId>/<docId>`, with `?blockIds=<blockId>` for a database or block. A 32-character hex ID without dashes is read as the dashed UUID. A URL for another workspace is rejected with `validation_error`.

## Property types

| Contract type | AFFiNE column type | Notes |
| --- | --- | --- |
| title | `title` | Exactly one per database. Its value is the row doc's title. |
| rich_text | `rich-text` | |
| number | `number` | |
| select | `select` | Option IDs are AFFiNE option IDs and never change on update. Option colors follow the table below. |
| multi_select | `multi-select` | Same option rules as select. |
| status | `select` with `data.contractType: "status"` | AFFiNE has no status column. |
| date | `date` | AFFiNE stores one timestamp per cell. The end date is kept in an extra cell key that the AFFiNE UI does not show. |
| checkbox | `checkbox` | |
| url | `link` | |
| email, phone | `rich-text` with `data.contractType` | Validated on write. |
| people | `multi-select` with `data.contractType: "people"`, one option per workspace member ID | |
| relation | `rich-text` with `data.contractType: "relation"` and `data.relationTarget`, holding linked-doc references | Renders as page links in AFFiNE. |
| files | `rich-text` with `data.contractType: "files"`, holding `file://` references | |
| created_time, last_edited_time | Read from the row doc's metadata | Read-only. |
| unique_id | `number` with `data.contractType: "unique_id"`, assigned on row creation | Read-only. |
| formula, rollup | Not supported | AFFiNE has no formula engine. Creating one returns `validation_error`. A column of an unknown type is returned read-only with its raw value. Native cells take precedence over contract copies after a UI edit. Values that cannot be decoded return read-only with `raw_text`; queries also include a warning. |

## Option colors

An option `color` takes a Notion color name or an AFFiNE tag variable such as `var(--affine-tag-teal)`, which is stored as given. `src/contract/colors.ts` holds the one table that writes and reads use. The AFFiNE 0.27.4 palette is red, pink, orange, yellow, green, teal, blue, purple, gray and white.

| Notion color | Stored AFFiNE color | Reads back as |
| --- | --- | --- |
| default | `var(--affine-tag-white)` | default |
| gray, orange, yellow, green, blue, purple, pink, red | `var(--affine-tag-<same name>)` | the same name |
| brown | `var(--affine-tag-gray)`, with one `color_fallback` warning naming the property, the option and both colors | gray |

AFFiNE has no brown, so brown falls back to the closest neutral. An unknown color name returns `validation_error`. A new option without a color is stored white. An updated option without a color keeps its stored color. A stored color with no Notion name, such as teal from the old tools, reads back as its variable.

## Views

AFFiNE database views have two modes, `table` and `kanban`. The contract's `board` maps to `kanban`. Creating a `list`, `calendar`, `gallery` or `timeline` view returns `validation_error`, because AFFiNE cannot render them. Filters and sorts are stored in AFFiNE's own view filter and sort format so the AFFiNE UI shows them. `group_by` is a property name or ID, or `{property, hide_empty?, sort?}` with `sort` `ascending` or `descending`. It becomes AFFiNE's `groupBy` with an explicit `hideEmpty` (default true, as AFFiNE treats an absent flag) and `sort.desc`. Every view gets `groupProperties: []`, because AFFiNE 0.27.4 cannot render a board without it. `update_view` adds the list to a board an older version wrote without it. A `group_by` update that names the same property keeps the list, so hidden groups and manual card order stay. One that moves the grouping to another property resets it, because its entries are keyed by the old property's options. Versions before AEK-415 also stored `group_by` in a `contractGroupBy` view prop; `update_view` deletes that prop, and `groupBy` is the only source. `fetch_view` reads `group_by` back from the native `groupBy`.

The `properties` key order in `affine_create_database` is the column order and the first view's column order. The first view is named `initial_view.name`, or "Default view". In `initial_view`, `affine_create_view` and `affine_update_view`, a `properties` list sets the order of the view's `columns`: listed properties first in list order, then the rest in schema order. `visible: false` sets the column's `hide`. An unlisted column keeps its visibility. Hiding the title column, an unknown property or a property listed twice returns `validation_error` and leaves the view unchanged. Every view's `header.titleColumn` is the title column ID.

## Repairing databases built by the old tools

The old tools left a database with no title column: its Name column is `rich-text`, every view's `header.titleColumn` is null, and its rows link to docs through a LinkedPage reference in the row text, sometimes to a doc with a zero-width title. `affine_update_data_source` repairs it in place with `update_properties: { Name: { type: "title" } }`:

- The column becomes the `title` column with the same ID. Only a `rich_text` column can be promoted, and only while the database has no title. Any other type change is still `validation_error`.
- Every view's `header.titleColumn` becomes that column ID. While no column is the title, the AFFiNE UI keeps an `{id: "title"}` stand-in entry in each view's columns. Promotion removes it. Any other update, such as adding a property or changing a view's properties with `affine_update_view`, keeps it in place with its width and visibility.
- Each row becomes a contract row. Its text becomes the LinkedPage reference to its doc. Formatting and comments that cover the whole row text move onto that reference. Mixed ones cannot, and a `native_state_dropped` warning names the row and each attribute. A linked doc whose title is empty or zero-width takes the old cell text as its title. A linked doc with another title keeps it, and a `row_title_kept` warning names the row. A row with no doc gets a new page with that title. An empty cell gives "Untitled" and a `row_title_defaulted` warning. Row, option and linked doc IDs and every cell stay the same.
- Running the same call again changes nothing and returns no warnings.

Option colors are repaired with `update_properties` options by ID or name plus a color, and they keep their IDs. This works before the promotion too, because an update to a database that never had a title does not require one. The view is renamed with `affine_update_view`.

The legacy `update_database_row` keeps a linked row's LinkedPage reference when `cells.title` is written and sets the linked doc's title instead. An empty `cells.title` on a linked row is refused before any write, because the row shows its doc's title and the call would otherwise report a rename that did not happen.

## Deletes

`affine_delete_pages` moves docs to AFFiNE's native trash. `affine_restore_pages` brings them back. A trashed row doc keeps its row block, and `affine_query_data_source` skips rows whose doc is in the trash, so restoring the doc restores the row.

`affine_delete_databases` moves the database block into a trashed holding doc and records where it came from. `affine_restore_pages` accepts a database ID and moves the block back to the same place, with the same ID.

## Files

`affine_create_file_upload` returns an `upload_url` served by this MCP server. In HTTP mode the URL requires `AFFINE_MCP_PUBLIC_BASE_URL`; a missing setting returns `validation_error`. The upload route is unauthenticated. A random single-use upload ID and a one-hour expiry protect each upload. Treat the URL as a temporary credential. In stdio mode the server opens a loopback listener on first use. Uploads are stored as workspace blobs, limited to 20 MiB, and expire after one hour if never completed. The blob key is the SHA-256 digest of the bytes in base64url form. The supplied filename is only a display label, so same-name uploads cannot replace each other.

## Async tasks

`affine_duplicate_page` always runs as an async task. `affine_update_page` and `affine_create_pages` run large writes as tasks. Tasks live in server memory and are lost when the server restarts.

## Markdown columns and canonical formatting

The AFFiNE 0.27.4 frontend has no native columns block. Contract columns are adjacent native note blocks with separate horizontal bounds. Their contents remain visible in AFFiNE. Column group metadata keeps their structure for Markdown export. An empty native paragraph anchors each group in the main note's reading order. Column notes are parents in the edit tree, so edits inside a column preserve the other blocks and notes. A column note the Markdown just created carries the bookkeeping prop `contractLayoutPending` until the layout pass places it, so the layout warns once per new group and never mistakes a column moved to y = 0 for a new one. Column keys live in `src/contract/keys.ts`, and `contractSession.ts` owns the one text-note test: a page-visible note that is not a column note. Appends go to the last text note in page order, in the contract tools and in the legacy `append_block` and `append_markdown`. The legacy tools run the same layout pass, so text appended to a page that ends in a column group lands in a continuation note after the group. When a group is removed, its continuation note merges into the text note before it. A continuation note with its own native state, such as comments, or a background other than the note before it, default included, stays a separate text note instead, and a `native_state_preserved` warning names it. Text that moves after a group keeps the background it showed: when the group's continuation note has another background, the text gets a new continuation note with its own, and the old one stays a separate text note with a `native_state_preserved` warning. Edgeless-only notes keep their own index through the layout pass.

AFFiNE has no HTML block. An HTML block in written Markdown, a line that opens with a CommonMark block-level tag such as `<div>` up to the next blank line, is stored as a code block with language `html`. The write returns one `unsupported_markdown` warning per block, naming "HTML block" and its first line. Contract tags and comments are not HTML blocks. Inline HTML stays escaped paragraph text. Nested lists keep their native nesting at every level.

Native blocks are the only content source. One renderer produces the fetched Markdown and each block's span in that string. Writes normalize accepted alternatives, including Notion tab-indented columns and database references using bare IDs. Fetch returns canonical Markdown. Rendering, parsing, writing and rendering again preserves that canonical string. Code uses backtick fences longer than any backtick run in its text and preserves an absent language.

Page mention labels live on their inline references. A current UI title alias takes precedence over the last contract label. The renderer builds mention tags from native deltas, including table cells and toggle summaries, so brackets in titles remain labels. Each numbered run renders from its first item's native prop:order, or 1 when null. Parsing preserves the Markdown start ordinal. After reconciliation, the first item of every numbered run in an edited sibling list receives that ordinal, stored as null when it is 1, and the run's other items get a null order, which the AFFiNE 0.27.4 UI numbers from the previous item. Fetch and the UI therefore agree after an edit, and a user-set start survives edits elsewhere. Markdown cannot restart numbering inside a run, so a restart set in the UI is cleared when its sibling list is edited. Media keeps its original upload reference only while its resolved native source ID is unchanged. Recreated image and attachment blocks with the same native source ID inherit the removed block's system metadata, including size, style and dimensions, unless the removed block's place is ambiguous; that block hands its metadata to no copy and its loss is reported. They also keep captions when the new Markdown does not specify one. Preserved properties do not count as lost user state. A file is `<file src="file://key" caption="...">name</file>`; the caption attribute is the block's own `caption` prop, with `&`, `"`, `<` and `>` written as entities. When a page save writes a new attachment, it reads the blob's type and byte size from AFFiNE, and a `video/*` file up to 2 GiB gets `embed: true`, which AFFiNE 0.27.4 needs to play it inline. When the blob cannot be read, the file keeps type `application/octet-stream` and size 0, and the write returns a `file_not_found` warning naming the block, because AFFiNE then shows a file card and a video does not play inline. `affine_update_page` with `command: "repair_media"` repairs existing video attachments in place: type and size from the blob, `embed: true`, and with `move_captions: true` the plain paragraph right after the video becomes its caption. A caption is a plain string, so a paragraph with native block state, such as comments or alignment, stays a paragraph, and a `native_state_preserved` warning names it and that state. `block_ids` limits it to named blocks. Block IDs and source IDs stay the same. `affine_fetch` returns warning `ui_export_drops_attachments` for a page with attachments, because AFFiNE's own Export to Markdown drops attachments and their captions. A linked-doc or synced-doc card has no Markdown form, so it stays a protected token in place that names its target: `<!-- unsupported: flavour=affine:embed-linked-doc blockId=... page="<page url>" title="<target title>" -->`. Edits keep the token as written, which keeps the card once, as before; the token cannot create a card. Toggles use native bulleted lists with `collapsed: true`, as the 0.27.4 import adapter does. A toggle, callout, inline database, file or image inside a list item renders indented under the item, by two spaces under a bullet or the marker width under a numbered item, and the reader keeps an indented construct in the list item that holds its indentation, so its ID and parent survive a round trip. A column group has no form inside a list item, so Markdown that indents one there is refused. An image that shares its line with top-level text becomes a block of its own after that text. Inside a list item, an indented paragraph or a table cell it has no native form, so the reader never lifts it out of that block: a web image is refused as lossy, and a `file://` one, which Markdown does not read as a link, stays text. A bare tag that nothing closes, such as `<file> is the placeholder`, is prose. The legacy `replace_doc_with_markdown`, `append_markdown` and `create_doc_from_markdown` hand Markdown with contract syntax to these contract writers, and keep their own importer for other Markdown. Callouts use native `icon` and `backgroundColorName` props. Non-emoji icons round-trip as a URL-encoded JSON object in the `icon-json` attribute. Notes whose display mode is `edgeless` do not appear in the page Markdown.

`update_content` matches the exact fetched Markdown. The edit engine aligns children per parent with common-edge trimming and linear-space Myers diff of flavour and normalized Markdown. Exact matching uses the same 10,000-edit-distance bound as text. An over-bound middle has no exact anchors and falls back to gap pairing. Keys ignore numbered-list ordinals; opaque keys include native block IDs. One-old/one-new gaps of the same flavour always pair. Other gaps use ordered similarity alignment, with a 64-position band above 16,384 candidate pairs. A coarse alignment uses the first two content words after removing list markers, checkboxes, heading markers and numbered ordinals. Its scores carry across skipped insertions when the band moves. Prefix extensions score at least 0.5. Block IDs follow content on a best-effort basis for large rewrites.

Unchanged blocks stay untouched. Paired blocks retain their IDs, reconcile their children and update only Markdown-expressible properties and text. Table rows and columns use that same ordered content alignment, keyed by their cell text. Retained axis IDs keep their styling, widths and cell annotations; removing an axis warns for its lost native state. Plain text replaces the changed middle with one bulk insertion and deletion on the existing Y.Text. Text with native attributes uses linear-space Myers diff on Unicode code points and one public Y.Text.applyDelta call. Unchanged characters retain their native attributes. Common edge whitespace survives. Concurrent UI typing merges through Yjs. Text middles over the distance bound use whole-range replacement.

One native-state model in `src/contract/nativeState.ts` classifies properties and inline attributes for the edit plan and parent-link detachment.

| State | Classification |
| --- | --- |
| Inline `comment-*` attributes, including resolved comments; block-level comments | User-authored state |
| `prop:textAlign`, underline, color and background; embedded text objects | User-authored state |
| LinkedPage reference fields beyond `type`, `pageId` and `contractLabel`, including a title alias and block-link params | User-authored state |
| Table cell styling and other non-default UI properties | User-authored state |
| `meta:*`, `sys:*`, Markdown-expressible properties and `markdownBookkeepingProps` | Bookkeeping or represented in Markdown |
| Attachment `embed` other than the contract's choice (inline for a playable video, a card otherwise) | User-authored state |
| Blob size/type written by AFFiNE or the contract, and constructor note xywh/index/background/displayMode | Media metadata or contract-created state |
| Values equal to the flavour's AFFiNE 0.27.4 schema defaults, including `collapsed:false`, `order:null`, code `wrap:false`, image zero dimensions, attachment `style:horizontalThin` and an empty caption | Schema defaults |
| Empty block `comments:{}` | No user-authored state |

After matching, the plan compares removed blocks only with blocks it newly creates. Recreation means an old text-bearing block is not kept in place and its decoded plain text exactly equals a newly created text-bearing block's decoded plain text, including across flavours such as paragraph to code. Non-text blocks match only by a non-empty sourceId, pageId or url identity. Empty text never creates a match. Matching is one-to-one as a multiset, with normalized whitespace, decoded Markdown escapes and entities, and page mentions compared by page ID. Text in a kept block, including duplicates or substrings elsewhere on the page, does not count as recreation.

A block with user-authored state whose text and matching neighbour repeat elsewhere has no single right partner, because any finite context can repeat. It keeps a partner only where its place is certain: at the same offset after its nearest landmark (the nearest preceding block whose text is unique on both sides, or the list start) across an identical run, at the one place an insertion-only run leaves it when the run's old texts fit the new run in exactly one order-preserving way, or as the one copy of its text between that landmark and the next on both sides. It moves there when another copy took that place. Without a certain place it gets no partner, and its loss counts like a recreation: its `native_state_dropped` message says its place is ambiguous. Unannotated copies match freely. Copies whose annotations are identical are interchangeable only when nothing but their IDs tells them apart: every stored property, media metadata included, and the exact inline deltas, compared with sorted attribute keys, apart from `sys:*`, `meta:*` and recomputed layout positions. A block another page links to with a LinkedPage reference counts as annotated, like a block this page links to. A write reads the other pages' links only when its plan placed a block by guess, once per call; if a page cannot be read, or the workspace has more than 1000 other pages, every guessed block counts as linked and the message says those links could not be read. A block shows its note's background, so text that leaves a block in one page-visible note and lands in a new or rewritten block of a note with another background loses that note background, counted like a recreation too.

Anything else the plan removes is intended deletion, including annotated characters deleted inside a kept block, removed table rows or columns, and removed reference extras. Intended deletion always proceeds, never refuses, and returns one `native_state_dropped` warning per block for any lost user-authored state. Kept characters retain every non-Markdown attribute. Only exact recreation, an ambiguous place or a note background change can refuse user-state loss. Without permission it returns `validation_error` before mutation, naming the block and state. With `allow_deleting_content: true` and `user_confirmed: true`, `replace_content` applies the loss and warns per block. `update_content` has no destructive flag. Its error suggests editing around the annotated text or using `replace_content` with both flags. Classification can change refusal to a warning, but cannot silently lose user state. Known limit: deleting a block that only another page links to by block ID proceeds without a warning, and that page keeps a link to a block that no longer exists. Finding such links means reading every page in the workspace, about 7 s on 558 pages, so writes read them only when a plan placed a block by guess.

A separate child-content deletion guard enforces contract item 10 beside the native-state guard. Any page edit that would remove an inline database, a generated child-page link, a linked or synced card to a child page, or the last mention that would orphan a child page returns `validation_error` before mutation unless `allow_deleting_content` is set. `replace_content` also requires `user_confirmed:true`; removed databases go to a restorable trash holding doc. Only existing, untrashed pages whose current contract parent is this page count as children. The guard checks structured native references in page-visible blocks, including toggle summaries, and ignores edgeless-only notes. A plain ID, Markdown URL link or code span does not preserve a child mention. Duplicated pages drop generated child-link markers because they do not copy those children. Ordinary mentions and cards to other pages are content.

Unchanged blocks that cannot round-trip, including linked-doc cards, LaTeX, bookmarks and embeds, retain their rendered tokens and native data. An edit that copies a token verbatim keeps its native block even when the edited range encloses it. Partial edits of unsupported comment placeholders or database tags fail atomically with the block ID. Ordinary Markdown math remains editable. Unsupported placeholders never become visible paragraph text. Outside the child-content guard, their intended deletion proceeds and warns for lost user state. Exact recreation uses the native-state guard above. Replacing a range removes its intervening empty paragraphs.

`insert_content_after` inserts `new_str` immediately after the selected text, as Notion does. It adds no whitespace. Callers include any required newlines in `new_str`. All string edits and native operations validate before the local transaction runs.

Parent-page links record their block ID in page metadata and mark the generated paragraph. Reconciliation clears the marker when it changes that block. Moving a page removes only the generated link whose text is exactly the single LinkedPage reference to that page. It keeps a marked link carrying user-authored state, clears its generated marker and returns a `native_state_preserved` warning. Removing an inline row target returns `native_state_dropped` for any lost user-authored state. User-created linked-doc cards and user text survive the move.

On an edgeless-only page, a first contract write creates a note with displayMode `doc` and native bounds, index and background properties. Validation plans this note without attaching it; the note and content are attached in one transaction. Two disconnected replicas making their first page-content writes concurrently can still create two visible notes. Their contents merge into the page; the implementation does not assign deterministic Yjs client IDs or rewrite notes after the merge.
