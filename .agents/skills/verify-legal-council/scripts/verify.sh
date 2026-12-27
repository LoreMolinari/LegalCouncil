#!/usr/bin/env bash
# Legal Council end-to-end verification driver.
#
# Drives the real CLI over a real SQLite database in a throwaway HOME, with a local
# mock chat-completions provider so a real run completes without external AI. Then
# starts the real local API and checks its health/auth guards. Captures evidence
# (commands, exit codes, stdout, exported files, HTTP responses) into an evidence
# directory OUTSIDE the temp HOME so it survives teardown. Kills only the processes
# it started and removes the temp HOME at the end.
#
# Usage:
#   ./verify.sh [--feature case-dossier|run-simulation|insights-export|local-api] [--keep]
# Default feature: run-simulation (the core path). --keep leaves the temp HOME in place.
#
# Requires: a Node >= 22 whose better-sqlite3 native module loads (repo pins 24 in
# .nvmrc). The script resolves Node via nvm if present, else uses the current `node`.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Skill lives at <repo>/.agents/skills/verify-legal-council/scripts/verify.sh
REPO="$(cd "$SCRIPT_DIR/../../../../" && pwd)"
LC_ROOT="$REPO/legal-council"

FEATURE="run-simulation"
KEEP=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --feature) FEATURE="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) shift ;;
  esac
done

# ── Resolve Node ──────────────────────────────────────────────────────────────
resolve_node() {
  # Probe by opening an in-memory DB: this forces the native module to load.
  local probe='const D=require("better-sqlite3"); new D(":memory:").close();'
  # Prefer a node that can open better-sqlite3 (the native module aborts otherwise).
  if command -v node >/dev/null 2>&1 && node -e "$probe" >/dev/null 2>&1; then
    command -v node; return
  fi
  # nvm-installed node matching the repo's .nvmrc pin (24)
  if [[ -d "$HOME/.nvm" ]]; then
    for dir in "$HOME"/.nvm/versions/node/v24*/bin; do
      if [[ -x "$dir/node" ]] && "$dir/node" -e "$probe" >/dev/null 2>&1; then
        echo "$dir/node"; return
      fi
    done
    for dir in "$HOME"/.nvm/versions/node/*/bin; do
      if [[ -x "$dir/node" ]] && "$dir/node" -e "$probe" >/dev/null 2>&1; then
        echo "$dir/node"; return
      fi
    done
  fi
  if command -v node >/dev/null 2>&1; then command -v node; fi
}
NODE_BIN="$(cd "$LC_ROOT" && resolve_node)"
if [[ -z "${NODE_BIN:-}" ]]; then echo "verify: no usable node found" >&2; exit 1; fi
if ! (cd "$LC_ROOT" && "$NODE_BIN" -e 'const D=require("better-sqlite3"); new D(":memory:").close();' >/dev/null 2>&1); then
  echo "verify: '$NODE_BIN' cannot load better-sqlite3 (node version mismatch). Use a node matching .nvmrc (24)." >&2
  exit 1
fi

# ── Prep ──────────────────────────────────────────────────────────────────────
cd "$LC_ROOT"
# The drive needs dist/ current with src/; rebuild when missing or stale.
if [[ ! -f dist/cli/index.js ]] || find src tests -type f -newer dist/cli/index.js -print -quit | grep -q .; then
  npm run build >/dev/null 2>&1 || { echo "verify: build failed" >&2; exit 1; }
fi

RUN_ID="verify-$(date +%Y%m%d-%H%M%S)-$$"
TMP_HOME="$(mktemp -d "/tmp/lc-verify-$RUN_ID.XXXXXX")"
EVIDENCE="$REPO/.scratch/verify-legal-council/evidence/$RUN_ID"
mkdir -p "$EVIDENCE"
MOCK_PORT=$(( (RANDOM % 1000) + 5000 ))
API_PORT=$(( (RANDOM % 1000) + 6000 ))

cleanup() {
  if [[ -n "${API_PID:-}" ]] && kill -0 "$API_PID" 2>/dev/null; then
    kill "$API_PID" 2>/dev/null || true; wait "$API_PID" 2>/dev/null || true
  fi
  if [[ -n "${MOCK_PID:-}" ]] && kill -0 "$MOCK_PID" 2>/dev/null; then
    kill "$MOCK_PID" 2>/dev/null || true; wait "$MOCK_PID" 2>/dev/null || true
  fi
  if [[ "$KEEP" == 0 ]]; then rm -rf "$TMP_HOME"; else echo "verify: kept temp HOME at $TMP_HOME"; fi
  echo "verify: evidence in $EVIDENCE"
}
trap cleanup EXIT

# ── Launch: stack ─────────────────────────────────────────────────────────────
step() {
  local label="$1"; shift
  printf '→ %s\n' "$label"
  "$@"
}

export NODE="$NODE_BIN"
export HOME="$TMP_HOME"

# Local mock chat-completions provider (streaming SSE).
step "start mock provider on :$MOCK_PORT" bash -c "'$NODE' '$SCRIPT_DIR/mock-provider.mjs' --port '$MOCK_PORT' > '$TMP_HOME/mock.log' 2>&1 & echo \$! > '$TMP_HOME/mock.pid'"
MOCK_PID="$(cat "$TMP_HOME/mock.pid")"
sleep 0.6
if ! kill -0 "$MOCK_PID" 2>/dev/null; then echo "verify: mock provider failed to start" >&2; cat "$TMP_HOME/mock.log" >&2; exit 1; fi

# Fresh DB and configuration.
"$NODE" dist/cli/index.js db init >"$EVIDENCE/db-init.txt" 2>&1
"$NODE" dist/cli/index.js corpus demo >"$EVIDENCE/corpus-demo.txt" 2>&1
"$NODE" dist/cli/index.js config set default_provider litellm >/dev/null 2>&1
"$NODE" dist/cli/index.js config set default_model lc-mock-model >/dev/null 2>&1
"$NODE" dist/cli/index.js config set litellm_base_url "http://127.0.0.1:$MOCK_PORT" >/dev/null 2>&1
"$NODE" dist/cli/index.js config set global_budget_usd 100 >/dev/null 2>&1

# ── Drive: chosen feature ─────────────────────────────────────────────────────
case "$FEATURE" in
  case-dossier)
    "$NODE" dist/cli/index.js cases create civil attore 2024-01-15 --id verify-case >"$EVIDENCE/case-create.txt" 2>&1
    printf 'Con contratto del 15/01/2024 la societa Alfa ha venduto merci alla societa Beta. Beta non ha pagato le fatture nn. 101, 102 e 103.\n' > "$TMP_HOME/fattura.txt"
    "$NODE" dist/cli/index.js cases upload verify-case "$TMP_HOME/fattura.txt" --side attore --classification claim >"$EVIDENCE/doc-upload.txt" 2>&1
    "$NODE" dist/cli/index.js cases draft-dossier verify-case >"$EVIDENCE/dossier-draft.txt" 2>&1
    "$NODE" dist/cli/index.js cases finalize-dossier verify-case >"$EVIDENCE/dossier-finalize.txt" 2>&1
    ;;
  run-simulation)
    "$NODE" dist/cli/index.js cases create civil attore 2024-01-15 --id verify-case >/dev/null 2>&1
    printf 'Con contratto del 15/01/2024 la societa Alfa ha venduto merci alla societa Beta. Beta non ha pagato le fatture nn. 101, 102 e 103.\n' > "$TMP_HOME/fattura.txt"
    "$NODE" dist/cli/index.js cases upload verify-case "$TMP_HOME/fattura.txt" --side attore --classification claim >/dev/null 2>&1
    "$NODE" dist/cli/index.js cases draft-dossier verify-case >/dev/null 2>&1
    "$NODE" dist/cli/index.js cases finalize-dossier verify-case >/dev/null 2>&1
    RUN="$("$NODE" dist/cli/index.js runs create verify-case civil_ordinary --n-runs 1 --yes 2>&1 | grep -oE 'run-[0-9a-f-]+' | head -1)"
    if [[ -z "$RUN" ]]; then echo "verify: runs create failed" >&2; exit 1; fi
    "$NODE" dist/cli/index.js runs launch "$RUN" --yes >"$EVIDENCE/run-launch.txt" 2>&1
    "$NODE" dist/cli/index.js runs status "$RUN" >"$EVIDENCE/run-status.txt" 2>&1
    "$NODE" dist/cli/index.js runs results "$RUN" --json >"$EVIDENCE/run-results.json" 2>&1
    "$NODE" dist/cli/index.js runs export "$RUN" md --output "$EVIDENCE/run-export.md" >/dev/null 2>&1
    ;;
  insights-export)
    "$NODE" dist/cli/index.js cases create civil attore 2024-01-15 --id verify-case >/dev/null 2>&1
    printf 'Con contratto del 15/01/2024 la societa Alfa ha venduto merci alla societa Beta. Beta non ha pagato le fatture nn. 101, 102 e 103.\n' > "$TMP_HOME/fattura.txt"
    "$NODE" dist/cli/index.js cases upload verify-case "$TMP_HOME/fattura.txt" --side attore --classification claim >/dev/null 2>&1
    "$NODE" dist/cli/index.js cases draft-dossier verify-case >/dev/null 2>&1
    "$NODE" dist/cli/index.js cases finalize-dossier verify-case >/dev/null 2>&1
    RUN="$("$NODE" dist/cli/index.js runs create verify-case civil_ordinary --n-runs 1 --yes 2>&1 | grep -oE 'run-[0-9a-f-]+' | head -1)"
    "$NODE" dist/cli/index.js runs launch "$RUN" --yes >/dev/null 2>&1
    "$NODE" dist/cli/index.js insights show verify-case --regenerate >"$EVIDENCE/insights.txt" 2>&1
    "$NODE" dist/cli/index.js insights export verify-case json --output "$EVIDENCE/insights.json" >/dev/null 2>&1
    ;;
  local-api)
    "$NODE" dist/cli/index.js cases create civil attore 2024-01-15 --id verify-case >/dev/null 2>&1
    "$NODE" dist/cli/index.js serve --port "$API_PORT" >"$TMP_HOME/api.log" 2>&1 &
    API_PID=$!
    for _ in $(seq 1 40); do
      if curl -sf "http://127.0.0.1:$API_PORT/api/v1/health" >/dev/null 2>&1; then break; fi
      sleep 0.25
    done
    TOKEN="$(cat "$TMP_HOME/.legal-council/api-token")"
    curl -s "http://127.0.0.1:$API_PORT/api/v1/health" > "$EVIDENCE/api-health.json"
    curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$API_PORT/api/v1/cases" > "$EVIDENCE/api-cases.json"
    printf '%s\n' "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$API_PORT/api/v1/cases")" > "$EVIDENCE/api-noauth-status.txt"
    ;;
  *)
    echo "verify: unknown feature '$FEATURE'" >&2; exit 1 ;;
esac

# ── Doctor: is the instance worth driving? ───────────────────────────────────
doctor() {
  "$NODE" dist/cli/index.js version >/dev/null 2>&1
  "$NODE" dist/cli/index.js db init >/dev/null 2>&1   # idempotent re-open
  if ! "$NODE" dist/cli/index.js cases list --json 2>/dev/null | grep -q '"verify-case"'; then
    echo "verify: doctor failed: verify-case missing after drive" >&2; return 1
  fi
}
doctor

echo
echo "verify OK: evidence in"
ls -1 "$EVIDENCE"
