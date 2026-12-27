#!/usr/bin/env bash
set -euo pipefail
LC_SKILL="$(cd "$(dirname "$0")/.." && pwd)"
MODEL="$LC_SKILL/model"
ASK="$(basename "${1:-all}")"
case "$ASK" in
  fixed|broken|duplicate|stale|witness|all) ;;
  *) echo "usage: check.sh [fixed|broken|duplicate|stale|witness|all]" >&2; exit 2 ;;
esac
run_all="$([ "$ASK" = all ] && echo 1 || echo 0)"

JAVA_BIN="${JAVA:-}"
TLA2TOOLS="${TLA2TOOLS:-}"

TLC_VERSION="1.7.4"
TLC_SHA="936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
MISE_PIN_TLC="github:tlaplus/tlaplus[asset_pattern=tla2tools.jar,checksum=sha256:$TLC_SHA]@$TLC_VERSION"
MISE_PIN_JAVA="java@temurin-25"

if [ -z "$TLA2TOOLS" ] || [ ! -f "$TLA2TOOLS" ] || [ -z "$JAVA_BIN" ]; then
  if ! command -v mise >/dev/null 2>&1; then
    echo "check.sh: TLC or Java is unavailable and mise is not installed." >&2
    echo "  Install mise and rerun, or set TLA2TOOLS to tla2tools.jar and JAVA to a Java 11+ executable." >&2
    exit 3
  fi
  if [ -z "$TLA2TOOLS" ] || [ ! -f "$TLA2TOOLS" ]; then
    TLA_HOME="$(mise where "$MISE_PIN_TLC" 2>/dev/null || true)"
    TLA2TOOLS="${TLA_HOME:+$TLA_HOME/tla2tools.jar}"
  fi
  if [ -z "$TLA2TOOLS" ] || [ ! -f "$TLA2TOOLS" ]; then
    echo "Installing pinned TLC and Java with mise (first run only)." >&2
    mise install --quiet "$MISE_PIN_JAVA" "$MISE_PIN_TLC"
    TLA_HOME="$(mise where "$MISE_PIN_TLC")"
    TLA2TOOLS="$TLA_HOME/tla2tools.jar"
  fi
  if [ -z "$JAVA_BIN" ]; then
    JAVA_BIN="$(mise which java --tool "$MISE_PIN_JAVA" 2>/dev/null || true)"
    JAVA_BIN="${JAVA_BIN:-java}"
  fi
fi
if [ ! -f "$TLA2TOOLS" ]; then
  echo "check.sh: tla2tools.jar not found at $TLA2TOOLS" >&2
  exit 3
fi
EXPECT_SHA="$TLC_SHA"
ACTUAL_SHA="$(shasum -a 256 "$TLA2TOOLS" | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "$EXPECT_SHA" ]; then
  echo "check.sh: $TLA2TOOLS does not match the pinned checksum." >&2
  echo "  expected $EXPECT_SHA, got $ACTUAL_SHA. Reinstall the pinned tool, or update this script." >&2
  exit 3
fi

OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lc-budget-out.XXXXXX")"

check_one() {
  local name="$1" expect="$2" rule="${3:-Invariant}" config="${4:-$1}"
  local metadir jtmpdir
  metadir="$(mktemp -d "/tmp/lc-budget-meta.XXXX")"
  jtmpdir="$(mktemp -d "/tmp/lc-budget-tmp.XXXX")"
  set +e
  "$JAVA_BIN" -XX:+UseParallelGC -Xmx2g \
    "-Djava.io.tmpdir=$jtmpdir" \
    -cp "$TLA2TOOLS" tlc2.TLC \
    -workers 1 -metadir "$metadir" -deadlock \
    -config "$MODEL/$config.cfg" "$MODEL/$name.tla" >"$OUT_DIR/$config.out" 2>&1
  local rc=$?
  set -e
  rm -rf "$metadir" "$jtmpdir"
  if [ "$expect" = PASS ] && [ $rc -eq 0 ] && grep -q "No error has been found" "$OUT_DIR/$config.out"; then
    echo "PASS  $config: all configured invariants hold."
    return 0
  elif [ "$expect" = FAIL ] && [ $rc -ne 0 ] && grep -q "Invariant $rule is violated" "$OUT_DIR/$config.out"; then
    echo "PASS  $config: $rule fails as expected."
    return 0
  fi
  echo "FAIL  $config: expected the model to $expect but it did not ($rc)." >&2
  grep -E "Invariant|Error:|distinct states" "$OUT_DIR/$config.out" | head -5 >&2 || true
  return 1
}

green=0
if [ "$ASK" = fixed ] || [ "$run_all" = 1 ]; then
  check_one BudgetFixed PASS || green=1
  check_one BudgetDisabled PASS || green=1
fi
if [ "$ASK" = broken ] || [ "$run_all" = 1 ]; then
  check_one BudgetBroken FAIL Invariant || green=1
  check_one BudgetBroken FAIL BudgetAfterResume BudgetBrokenResume || green=1
fi
if [ "$ASK" = duplicate ] || [ "$run_all" = 1 ]; then
  check_one BudgetNoPendingGuard FAIL AtMostOneReservationPerAttempt || green=1
  check_one BudgetNoPendingGuard FAIL NoDuplicateAfterResume BudgetDuplicateResume || green=1
fi
if [ "$ASK" = stale ] || [ "$run_all" = 1 ]; then
  check_one BudgetStaleRecovery FAIL LiveWorkerHasReservation || green=1
  check_one BudgetStaleRecovery FAIL AtMostOneLiveWorker BudgetStaleDoubleWorker || green=1
fi
if [ "$ASK" = witness ] || [ "$run_all" = 1 ]; then
  check_one BudgetFixed FAIL NeverResumed BudgetRetryWitness || green=1
  check_one BudgetFixed FAIL NeverResumedTwice BudgetRepeatWitness || green=1
  check_one BudgetFixed FAIL NeverRecovered BudgetRecoveryWitness || green=1
  check_one BudgetFixed FAIL NeverRejectedResume BudgetRejectWitness || green=1
fi
echo "TLC output: $OUT_DIR"
exit $green
