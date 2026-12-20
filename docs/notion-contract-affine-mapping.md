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
| select | `select` | Option IDs are AFFiNE option IDs and never change on update. |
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

## Views

AFFiNE database views have two modes, `table` and `kanban`. The contract's `board` maps to `kanban`. Creating a `list`, `calendar`, `gallery` or `timeline` view returns `validation_error`, because AFFiNE cannot render them. Filters and sorts are stored in AFFiNE's own view filter and sort format so the AFFiNE UI shows them.

## Deletes

`affine_delete_pages` moves docs to AFFiNE's native trash. `affine_restore_pages` brings them back. A trashed row doc keeps its row block, and `affine_query_data_source` skips rows whose doc is in the trash, so restoring the doc restores the row.

`affine_delete_databases` moves the database block into a trashed holding doc and records where it came from. `affine_restore_pages` accepts a database ID and moves the block back to the same place, with the same ID.

## Files

`affine_create_file_upload` returns an `upload_url` served by this MCP server. In HTTP mode the URL requires `AFFINE_MCP_PUBLIC_BASE_URL`; a missing setting returns `validation_error`. The upload route is unauthenticated. A random single-use upload ID and a one-hour expiry protect each upload. Treat the URL as a temporary credential. In stdio mode the server opens a loopback listener on first use. Uploads are stored as workspace blobs, limited to 20 MiB, and expire after one hour if never completed. The blob key is the SHA-256 digest of the bytes in base64url form. The supplied filename is only a display label, so same-name uploads cannot replace each other.

## Async tasks

`affine_duplicate_page` always runs as an async task. `affine_update_page` and `affine_create_pages` run large writes as tasks. Tasks live in server memory and are lost when the server restarts.

## Markdown columns and canonical formatting

The AFFiNE 0.27.4 frontend has no native columns block. Contract columns are adjacent native note blocks with separate horizontal bounds. Their contents remain visible in AFFiNE. Column group metadata keeps their structure for Markdown export. An empty native paragraph anchors each group in the main note's reading order. Column notes are parents in the edit tree, so edits inside a column preserve the other blocks and notes.

Native blocks are the only content source. One renderer produces the fetched Markdown and each block's span in that string. Writes normalize accepted alternatives, including Notion tab-indented columns and database references using bare IDs. Fetch returns canonical Markdown. Rendering, parsing, writing and rendering again preserves that canonical string. Code uses backtick fences longer than any backtick run in its text and preserves an absent language.

Page mention labels live on their inline references. A current UI title alias takes precedence over the last contract label. The renderer builds mention tags from native deltas, including table cells and toggle summaries, so brackets in titles remain labels. Each numbered run renders from its first item's native prop:order, or 1 when null. Parsing preserves the Markdown start ordinal. After reconciliation, the first item of every numbered run in an edited sibling list receives that ordinal, stored as null when it is 1, and the run's other items get a null order, which the AFFiNE 0.27.4 UI numbers from the previous item. Fetch and the UI therefore agree after an edit, and a user-set start survives edits elsewhere. Markdown cannot restart numbering inside a run, so a restart set in the UI is cleared when its sibling list is edited. Media keeps its original upload reference only while its resolved native source ID is unchanged. Recreated image and attachment blocks with the same native source ID inherit the removed block's system metadata, including size, style and dimensions. They also keep captions when the new Markdown does not specify one. Preserved properties do not count as lost user state. Toggles use native bulleted lists with `collapsed: true`, as the 0.27.4 import adapter does. Callouts use native `icon` and `backgroundColorName` props. Non-emoji icons round-trip as a URL-encoded JSON object in the `icon-json` attribute. Notes whose display mode is `edgeless` do not appear in the page Markdown.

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
| Blob size/type written by AFFiNE or the contract, and constructor note xywh/index/background/displayMode | Media metadata or contract-created state |
| Values equal to the flavour's AFFiNE 0.27.4 schema defaults, including `collapsed:false`, `order:null`, code `wrap:false`, image zero dimensions, attachment `style:horizontalThin` and an empty caption | Schema defaults |
| Empty block `comments:{}` | No user-authored state |

After matching, the plan compares removed blocks only with blocks it newly creates. Recreation means an old text-bearing block is not kept in place and its decoded plain text exactly equals a newly created text-bearing block's decoded plain text, including across flavours such as paragraph to code. Non-text blocks match only by a non-empty sourceId, pageId or url identity. Empty text never creates a match. Matching is one-to-one as a multiset, with normalized whitespace, decoded Markdown escapes and entities, and page mentions compared by page ID. Text in a kept block, including duplicates or substrings elsewhere on the page, does not count as recreation.

Anything else the plan removes is intended deletion, including annotated characters deleted inside a kept block, removed table rows or columns, and removed reference extras. Intended deletion always proceeds, never refuses, and returns one `native_state_dropped` warning per block for any lost user-authored state. Kept characters retain every non-Markdown attribute. Only exact recreation can refuse user-state loss. Without permission it returns `validation_error` before mutation, naming the block and state. With `allow_deleting_content: true` and `user_confirmed: true`, `replace_content` applies the loss and warns per block. `update_content` has no destructive flag. Its error suggests editing around the annotated text or using `replace_content` with both flags. Classification can change refusal to a warning, but cannot silently lose user state.

A separate child-content deletion guard enforces contract item 10 beside the native-state guard. Any page edit that would remove an inline database, a generated child-page link, a linked or synced card to a child page, or the last mention that would orphan a child page returns `validation_error` before mutation unless `allow_deleting_content` is set. `replace_content` also requires `user_confirmed:true`; removed databases go to a restorable trash holding doc. Only existing, untrashed pages whose current contract parent is this page count as children. The guard checks structured native references in page-visible blocks, including toggle summaries, and ignores edgeless-only notes. A plain ID, Markdown URL link or code span does not preserve a child mention. Duplicated pages drop generated child-link markers because they do not copy those children. Ordinary mentions and cards to other pages are content.

Unchanged blocks that cannot round-trip, including linked-doc cards, LaTeX, bookmarks and embeds, retain their rendered tokens and native data. An edit that copies a token verbatim keeps its native block even when the edited range encloses it. Partial edits of unsupported comment placeholders or database tags fail atomically with the block ID. Ordinary Markdown math remains editable. Unsupported placeholders never become visible paragraph text. Outside the child-content guard, their intended deletion proceeds and warns for lost user state. Exact recreation uses the native-state guard above. Replacing a range removes its intervening empty paragraphs.

`insert_content_after` inserts `new_str` immediately after the selected text, as Notion does. It adds no whitespace. Callers include any required newlines in `new_str`. All string edits and native operations validate before the local transaction runs.

Parent-page links record their block ID in page metadata and mark the generated paragraph. Reconciliation clears the marker when it changes that block. Moving a page removes only the generated link whose text is exactly the single LinkedPage reference to that page. It keeps a marked link carrying user-authored state, clears its generated marker and returns a `native_state_preserved` warning. Removing an inline row target returns `native_state_dropped` for any lost user-authored state. User-created linked-doc cards and user text survive the move.

On an edgeless-only page, a first contract write creates a note with displayMode `doc` and native bounds, index and background properties. Validation plans this note without attaching it; the note and content are attached in one transaction. Two disconnected replicas making their first page-content writes concurrently can still create two visible notes. Their contents merge into the page; the implementation does not assign deterministic Yjs client IDs or rewrite notes after the merge.
