# Run simulation

Drive a full simulation run to a persisted, labelled outcome: create a run from a finalized dossier, launch it against the (local mock) AI provider, watch it complete, then read back status, the structured transcript/outcome, and a Markdown sentenza export. This is the app's core path.

## Sub-features

- `create-run`: create a run configuration from a finalized case and the `civil_ordinary` procedure.
- `launch-run`: execute the simulation through the real engine/state machine against the provider boundary.
- `read-status`: confirm the run reached `completed`.
- `read-results`: read the structured transcript and normalized outcome.
- `export-md`: export the sentenza as Markdown proof.

## How to get to it (user POV)

- CLI: `lc runs create`, `lc runs launch`, `lc runs status`, `lc runs results`, `lc runs export`.
- API (GUI): `POST /cases/:caseId/runs`, `POST /runs/:runId/launch`, `GET /cases/:caseId/runs`, `GET /runs/:runId/results`, `GET /runs/:runId/export`.

## Driving it with the CLI (`verify.sh --feature run-simulation`)

Preconditions: a finalized case exists (the `case-dossier` steps run first inside the feature), the mock provider is up at `litellm_base_url`, `default_model lc-mock-model`, `global_budget_usd 100`.

- Create a single-run configuration:
  `$NODE dist/cli/index.js runs create verify-case civil_ordinary --n-runs 1 --yes`
  Grep out the id (`run-[0-9a-f-]+`); expect a per-run cost line and `Run created:`.
- Launch it (real run, chat-completions against the mock):
  `$NODE dist/cli/index.js runs launch "$RUN" --yes`
  Evidence: `run-launch.txt`; expect a line `...-1: favourable — Il tribunale accoglie la domanda ...` and `Run ... completed. Estimated total spend: $...`. The `favourable` label and the ruling text are the mock's canned content, so a change there means the run path changed. The spend follows the price table and the prompt sizes, so do not compare it with a fixed amount.
- Confirm completion:
  `$NODE dist/cli/index.js runs status "$RUN"`
  Evidence: `run-status.txt`; expect `Status: completed`.
- Read structured results:
  `$NODE dist/cli/index.js runs results "$RUN" --json`
  Evidence: `run-results.json`; expect `"status": "completed"` and a non-empty `transcript` (23 entries on the proven run), with `is_ai_generated: true` entries.
- Export the sentenza:
  `$NODE dist/cli/index.js runs export "$RUN" md --output "$EVIDENCE/run-export.md"`
  Evidence: `run-export.md`; expect a `# Run ...` header, a `## Transcript`, and the sentenza with a `DISPOSITIVO` section.

Side-effect proof (persisted rows behind the visible output): the run's `run_outcomes`, `transcripts`, and `cost_events` rows exist in the temp DB; this is what `runs status` and `results` read from. The `spend_usd` on the status view equals the price-table estimate of the mock's reported tokens.

## Gotchas

- The run only starts when the dossier is finalized. An unfinalized case produces a `precondition_failed` refusal before anything is written.
- The provider must be set before launch (`No model is selected...` otherwise). The mock sends a small `x-litellm-response-cost`; the run records the higher of that cost and the catalogue estimate, so the total is the estimate.
- The mock must be up and answering `POST /chat/completions` before launch. A run stuck `pending` after launch means the mock never answered.
- `runs launch` refuses a run that is not `pending` (for example, an `errored` run from a failed attempt). Create a fresh run for a clean retry.
- Sub-run ids (`<run>-<n>`) are internal; the transcript table references them, so a completed parent always has child rows.
