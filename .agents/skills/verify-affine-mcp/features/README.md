# affine_* contract verification map

This directory is the maintained source for verifying the affine_* tools the way the Client Brain workflow uses them. Read this index, then use the matching feature file as the recipe.

## Baseline preconditions

- A disposable AFFiNE 0.27.5 stack runs on a loopback port (with `tests/configure-test-instance.mjs` applied), and its private env file is in `AFFINE_ENV_FILE`.
- `verify.sh doctor` prints only `OK` lines for that stack and the build under test.
- HEAD is the candidate SHA, with no tracked changes.
- Never drive a stack this run did not start or was not told to reuse.

## Driving conventions

- Drive through `.agents/skills/verify-affine-mcp/verify.sh`, which runs `tests/contract/*.mjs` over MCP stdio.
- Each suite works in its own fresh workspace, so runs do not share state.
- Treat step and check IDs as literal. A receipt file is named after its ID.
- Do not edit a check to make an implementation pass. Report the failing check and its receipt.

## Proof and skip reporting

- Every mutation is proved by a second read, such as a fetch, query, list or block-children walk.
- Each receipt holds the tool calls, inputs, key outputs and pass, fail or not_testable.
- A `not_testable` receipt states its reason. Do not count it as verified.
- `<suite>-summary.json` must show `secret_leaks: []`.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the behavior an MCP client sees. It then uses four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify.sh`, `Gotchas`.

## Features

- [Client Brain build and lookup](./client-brain.md) covers the template build, title search and the block-children walk to an inline database.
- [Rows, schema and views](./rows-and-schema.md) covers typed rows, additive schema updates, option IDs, filters, sorts, views and pagination.
- [Page editing](./page-editing.md) covers search-and-replace, anchored inserts, page mentions, appended blocks and the Markdown round trip.
- [Files](./files.md) covers upload URLs, multipart upload, attachments, file content and download URLs.
- [Move, trash and restore](./trash-and-move.md) covers moving rows and pages, soft deletes with confirmation, and restoring pages and databases.
- [Identity, comments and errors](./identity-and-errors.md) covers self, users, teams, backlinks, comments, async tasks, ID forms and the four error codes.
- [Notion database migration](./notion-migration.md) covers native titles, option colors, view order and visibility, in-place repair of old-tools databases, nested lists and HTML blocks, checked through the tools and in the AFFiNE web app.
- [Linked Notion databases](./linked-databases.md) covers AEK-416 relations, Notion-to-AFFiNE ID map, missing-target repair, native Attachment column files on AFFiNE 0.27.5, real 18/21/19-column Client Brain databases with three unsorted Creative Briefs views (nested filters, `hide_empty: true`, and manual group order), and in-place conversion of mirrored live hub skeletons, checked through the tools and in the AFFiNE web app.
