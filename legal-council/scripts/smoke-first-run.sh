#!/usr/bin/env bash
# First-run CLI acceptance test against a throwaway HOME and offline mock provider.
# Requires a built dist/ (npm run build).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI=(node "$ROOT/dist/cli/index.js")
SMOKE_HOME="$(mktemp -d)"
trap 'rm -rf "$SMOKE_HOME"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export HOME="$SMOKE_HOME"
for name in ${!LC_CONFIG_@}; do unset "$name"; done
unset LC_MOCK_FAIL_AT LC_MOCK_TEST_GATE LC_MOCK_INTERRUPT_AFTER_TURN LEGAL_COUNCIL_MODEL NODE_OPTIONS NODE_PATH
unset OPENAI_API_KEY ANTHROPIC_API_KEY LITELLM_API_KEY

cat >"$SMOKE_HOME/offline.cjs" <<'EOF'
const net = require('node:net');
const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const deny = () => {
  fs.appendFileSync(process.env.HOME + '/network-attempts', 'network attempted\n');
  throw new Error('Network access is forbidden during the first-run smoke test');
};
net.Socket.prototype.connect = deny;
dgram.Socket.prototype.connect = deny;
dgram.Socket.prototype.send = deny;
for (const target of [dns, dns.Resolver.prototype, dns.promises, dns.promises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(target)) {
    if (/^(lookup|lookupService|reverse|resolve\w*)$/.test(name)) target[name] = deny;
  }
}
globalThis.fetch = deny;
EOF
export NODE_OPTIONS="--require=\"$SMOKE_HOME/offline.cjs\""

step() {
  local label="$1"
  shift
  printf '→ %s\n' "$label"
  if ! "$@" >"$SMOKE_HOME/last.log" 2>"$SMOKE_HOME/last.err"; then
    echo "FAILED: $label" >&2
    sed 's/\x1b\[[0-9;]*m//g' "$SMOKE_HOME/last.log" >&2
    sed 's/\x1b\[[0-9;]*m//g' "$SMOKE_HOME/last.err" >&2
    exit 1
  fi
}

step "seed the demo in a fresh HOME" "${CLI[@]}" --ndjson demo seed
cp "$SMOKE_HOME/last.log" "$SMOKE_HOME/seed.ndjson"
step "verify seeded civil and penal cases" node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const events = readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
  const cases = events.filter((event) => event.type === "demo_seeded").map((event) => event.payload);
  if (cases.length !== 2 || new Set(cases.map((item) => item.case_type)).size !== 2 ||
      !cases.some((item) => item.case_type === "civil") ||
      !cases.some((item) => item.case_type === "penal") ||
      cases.some((item) => item.reused !== false || !item.case_id || !item.run_id)) {
    throw new Error("Expected fresh seeded civil and penal cases with run IDs");
  }
  writeFileSync(process.argv[2], JSON.stringify(cases.find((item) => item.case_type === "civil")));
' "$SMOKE_HOME/seed.ndjson" "$SMOKE_HOME/civil.json"
PENAL_JSON="$SMOKE_HOME/penal.json"
node --input-type=module -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const events = readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
  const penal = events.find((event) =>
    event.type === "demo_seeded" && event.payload.case_type === "penal"
  )?.payload;
  if (!penal?.case_id || !penal.run_id) throw new Error("Missing seeded penal run");
  writeFileSync(process.argv[2], JSON.stringify(penal));
' "$SMOKE_HOME/seed.ndjson" "$PENAL_JSON"
CIVIL_CASE_ID="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).case_id' "$SMOKE_HOME/civil.json")"
CIVIL_RUN_ID="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).run_id' "$SMOKE_HOME/civil.json")"
PENAL_CASE_ID="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).case_id' "$PENAL_JSON")"
PENAL_RUN_ID="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).run_id' "$PENAL_JSON")"

step "select offline mock provider" "${CLI[@]}" config set default_provider mock
step "launch the seeded civil run" "${CLI[@]}" runs launch "$CIVIL_RUN_ID" --yes --ndjson
cp "$SMOKE_HOME/last.log" "$SMOKE_HOME/launch.ndjson"
step "verify simulated sentenza" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const events = readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
  const outcome = events.find((event) => event.type === "sentenza")?.payload;
  const completed = events.find((event) => event.type === "run_completed")?.payload;
  if (!outcome || outcome.labelled_simulata !== true ||
      typeof outcome.dispositivo !== "string" || !outcome.dispositivo.trim()) {
    throw new Error("Completed run has no simulated sentenza");
  }
  if (completed?.run_id !== process.argv[2] || completed.status !== "completed") {
    throw new Error("Seeded run did not complete");
  }
' "$SMOKE_HOME/launch.ndjson" "$CIVIL_RUN_ID"

step "read completed civil run" "${CLI[@]}" runs status "$CIVIL_RUN_ID" --json
cp "$SMOKE_HOME/last.log" "$SMOKE_HOME/status.json"
step "verify completed status" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const run = JSON.parse(readFileSync(process.argv[1], "utf8"));
  if (run.id !== process.argv[2] || run.case_id !== process.argv[3] || run.status !== "completed") {
    throw new Error("Seeded run is not completed");
  }
' "$SMOKE_HOME/status.json" "$CIVIL_RUN_ID" "$CIVIL_CASE_ID"
step "read civil transcript" "${CLI[@]}" runs results "$CIVIL_RUN_ID" --json
cp "$SMOKE_HOME/last.log" "$SMOKE_HOME/results.json"
step "verify transcript" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const result = JSON.parse(readFileSync(process.argv[1], "utf8"));
  if (result.run_id !== process.argv[2] || result.case_id !== process.argv[3] ||
      result.status !== "completed" || !Array.isArray(result.transcript) ||
      result.transcript_count < 1 || result.transcript.length !== result.transcript_count ||
      !result.transcript.some((entry) => typeof entry.content === "string" && entry.content.trim())) {
    throw new Error("Completed seeded run has no transcript");
  }
' "$SMOKE_HOME/results.json" "$CIVIL_RUN_ID" "$CIVIL_CASE_ID"
step "generate civil insights" "${CLI[@]}" insights show "$CIVIL_CASE_ID" --regenerate --json
cp "$SMOKE_HOME/last.log" "$SMOKE_HOME/insights.json"
step "verify insights reference the run" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const insights = JSON.parse(readFileSync(process.argv[1], "utf8"));
  if (insights?.case_id !== process.argv[3] || !insights?.run_ids?.includes(process.argv[2])) {
    throw new Error("Insights omit completed seeded run");
  }
' "$SMOKE_HOME/insights.json" "$CIVIL_RUN_ID" "$CIVIL_CASE_ID"
step "export civil transcript" "${CLI[@]}" runs export "$CIVIL_RUN_ID" json --output "$SMOKE_HOME/run.json"
step "verify export is nonempty" test -s "$SMOKE_HOME/run.json"
step "launch the seeded penal run" "${CLI[@]}" runs launch "$PENAL_RUN_ID" --yes --ndjson
cp "$SMOKE_HOME/last.log" "$SMOKE_HOME/penal-launch.ndjson"
step "verify penal sentenza" node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const events = readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
  const outcome = events.find((event) => event.type === "sentenza")?.payload;
  const completed = events.find((event) => event.type === "run_completed")?.payload;
  if (!outcome || outcome.labelled_simulata !== true ||
      !outcome.dispositivo?.includes("Assoluzione simulata") ||
      completed?.run_id !== process.argv[2] || completed.status !== "completed") {
    throw new Error("Penal run did not produce its simulated sentenza");
  }
' "$SMOKE_HOME/penal-launch.ndjson" "$PENAL_RUN_ID"
step "verify penal document attribution" node --input-type=module -e '
  import Database from "better-sqlite3";
  const db = new Database(process.argv[1], { readonly: true });
  try {
    const documents = db.prepare(
      "SELECT side, classification FROM documents WHERE case_id = ?"
    ).all(process.argv[2]);
    const parties = documents.map(({ side, classification }) => `${side}:${classification}`);
    for (const expected of ["pm:claim", "pm:testimony", "difesa:defense"]) {
      if (!parties.includes(expected)) throw new Error(`Missing penal attribution ${expected}`);
    }
  } finally {
    db.close();
  }
' "$SMOKE_HOME/.legal-council/legal-council.db" "$PENAL_CASE_ID"
step "db init remains idempotent" "${CLI[@]}" db init
step "db init remains idempotent again" "${CLI[@]}" db init
step "verify no network attempts" test ! -e "$SMOKE_HOME/network-attempts"
echo "Smoke test passed (seeded civil and penal mock runs, transcript, insights and export; no network)."
