---
name: verify-affine-mcp
description: Verify affine-mcp-server's affine_* Notion contract tools (the St. Paul Client Brain workflow) against a disposable AFFiNE 0.27.5 stack over MCP stdio, at an exact git SHA, with JSON receipts. Use before merging or shipping any change to the affine_* tools, docs/notion-contract.md, or docs/notion-contract-affine-mapping.md.
---

# Verify the affine_* contract tools

The user of this surface is an MCP client agent. It starts `dist/index.js` over stdio and calls `affine_*` tools. Five black-box suites drive it that way and nothing else. They never import `src/`.

- `tests/contract/client-brain-acceptance.mjs` runs the 7-step Client Brain acceptance test from `docs/notion-contract.md`, in one fresh workspace.
- `tests/contract/contract-conformance.mjs` checks every one of the 30 tools' result shapes, plus the error, warning, schema, pagination and ID rules.
- `tests/contract/contract-regressions.mjs` replays each data-loss and block-identity bug the branch audits found (W06 and up), each in its own page of a fresh workspace.
- `tests/contract/notion-migration.mjs` migrates the VibeGate feature database (AEK-415, `tests/contract/fixtures/notion-vibegate-features.json`): native title and linked rows, property order and values, Notion option colors with the brown fallback, view name, order and visibility, in-place repair of a database built with the old tools, the old `update_database_row` title write, nested lists, HTML blocks, and `S03` (`space:join-batch` protocol 1 write/readback plus protocol 2 write fail-closed on AFFiNE 0.27.5). `tests/contract/notion-migration-ui.mjs` then opens the same databases in the AFFiNE web app, starting signed out, and checks the title column, column order, hidden columns, view name and each option chip's rendered color after a reload. It reads the IDs the API suite wrote to `RECEIPTS_DIR` and saves screenshots and a video to `OUT`.
- `tests/contract/linked-databases.mjs` verifies linked Notion database migration (AEK-416) using the real Notion schemas and mirrored live AFFiNE skeletons (`Client & Persona Brain` and `Creative Briefs & Outputs` hubs with linked-doc cards plus three single-empty-paragraph database skeleton docs): in-place hub conversion with `position: { after_block_id }` and `position: { before_block_id }` plus one empty skeleton doc conversion keeping doc and sibling block IDs intact, exact 18-column Persona Library, 21-column VibeGate Creative Reference Library (with brown `Learning Captured` fallback and native `attachment` `Reference Image` column + AFFiNE 0.27.5 `/blobs/v1/` downloads and warnings), and 19-column Creative Briefs with its exact three unsorted views (`Default view`, `In Progress` with nested AND/OR + `group_by` `Brief Status` `hide_empty: true` + `sort: "manual"` + `order`, and `Completed` with 4-way OR), plus ordered relation row-page links, `relation_not_native`, persisted Notion-to-AFFiNE ID map, per-side migration and missing target repair (`repair_relations`), `dual_relation_not_synced` warnings on paired relation edits without mutating the reverse side, and relation view filter warnings (`view_filter_not_native`). `tests/contract/linked-databases-ui.mjs` then verifies hub placement order, exact column orders, Persona Two's repaired relation cell and click navigation, Attachment column thumbnails, and all three Creative Briefs views (visible columns, matching rows, `hide_empty: true`, and manual group order) before and after reload in Playwright Chrome, saving screenshots and video to `OUT`.
- `tests/contract/doctor.mjs` is the read-only health check. `tests/contract/harness.mjs` is shared by all of them.

The binding sources are `docs/notion-contract.md`, `docs/notion-contract-affine-mapping.md` and the AEK-412 and AEK-415 specs. Assert only what they promise. A failing check is a finding against the implementation. Never weaken a check to make it pass.

## Launch

Each suite needs a running AFFiNE 0.27.5 on a loopback port and that stack's private env file. The file holds `PORT`, `AFFINE_ADMIN_EMAIL` and `AFFINE_ADMIN_PASSWORD`. The harness refuses non-loopback targets.

To reuse a running stack, point `AFFINE_ENV_FILE` at its env file. For AEK-412 that is compose project `aek412_affine` on port 3412, with env file `~/.local/state/aek412/affine.env`. Never stop, restart or remove a stack you did not start.

To start a fresh stack from an empty data dir, run this from the repo root. Pick a free port and a project name of your own:

```bash
export PORT=3413 COMPOSE_PROJECT_NAME=verify_affine_mcp_3413
export AFFINE_TEST_ENV_FILE="$HOME/.local/state/verify-affine-mcp/affine-$PORT.env"
mkdir -p "$(dirname "$AFFINE_TEST_ENV_FILE")"
export AFFINE_REVISION=0.27.5
bash -c '. tests/generate-test-env.sh'          # random admin and DB passwords, file mode 600
docker compose --env-file "$AFFINE_TEST_ENV_FILE" -p "$COMPOSE_PROJECT_NAME" -f docker/docker-compose.yml up -d
(set -a; . "$AFFINE_TEST_ENV_FILE"; set +a; AFFINE_BASE_URL=http://localhost:$PORT node tests/acquire-credentials.mjs)
(set -a; . "$AFFINE_TEST_ENV_FILE"; set +a; AFFINE_BASE_URL=http://localhost:$PORT node tests/configure-test-instance.mjs)
```

`up -d` runs the migration job before the app starts. `acquire-credentials.mjs` waits for health and creates the admin user. `configure-test-instance.mjs` disables AFFiNE 0.27.5 throttling, clears `auth.newAccountActionDelay`, and raises `auth.signInRateLimit` (`ipLimit` and `emailLimit` to at least 1,000, preserving `ttl`) for multi-process test runs. The stack is ready when the doctor prints only `OK` lines. A healthy container alone does not mean ready. Postgres can be healthy while migrations still run.

The image tag defaults to `stable`. The doctor fails unless `/info` reports `0.27.5`. Set `AFFINE_REVISION` before `generate-test-env.sh` to pin another tag, and set `AFFINE_EXPECT_VERSION` only when the contract target itself changes.

## Doctor

```bash
AFFINE_ENV_FILE=~/.local/state/aek412/affine.env .agents/skills/verify-affine-mcp/verify.sh doctor
```

It checks four things. `/info` must report `0.27.5`. The admin sign-in must return 200. The server entry must exist, and it prints that entry's git SHA. All 30 `affine_*` tools must be registered. It changes nothing and writes no receipts. Run it first, and again whenever a run looks wrong.

## Drive

Check out the candidate commit, then run everything against it:

```bash
git checkout --detach <candidate-sha>
AFFINE_ENV_FILE=~/.local/state/aek412/affine.env EXPECT_SHA=<candidate-sha> \
  .agents/skills/verify-affine-mcp/verify.sh all
```

`verify.sh` refuses to run if HEAD is not `EXPECT_SHA` or tracked files differ from HEAD. It runs `npm run build`, then the doctor. It stops if the doctor fails, unless `FORCE=1` is set. Then it runs the suites. `acceptance`, `conformance`, `regressions`, `notion` or `linked` in place of `all` runs one suite; `notion` and `linked` run their API suite and then their browser half, with screenshots and a video in `$RECEIPTS_DIR/ui` and `$RECEIPTS_DIR/linked-ui`. The browser half needs Chrome for Playwright on the host. Run it under a memory cap, for example `systemd-run --user --scope -q -p MemoryMax=6G timeout 2400 verify.sh all`, one run at a time. Exit 0 means every step and check passed and no receipt leaked a secret.

To drive another build without rebuilding, such as a sibling worktree, set `AFFINE_MCP_ENTRY=/abs/path/dist/index.js`. The receipts record that entry's SHA, not HEAD's.

Each suite creates its own workspace with the existing `create_workspace` tool. It then restarts the server with `AFFINE_WORKSPACE_ID` set to that workspace, so every `affine_*` call carries only contract arguments. The unauthorized check starts a third server with an unknown `@example.com` login and `AFFINE_LOGIN_AT_START=async`.

Set `CONTRACT_VERBOSE=1` to stream server stderr. `MCP_TOOL_TIMEOUT_MS` defaults to 60000.

The feature map in [features/README.md](features/README.md) names every step and check by ID.

## Evidence

Receipts go to `RECEIPTS_DIR`, by default `${XDG_STATE_HOME:-~/.local/state}/verify-affine-mcp/<sha12>-<utc>`. That is outside the repo, and cleanup never touches it. Each step or check writes one file:

- `acceptance-step-<n>.json` and `conformance-<ID>.json` record status (`pass`, `fail`, `not_testable`), inputs, every tool call with arguments and result, key outputs, failures, the entry path and the entry SHA.
- `<suite>-summary.json` records counts, the per-check table, the workspace ID, and `secret_leaks`, which must be empty.

Receipts are redacted before they are written. Keys that look like cookies, passwords, tokens or sessions lose their values. Upload header values and secret-looking URL query values do too. The run then scans every receipt for the admin password and for `set-cookie`, and fails if either is present.

These are the proof standards. The suites call tools over real MCP stdio against the real AFFiNE server. The PNG goes up as a real multipart POST to the returned `upload_url`. Each mutation is proved by a second read, such as a fetch, query, list or block-children walk, never by the write's own result alone. Copy the receipts directory as the evidence for a PR or ticket.

## Cleanup

The suites leave their workspaces, named `notion-contract-<suite>-<run id>`, in the stack. Those are part of the evidence and go away with the stack. The harness removes its own temp config dirs on exit.

Tear down only a stack you started:

```bash
docker compose --env-file "$AFFINE_TEST_ENV_FILE" -p "$COMPOSE_PROJECT_NAME" -f docker/docker-compose.yml down -v
rm -f "$AFFINE_TEST_ENV_FILE"
```

Never kill processes by name. Each suite closes the MCP servers it started.

## Helpers

- `.agents/skills/verify-affine-mcp/verify.sh [doctor|acceptance|conformance|regressions|notion|linked|all]` builds, runs the doctor, runs the suites and pins the SHA. Its header lists the env vars.
- `node tests/contract/doctor.mjs` runs only the read-only doctor. It needs the stack env loaded with `set -a; . "$AFFINE_ENV_FILE"; set +a`.
- `node tests/contract/client-brain-acceptance.mjs` and `node tests/contract/contract-conformance.mjs` run one suite directly, with the same env plus `AFFINE_MCP_ENTRY` and `RECEIPTS_DIR`.
- `tests/contract/client-brain-template.mjs` holds the Client Brain template as data. Its names and sample rows are invented.

Property values go over the wire in Notion's typed form (`{select:{name}}`, `{date:{start,end}}`, contract type names such as `phone`). `writeValue` in `tests/contract/harness.mjs` is the only place that decides it. Outputs are asserted in the canonical `{id, type, [type]: value}` shape.
