# Notion Client Brain contract

This is the tool contract that the `affine_*` tools implement. The Client Brain workflow used Notion's MCP and REST tools. Each `affine_*` tool takes the same arguments and returns the same result shape, so the workflow runs on AFFiNE unchanged. The text below is the source spec, kept verbatim. AFFiNE-specific mappings and limits are in [notion-contract-affine-mapping.md](notion-contract-affine-mapping.md).

## Conventions every tool must follow

- IDs: accept UUID with or without dashes, or the full doc URL. Return `id` and `url` on every object.
- Pages: page content is read and written as Markdown, and the format has to round-trip without changes. Required blocks: H1-H3, lists, to-do, toggle (`<details>`), callout (`<callout icon color>`), divider, columns, table, code, quote, images/files, page mentions (`<mention-page url>`), and inline links to databases.
- Databases: two IDs, matching Notion. `database_id` is the container (used as a page parent). `data_source_id` is the schema plus rows (used for query and schema). If Affine has one ID per table, return the same value in both fields.
- Property types: title (exactly one per database), rich_text, number, select, multi_select, status, date (start/end), checkbox, url, email, phone, people, relation, files, created_time, last_edited_time, formula (read-only), rollup (read-only), unique_id (read-only).
- Pagination: each list call takes `page_size` (max 100) and `start_cursor`, and returns `results`, `has_more` and `next_cursor`.
- Errors: return `{code, message}` with codes `object_not_found`, `validation_error`, `unauthorized` and `rate_limited` (with `retry_after_seconds`). If a write only partly applies, return a `warnings` array of `{code, message}`; never fail silently.
- Deletes are soft only: send items to trash, keep them restorable, and require `user_confirmed: true`.

## A. Identity and discovery

1. `get_self` (Notion: notion-get-self / WHO_AM_I). In: `{}`. Out: `{workspace:{id,name}, user:{id,name,email,type}}`.
2. `get_users` (notion-get-users). In: `{query?, user_id?|"self", page_size?, start_cursor?}`. Out: `{results:[{id,name,email,type:person|bot}], next_cursor}`.
3. `get_teams` (notion-get-teams). In: `{}`. Out: `{results:[{id,name}]}`. This maps to Affine workspaces and collections.
4. `search` (notion-search / SEARCH_NOTION_PAGE / FETCH_DATA). In: `{query, filter_type?: page|database|all, ancestor_id?, created_by?, edited_by?, sort?: relevance|last_edited, page_size?<=50, start_cursor?}`. Out: `{results:[{id,url,type,title,path,parent_id,last_edited_time}], next_cursor}`. An empty query lists everything the caller can access. Search must also match titles; the Client Brain lookup depends on it (`"{Client} Client Brain"`).
5. `list_page_backlinks` (notion-list-page-backlinks). In: `{page_id}`. Out: `{backlinks:[{type, source:{id,url,title,last_edited_time}, block_id?}]}`.

## B. Read

6. `fetch` (notion-fetch / GET_PAGE_MARKDOWN). In: `{id}`, which can be a page, database, data source or view. Page out: `{id,url,title,icon,cover,parent,path,properties,markdown,last_edited_time,truncated,unknown_block_ids}`. Database out: `{id,url,title,data_sources:[{data_source_id,name}], views:[{view_id,name,type}], schema}`. Data-source out: `{data_source_id, database_id, title, properties:{name:{id,type,options?,relation_target?,formula?}}}`. Files come back as stable `file://` references.
7. `get_block_children` (FETCH_BLOCK_CONTENTS / FETCH_ALL_BLOCK_CONTENTS). In: `{block_id, recursive?, max_depth?, page_size?, start_cursor?}`. Out: `{results:[{id,type,has_children,content,child_database_id?}], next_cursor}`. This is how we find inline databases embedded in a hub page.
8. `get_page_property` (GET_PAGE_PROPERTY_ACTION). In: `{page_id, property_id|name, start_cursor?}`. Out: `{type, value, next_cursor}`. It has to page through long relation and rich_text values.

## C. Pages (create and update)

9. `create_pages` (notion-create-pages / CREATE_NOTION_PAGE / INSERT_ROW_DATABASE). In: `{parent:{page_id}|{database_id}|{data_source_id}|{workspace_id}, pages:[{properties:{title, ...typed}, content_markdown?, icon?, cover?, template_id?}], allow_async?}`. Out: `{pages:[{id,url,properties}], warnings}`. Rows are created with typed property values. Never auto-create a new select option: return `validation_error` instead.
10. `update_page` (notion-update-page / UPDATE_PAGE_MARKDOWN). In: `{page_id, command, ...}`. It has four commands:
    - `update_properties` `{properties, icon?, cover?}`
    - `update_content` `{content_updates:[{old_str,new_str,replace_all_matches?}]}`, an exact search-and-replace. It returns `no_match` warnings and leaves the page unchanged when nothing matches.
    - `replace_content` `{new_str, allow_deleting_content?}`. Without the flag it refuses to delete child pages or databases.
    - `insert_content_after` `{selection, new_str}`, an append after an anchor.
    Out: `{page_id, warnings}`. A large write may return `{async_task}` instead.
11. `append_blocks` (APPEND_MEDIA_BLOCKS and the text-block appends). In: `{block_id, children:[blocks], after?}`, max 100. Out: `{results:[{id,type}]}`. Media is passed as an external URL or an upload ref.
12. `move_pages` (notion-move-pages / MOVE_PAGE). In: `{page_ids:[], new_parent:{page_id}|{data_source_id}}`. Out: `{moved:[{id,url,parent}]}`.
13. `duplicate_page` (notion-duplicate-page). In: `{page_id}`. Out: `{async_task}` and then `{id,url}`.
14. `delete_pages` / `restore_pages` (notion-delete-pages / ARCHIVE_NOTION_PAGE / notion-restore-pages). In: `{page_ids:[]<=20, user_confirmed:true}`. Out: `{trashed:[ids]}` / `{restored:[ids]}`.
15. `get_async_task` (notion-get-async-task). In: `{task_id}`. Out: `{status: queued|running|retrying|succeeded|failed, result?|error?, poll_after_seconds}`.

## D. Databases, schema and views (the core of the Client Brain)

16. `create_database` (notion-create-database / POST data_sources). In: `{parent:{page_id}, title, is_inline:true, properties:{name:{type, options?, relation?}}, initial_view?}`. Out: `{database_id, data_source_id, url, properties}`. Inline embedding is required: the Client & Persona Brain hub shows its tables on the page itself.
17. `update_data_source` (notion-update-data-source / PATCH data_sources). In: `{data_source_id, title?, add_properties?, update_properties?, remove_properties?}`. Out: `{data_source_id, properties}`. Our rule is additive only, so these behaviours must hold:
    - Adding a property must not touch any existing property.
    - A select or status update lists every option to keep, and existing option IDs stay the same.
    - Removing a property is a separate operation.
18. `query_data_source` (notion-query-data-sources / QUERY_DATABASE). In: `{data_source_id, filter?, sorts?:[{property|timestamp, direction}], page_size?, start_cursor?}` with mode `rows`. Optional mode `view` is `{view_id}`. Out: `{results:[{id,url,properties:{name:typed_value}}], has_more, next_cursor}`. Filters must support `and`/`or` across two levels on select, status, date, checkbox, relation and text.
19. `list_views` / `fetch_view` (GET views). In: `{database_id}` / `{view_id}`. Out: `{results:[{view_id,name,type,filter,sorts,group_by,properties:[{property_id,visible}]}]}`.
20. `create_view` (notion-create-view / POST views). In: `{database_id, data_source_id, name, type: table|board|list|calendar|gallery|timeline, filter?, sorts?, group_by?, properties?:[{property_id,visible}]}`. Out: `{view_id, url}`. Creating a view must not require a browser login. The Creative Briefs database uses the Default, In Progress and Completed views.
21. `update_view` (notion-update-view / PATCH views). In: `{view_id, name?, filter?, sorts?, group_by?, properties?}`, applied as a partial update. Out: `{view_id}`.
22. `delete_databases` (notion-delete-databases). In: `{database_ids:[]<=20, user_confirmed:true}`. Out: `{trashed:[ids]}`, restorable.

## E. Files

23. `create_file_upload` (notion-create-file-upload / POST file_uploads). In: `{filename, content_type}`. Out: `{file_upload_id, upload_url, headers, form_field, suggested_markdown}`. The client then sends the file as a multipart POST, max 20 MiB.
24. `create_attachment` (notion-create-attachment). In: one of `{text_content, filename}`, `{url}` or `{file_upload_id}`. Out: `{file_upload_id, suggested_markdown}`.
25. `get_file_content` / `get_file_download_urls`. In: `{file_ref}` / `{references:[]}`. Out: the file content (text, or base64 for binaries) / `{files:[{reference,url}], unresolved}`.

## F. Comments

26. `create_comment` (notion-create-comment / CREATE_COMMENT). In: `{page_id | discussion_id, markdown}`. Out: `{comment_id, discussion_id}`.
27. `get_comments` (notion-get-comments). In: `{page_id}`. Out: `{discussions:[{id, resolved, comments:[{id, author, markdown, created_time}]}]}`.

## Client Brain acceptance test

AFFiNE MCP is done when an agent can do all of this with no UI.

1. Build a full Client Brain from the template. The root page has a callout and Client Info. It has 6 hub pages. The Client & Persona Brain hub holds these databases inline: Persona Library, Research Evidence & Signals, Creative Reference Library, Offer One-Sheets and Market Research Plans. Creative Briefs & Outputs holds Ad Concepts and Creative Briefs (with Default, In Progress and Completed views). Verified Learnings is sorted by Rank.
2. Find a client's Client Brain by title search. Walk its block children down to Research Evidence & Signals and get both IDs.
3. Read the schema, query recent rows, and create a Sales Call row with typed properties and a full Markdown body. Read it back; the property count must be unchanged.
4. Add one property to a database (additive PATCH). Then show that every other property, including its options, is identical.
5. Patch a page with search-and-replace. Insert a page mention on the Owner HQ page.
6. Upload a local PNG, embed it in a page, and fetch the page to confirm the image block is there.
7. Move a row between pages, trash it, and restore it.
