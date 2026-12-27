#!/usr/bin/env bash
# Verify the affine_* Notion contract tools at the checked-out commit.
#
#   AFFINE_ENV_FILE=/path/to/affine.env EXPECT_SHA=<full sha> .agents/skills/verify-affine-mcp/verify.sh [doctor|acceptance|conformance|regressions|notion|linked|all]
#
# Env:
#   AFFINE_ENV_FILE   private env file of a running disposable stack (required)
#   EXPECT_SHA        refuse to run unless HEAD matches this SHA (prefix allowed)
#   AFFINE_MCP_ENTRY  server entry to drive; default <repo>/dist/index.js, rebuilt from HEAD
#   SKIP_BUILD=1      drive the existing build without rebuilding
#   RECEIPTS_DIR      receipt directory; default ${XDG_STATE_HOME:-~/.local/state}/verify-affine-mcp/<sha12>-<utc>
#   FORCE=1           run the suites even when the doctor fails
set -euo pipefail

mode="${1:-all}"
case "$mode" in doctor|acceptance|conformance|regressions|notion|linked|all) ;; *) echo "usage: $0 [doctor|acceptance|conformance|regressions|notion|linked|all]" >&2; exit 2 ;; esac

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
head="$(git -C "$repo" rev-parse HEAD)"

: "${AFFINE_ENV_FILE:?set AFFINE_ENV_FILE to the disposable stack env file}"
set -a
# shellcheck disable=SC1090
. "$AFFINE_ENV_FILE"
set +a
export AFFINE_BASE_URL="${AFFINE_BASE_URL:-http://localhost:${PORT:-3010}}"

if [[ -n "${EXPECT_SHA:-}" && "$head" != "$EXPECT_SHA"* ]]; then
  echo "HEAD is $head, expected $EXPECT_SHA. Check out the candidate commit first." >&2
  exit 2
fi
if [[ -n "$(git -C "$repo" status --porcelain --untracked-files=no)" ]]; then
  echo "Tracked files differ from $head. Commit or stash them so the run proves an exact SHA." >&2
  exit 2
fi

if [[ -z "${AFFINE_MCP_ENTRY:-}" ]]; then
  export AFFINE_MCP_ENTRY="$repo/dist/index.js"
  if [[ "${SKIP_BUILD:-0}" != "1" && "$mode" != "doctor" ]]; then
    echo "== build $head"
    npm --prefix "$repo" run build >/dev/null
  fi
fi

echo "== doctor"
if ! node "$repo/tests/contract/doctor.mjs"; then
  [[ "$mode" == "doctor" || "${FORCE:-0}" != "1" ]] && exit 1
  echo "doctor failed; FORCE=1 so the suites run anyway"
fi
[[ "$mode" == "doctor" ]] && exit 0

export RECEIPTS_DIR="${RECEIPTS_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/verify-affine-mcp/${head:0:12}-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$RECEIPTS_DIR"
chmod 700 "$RECEIPTS_DIR"

status=0
for suite in acceptance conformance regressions notion linked; do
  [[ "$mode" == "all" || "$mode" == "$suite" ]] || continue
  case "$suite" in
    acceptance) script="client-brain-acceptance.mjs" ;;
    conformance) script="contract-conformance.mjs" ;;
    regressions) script="contract-regressions.mjs" ;;
    notion) script="notion-migration.mjs" ;;
    linked) script="linked-databases.mjs" ;;
  esac
  echo "== $suite"
  node --max-old-space-size=2048 "$repo/tests/contract/$script" || status=1
  if [[ "$suite" == "notion" ]]; then
    # The browser half reads the IDs the API half wrote to RECEIPTS_DIR and checks them in the AFFiNE web app.
    echo "== notion-ui"
    OUT="$RECEIPTS_DIR/ui" node --max-old-space-size=2048 "$repo/tests/contract/notion-migration-ui.mjs" || status=1
  fi
  if [[ "$suite" == "linked" ]]; then
    echo "== linked-ui"
    OUT="$RECEIPTS_DIR/linked-ui" node --max-old-space-size=2048 "$repo/tests/contract/linked-databases-ui.mjs" || status=1
  fi
done

echo "== receipts in $RECEIPTS_DIR (HEAD $head)"
exit "$status"
