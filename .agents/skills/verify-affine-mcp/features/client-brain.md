# Client Brain build and lookup

An agent builds a full Client Brain from the template with no UI. It then finds the brain by its title and walks block children from the root page down to the Research Evidence & Signals database, and gets both of its IDs.

## Sub-features

- `step-1` builds the root page with a callout and Client Info, 6 hub pages, 8 inline databases, the Creative Briefs views and the Verified Learnings sort.
- `step-2` finds `<Client> Client Brain` with `affine_search` and walks `affine_get_block_children` to Research Evidence & Signals.
- `C04-search` lists everything for an empty query and matches titles.
- `C07-get_block_children` returns an inline database as `child_database_id`.

## How to get to it (user POV)

- Call `affine_create_pages`, `affine_create_database` and `affine_create_view` to build the brain.
- Call `affine_search` with the title, then `affine_get_block_children` on each block that has children.

## Driving it with verify.sh

Preconditions:

- Baseline preconditions from the README hold.

- **Build.** Run `verify.sh acceptance`. `acceptance-step-1.json` passes. Its outputs list the root, hub, database, view and row IDs.
- **Views prove themselves.** In the same receipt, querying the In Progress and Completed views returns one row each with that status. The By Rank view returns ranks `[1,2,3]` from rows inserted as 2, 3, 1.
- **Lookup.** `acceptance-step-2.json` passes. `outputs.walk` lists every block visited, and `outputs.database_id` and `outputs.data_source_id` match the IDs from step 1.

## Gotchas

- Hubs 5 and 6 are placeholders until St. Paul confirms their names. They are named `Placeholder Hub 5 (name pending St. Paul)` and `Placeholder Hub 6 (name pending St. Paul)`.
- The walk descends only through blocks with `has_children: true`. If child pages do not report children, step 2 fails even though search works.
- In AFFiNE, `database_id` and `data_source_id` may be the same value. `affine_fetch` on that value must then satisfy both the database shape and the data-source shape.
