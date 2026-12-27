# Identity, comments and errors

An agent learns who it is and which workspace it is in, reads users, teams, backlinks and comments, passes IDs in any accepted form, and gets `{code, message}` errors it can act on.

## Sub-features

- `C01-get_self`, `C02-get_users` (including `user_id: "self"`), `C03-get_teams`, `C05-list_page_backlinks`.
- `C29-create_comment` covers a page comment and a reply by `discussion_id`. `C30-get_comments` reads both back.
- `C13-duplicate_page` and `C16-get_async_task` cover the async task lifecycle and an unknown task ID.
- `E01-object_not_found`, `E02-validation_error-bad-id`, `E03-validation_error-bad-type`, `E07-unauthorized`.
- `E08-rate_limited` is not testable black-box. The receipt states why.
- `I01-id-forms` covers a page and database by full URL, a dashless UUID, and a foreign-workspace URL rejected with `validation_error`.

## How to get to it (user POV)

- Call `affine_get_self`, `affine_get_users`, `affine_get_teams`, `affine_list_page_backlinks`, `affine_create_comment`, `affine_get_comments`, `affine_duplicate_page` and `affine_get_async_task`.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.

- **Run.** Run `verify.sh conformance`. These receipts pass, and `E08` reports `not_testable` with its reason.
- **Unauthorized.** `conformance-E07-unauthorized.json` shows two calls on the `bad-credentials` server, each returning `code: "unauthorized"`.

## Gotchas

- AFFiNE doc IDs may not be UUIDs. When the page ID is not a UUID, `I01` tests the dashless form on `workspace_id` and notes that.
- `E03` sends a string `page_size`. If MCP SDK schema validation answers before the tool does, the error lacks `{code}` and the check fails. That is a real contract gap.
