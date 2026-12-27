---
name: verify-legal-council
description: "Drive the Legal Council CLI and local API end-to-end and prove behavior the way a user exercises it: create a case, upload a document, draft and finalize the dossier, run a full simulation to a persisted outcome, export results, generate insights, and check the loopback API's health and auth guards. Use when a change touches the CLI, the local API, the run engine, the database schema, or the shared services and you need runtime proof against a real database. Requires a Node that can load better-sqlite3 (the repo pins 24 in legal-council/.nvmrc)."
---

# Verify Legal Council

This skill drives the real Legal Council CLI and local API over a real SQLite database and captures evidence, so a change is proven against the actual user path rather than the test-only in-memory store. The database lives in a throwaway `HOME`, and a local mock chat-completions server stands in for the AI provider at the production boundary, so a full simulation run completes with no external AI and no user data touched.

Components covered: the **CLI** (`lc` / `legal-council`) and the **local API** (`lc serve`). The GUI is a React client of that API; the API checks below cover the endpoints the GUI uses. The GUI's own Playwright suite (`gui/e2e`) drives a **mocked** API (`e2e/support/mock-api.ts`), so it does not prove the real server; this skill's `local-api` feature drives the real server.

Everything is driven from `legal-council/`. Run `scripts/verify.sh` from anywhere; it resolves the repo root itself.

## Launch

`scripts/verify.sh` (executable) does all of this in one shot; the sections below name what it does so you can run the steps by hand if you need to. It requires a **built `dist/`** and rebuilds when `src/` or `tests/` is newer.

Exact commands behind one run (`--feature run-simulation`), with `$NODE` a Node 22.13 or later (or 24) whose better-sqlite3 native module loads (`.nvmrc` pins 24, so `nvm use` selects one):

```bash
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"   # <repo>/.agents/skills/verify-legal-council/scripts
cd "$REPO/legal-council"
npm run build        # dist/cli/index.js, dist/db/index.js, ...
```

Then in a fresh throwaway HOME (do not reuse a prior run's HOME):

```bash
NODE=…   # a node that opens better-sqlite3
NODE /tmp/lc-verify/…/mock-provider.mjs --port 5671 &   # streaming chat-completions mock
HOME="$(mktemp -d)"                          # all data goes here
export HOME
$NODE dist/cli/index.js db init              # schema + migrations, idempotent
$NODE dist/cli/index.js corpus demo          # 37 demo articles (17 penal + 20 civil)
$NODE dist/cli/index.js config set default_provider litellm
$NODE dist/cli/index.js config set default_model lc-mock-model
$NODE dist/cli/index.js config set litellm_base_url http://127.0.0.1:5671
$NODE dist/cli/index.js config set global_budget_usd 100
```

The mock keeps no state and is the only external dependency; nothing touches `~/.legal-council`.

**Ready** means: `db init` reports schema version, `corpus demo` reports 37 total articles, and the mock answers `POST /chat/completions`. The `verify.sh` `doctor` step re-runs `db init` (idempotent re-open) and confirms `cases list --json` contains the driven case.

## Doctor

Run first whenever anything looks off. All commands below are read-only:

- `$NODE dist/cli/index.js version` exits 0 and prints the disclaimer/version.
- `$NODE dist/cli/index.js db init` exits 0 again (the re-open applies no migration).
- `$NODE dist/cli/index.js cases list --json` prints the case this run created.

A stderr carrying `NODE_MODULE_VERSION` means the wrong Node is on PATH: the native `better-sqlite3` was built for the `.nvmrc` Node (24). Use that Node (`nvm use`); `verify.sh` resolves it automatically.

## Drive

Use `scripts/verify.sh --feature <name>` for the canned, proven route and its evidence. The feature map (`features/`) is the maintained recipe index; read it before driving anything by hand. The four features, each fully proven:

| Feature | `verify.sh --feature` | What it drives to proof |
|---|---|---|
| [Case & dossier](./features/case-dossier.md) | `case-dossier` | create case, upload a `.txt` document (`attore`/`claim`), draft local dossier, finalize |
| [Run simulation](./features/run-simulation.md) | `run-simulation` | the full path to a persisted, labelled outcome + transcript + Markdown export |
| [Insights & export](./features/insights-export.md) | `insights-export` | regenerate insights from a completed run, then export as JSON |
| [Local API](./features/local-api.md) | `local-api` | `lc serve` health, authed case list, and the `401` without a token |

## Evidence

`scripts/verify.sh` writes every artifact into `<repo>/.scratch/verify-legal-council/evidence/<verify-id>/`, OUTSIDE the temp HOME, so teardown never deletes it:

- commands' stdout and exit status (captured as ordered `.txt` files: `db-init.txt`, `case-create.txt`, `doc-upload.txt`, `dossier-draft.txt`, `dossier-finalize.txt`, `run-launch.txt`, `run-status.txt`, `insights.txt`)
- structured outputs (`run-results.json` with `status: "completed"` and the transcript; `insights.json`)
- the exported sentenza (`run-export.md`)
- API responses (`api-health.json`, `api-cases.json`, `api-noauth-status.txt` = `401`)

Proof standard: drive the real user path (CLI commands and HTTP endpoints a user or client reaches), not internal setters or test-only endpoints. Capture both the action and the resulting state. Verify side effects next to what is visible. For a run, check the persisted `run_outcomes`, `transcripts`, and `cost_events` rows behind `runs status`. Point every artifact at the feature and entry point that produced it (the evidence file name already encodes it).

## Cleanup

`scripts/verify.sh` kills exactly what it started (the mock provider PID and, for `local-api`, the `lc serve` PID it launched), then removes the temp HOME. It never kills by process name. Evidence in `.scratch/verify-legal-council/evidence/` survives.

## Helpers

- `scripts/verify.sh` is the driver. It resolves Node, builds if stale, starts the mock and (for `local-api`) the server, drives the selected feature, runs the doctor, captures evidence, and cleans up. Flags: `--feature <name>` (default `run-simulation`), `--keep` (leave the temp HOME in place).
- `scripts/mock-provider.mjs` is the chat-completions mock (supports JSON and SSE responses, canned Italian act content, `x-litellm-response-cost` header). Started automatically by `verify.sh`; `--port <n>` overrides the port.

## Maintenance

Keep `features/` honest as commands or the API contract change; the maintain loop is `/maintain-verification-skill`. If a run's `run-results.json` is missing `status: "completed"` or its transcript is empty, the change broke the run path; fix it before shipping.
