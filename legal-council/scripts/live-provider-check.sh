#!/usr/bin/env bash
# Manual, paid provider smoke test. Run from any directory:
#   bash scripts/live-provider-check.sh openai anthropic litellm
#
# Requires a Node that loads better-sqlite3 (see .nvmrc), npm run build, and a
# terminal. Set the selected providers' OPENAI_API_KEY / ANTHROPIC_API_KEY /
# LITELLM_API_KEY in the environment.
# LiteLLM also requires LC_LIVE_LITELLM_URL and LC_LIVE_LITELLM_MODEL.
# Optional model overrides: LC_LIVE_OPENAI_MODEL, LC_LIVE_ANTHROPIC_MODEL.
# Choose an inexpensive model available to your account and check its prices.
# A private temporary HOME contains only fictional data and is removed on exit.
# Each provider run uses the cap its cost estimate suggests, shown before you
# authorize it. That cap is an estimate, not an invoice spending limit:
# calls in flight, retries, proxy charges and pricing discrepancies can exceed it.
# Set a provider-side spending limit separately. Never use this script in CI.

set -euo pipefail
set +x
umask 077

usage() {
  echo "Usage: bash scripts/live-provider-check.sh [openai] [anthropic] [litellm]"
  echo "See the script header for credentials, model selection, and cost warnings."
}

if [[ "${1:-}" == "--help" && $# -eq 1 ]]; then
  usage
  exit 0
fi

if [[ -n "${CI:-}" || -n "${CONTINUOUS_INTEGRATION:-}" || -n "${GITHUB_ACTIONS:-}" || -n "${GITLAB_CI:-}" || -n "${JENKINS_URL:-}" || -n "${BUILDKITE:-}" ]]; then
  echo "Refusing to run a paid provider check in CI." >&2
  exit 1
fi
if [[ ! -t 0 || ! -t 1 ]]; then
  echo "A terminal is required for explicit paid-call confirmation." >&2
  exit 1
fi
if [[ $# -eq 0 ]]; then
  usage >&2
  exit 1
fi

providers=()
for provider in "$@"; do
  case "$provider" in
    openai|anthropic|litellm) ;;
    *) echo "Unknown provider: $provider" >&2; exit 1 ;;
  esac
  for previous in "${providers[@]+"${providers[@]}"}"; do
    if [[ "$provider" == "$previous" ]]; then
      echo "Each provider may be selected only once." >&2
      exit 1
    fi
  done
  providers+=("$provider")
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI=(node "$ROOT/dist/cli/index.js")
if [[ ! -f "$ROOT/dist/cli/index.js" ]]; then
  echo "Build the CLI first: cd legal-council && npm run build" >&2
  exit 1
fi
# The real requirement is a Node that loads the native database module; the supported range is
# in package.json "engines" and .nvmrc pins the version used for local development.
if ! (cd "$ROOT" && node -e 'new (require("better-sqlite3"))(":memory:").close()') >/dev/null 2>&1; then
  echo "This Node ($(node --version)) cannot load better-sqlite3. Use the version in .nvmrc, or run npm rebuild better-sqlite3." >&2
  exit 1
fi

for provider in "${providers[@]}"; do
  case "$provider" in
    openai)
      [[ -n "${OPENAI_API_KEY:-}" ]] || { echo "Set OPENAI_API_KEY." >&2; exit 1; }
      ;;
    anthropic)
      [[ -n "${ANTHROPIC_API_KEY:-}" ]] || { echo "Set ANTHROPIC_API_KEY." >&2; exit 1; }
      ;;
    litellm)
      [[ -n "${LC_LIVE_LITELLM_URL:-}" && -n "${LC_LIVE_LITELLM_MODEL:-}" ]] || {
        echo "Set LC_LIVE_LITELLM_URL and LC_LIVE_LITELLM_MODEL." >&2
        exit 1
      }
      if ! node --input-type=module -e '
        try {
          const url = new URL(process.env.LC_LIVE_LITELLM_URL);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) process.exit(1);
        } catch { process.exit(1); }
      '; then
        echo "LiteLLM URL must be http(s), without credentials, query or fragment." >&2
        exit 1
      fi
      ;;
  esac
done

SMOKE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/lc-live-provider.XXXXXXXX")"
trap 'rm -rf "$SMOKE_HOME"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export HOME="$SMOKE_HOME"
unset NODE_OPTIONS NODE_PATH LEGAL_COUNCIL_MODEL LC_MOCK_FAIL_AT LC_MOCK_INTERRUPT_AFTER_TURN
for name in ${!LC_CONFIG_@}; do unset "$name"; done
export LC_CONFIG_MAX_CONCURRENCY=1

step() {
  local label="$1"
  shift
  if ! "$@" >"$SMOKE_HOME/command.out" 2>"$SMOKE_HOME/command.err"; then
    echo "FAILED: $label. Provider output is suppressed to avoid leaking secrets." >&2
    return 1
  fi
}

step "initialize database" "${CLI[@]}" db init
step "load demo corpus" "${CLI[@]}" corpus demo
step "create fictional case" "${CLI[@]}" cases create civil attore 2024-01-15 --id live-smoke
printf '%s\n' 'Una controversia fittizia riguarda un contratto e una fattura contestata.' >"$SMOKE_HOME/claim.txt"
step "upload fictional document" "${CLI[@]}" cases upload live-smoke "$SMOKE_HOME/claim.txt" --side attore --classification claim
step "draft dossier locally" "${CLI[@]}" cases draft-dossier live-smoke
step "finalize dossier" "${CLI[@]}" cases finalize-dossier live-smoke

for provider in "${providers[@]}"; do
  case "$provider" in
    openai)
      model="${LC_LIVE_OPENAI_MODEL:-gpt-6-luna}"
      destination="https://api.openai.com/v1"
      ;;
    anthropic)
      model="${LC_LIVE_ANTHROPIC_MODEL:-claude-haiku-4-5-20251001}"
      destination="https://api.anthropic.com/v1"
      ;;
    litellm)
      model="$LC_LIVE_LITELLM_MODEL"
      destination="$LC_LIVE_LITELLM_URL"
      ;;
  esac
  # Both values are printed above the PAY prompt. Node checks them, C1 included, because bash
  # character classes depend on the locale.
  if ! LC_SHOWN_MODEL="$model" LC_SHOWN_DESTINATION="$destination" node -e '
    const control = /[\u0000-\u001f\u007f-\u009f]/;
    if (control.test(process.env.LC_SHOWN_MODEL ?? "") || control.test(process.env.LC_SHOWN_DESTINATION ?? "")) process.exit(1);
  '; then
    echo "The model name and destination cannot contain control characters." >&2
    exit 1
  fi
  export LC_CONFIG_DEFAULT_PROVIDER="$provider"
  export LC_CONFIG_DEFAULT_MODEL="$model"
  if [[ "$provider" == litellm ]]; then
    export LC_CONFIG_LITELLM_BASE_URL="$LC_LIVE_LITELLM_URL"
  else
    unset LC_CONFIG_LITELLM_BASE_URL
  fi

  step "create $provider run" "${CLI[@]}" runs create live-smoke civil_ordinary \
    --n-runs 1 --fidelity compressed --medium written --length concise --yes --ndjson
  # Without --cost-cap the run stores the estimate's suggested cap, which covers one call.
  created="$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const events = readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
    const run = events.find((event) => event.type === "run_created")?.payload;
    const cap = run?.cost_cap_usd;
    if (!run || typeof run.run_id !== "string" || !/^[\w-]+$/.test(run.run_id) || run.n_runs !== 1) process.exit(1);
    if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) process.exit(1);
    process.stdout.write(`${run.run_id} ${cap.toFixed(2)}`);
  ' "$SMOKE_HOME/command.out")" || { echo "FAILED: invalid created run." >&2; exit 1; }
  run_id="${created% *}"
  cap="${created#* }"

  printf '\nProvider: %s\nDestination: %s\nModel: %s\n' "$provider" "$destination" "$model"
  echo "One fictional case will be sent to this provider. Estimated cap: USD $cap."
  if [[ "$provider" == litellm ]]; then
    echo "The proxy may forward case data to other destinations."
  fi
  echo "Actual charges may exceed the cap, including retries and proxy charges."
  printf 'Type PAY to authorize this provider run: '
  if ! IFS= read -r answer || [[ "$answer" != PAY ]]; then
    echo "Not authorized; no further provider calls."
    exit 1
  fi

  # The global budget admits exactly this run's cap and nothing more.
  export LC_CONFIG_GLOBAL_BUDGET_USD="$cap"
  step "launch $provider run" "${CLI[@]}" runs launch "$run_id" --cap "$cap" --yes --ndjson
  step "read $provider results" "${CLI[@]}" runs results "$run_id" --json
  if ! node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const result = JSON.parse(readFileSync(process.argv[1], "utf8"));
    if (result.run_id !== process.argv[2] || result.status !== "completed" || !(result.transcript_count > 0)) process.exit(1);
  ' "$SMOKE_HOME/command.out" "$run_id"; then
    echo "FAILED: $provider did not complete with a transcript (it may have stopped at the cap)." >&2
    exit 1
  fi
  echo "$provider: completed with a transcript."
done

echo "Live provider check passed."
