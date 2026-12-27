# Legal Council verification map

This directory is the maintained source for verifying the user-facing behavior of Legal Council. Read this index before driving the app, then use the matching feature file as the recipe. Every feature here has been driven to proof by `scripts/verify.sh`; the proof artifacts are under `<repo>/.scratch/verify-legal-council/evidence/`.

## Where things live

- Skill: `<repo>/.agents/skills/verify-legal-council/` (this directory), with the driver `scripts/verify.sh` and mock `scripts/mock-provider.mjs`.
- Proof evidence: `<repo>/.scratch/verify-legal-council/evidence/<verify-id>/` (written outside the temp HOME; survives cleanup).
- App under test: `<repo>/legal-council/` (CLI + local API). Build with `npm run build` from there.

## Baseline preconditions

Every feature run starts from a fresh throwaway `HOME` (`verify.sh` does this) with:

- A Node that loads `better-sqlite3` (repo pins 24 in `legal-council/.nvmrc`; `verify.sh` resolves it).
- `npm run build` current with `src/`.
- `db init` (schema + migrations) and `corpus demo` (37 articles) applied.
- A local chat-completions mock at `litellm_base_url` (started by `verify.sh`), `default_provider litellm`, `default_model lc-mock-model`, `global_budget_usd 100`.
- Never drive an instance that was not started by this verification run; never reuse a prior run's temp HOME or DB.

## Driving conventions

- Use `scripts/verify.sh --feature <name>` for the canned route, or the feature file's exact commands by hand.
- Treat every command as literal; keep flags and the case id `verify-case` unchanged.
- Capture the user action and the resulting state, not only the final screen. Evidence lands in `.scratch/verify-legal-council/evidence/<verify-id>/`.

## Proof and skip reporting

- CLI proof: the command, its stdout, and its exit code (the evidence `.txt` files capture stdout).
- Run proof: `runs status` shows `completed`, `run-results.json` has `status: "completed"` and a non-empty transcript, and the Markdown export contains the sentenza (`DISPOSITIVO` section).
- API proof: `api-health.json` `status: ok`, `api-cases.json` lists the case, `api-noauth-status.txt` is `401`.
- Report an unreachable path with the attempted command and the unmet precondition. Never report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file uses exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <tool>`, `Gotchas`. Implementation details stay out of the map; only user paths, stable handles, commands, and observable proof go in.

## Features

- [Case & dossier](./case-dossier.md): create a case, upload a text document, draft a local dossier, finalize.
- [Run simulation](./run-simulation.md): the full path to a completed, persisted, labelled simulation run and its export.
- [Insights & export](./insights-export.md): regenerate and export multi-run insights from completed runs.
- [Local API](./local-api.md): `lc serve` health, bearer-token auth, and the no-token rejection.
