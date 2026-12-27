# Move, trash and restore

An agent moves a row out of its database onto a page, sends it to trash with explicit confirmation, and restores it with its content and parent intact. Databases trash and restore the same way.

## Sub-features

- `step-7` moves the Sales Call row to the Verified Learnings page, trashes it, restores it, and re-reads it.
- `C12-move_pages`, `C14-delete_pages`, `C15-restore_pages`.
- `C24-delete_databases` trashes a database, and `affine_restore_pages` puts it back on its host with the same ID.
- `E05-validation_error-user_confirmed` rejects deletes without `user_confirmed: true` and changes nothing.

## How to get to it (user POV)

- Call `affine_move_pages`, `affine_delete_pages`, `affine_restore_pages` and `affine_delete_databases`.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.

- **Row lifecycle.** Run `verify.sh acceptance`. `acceptance-step-7.json` passes. The row leaves the data source query after the move. A fetch returns `object_not_found` while it is in trash, and returns the content again after restore.
- **Rules.** Run `verify.sh conformance`. The `C12`, `C14`, `C15`, `C24` and `E05` receipts pass.

## Gotchas

- Deletes are trash only. Nothing in these suites hard-deletes data.
