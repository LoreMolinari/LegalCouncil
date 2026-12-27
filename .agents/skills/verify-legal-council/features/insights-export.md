# Insights & export

From the completed runs of a case, regenerate the aggregated insights (strengths, weaknesses, actionable points) and export them as structured JSON. The insight content is Italian and derives from stored `run_outcomes` labels plus, for `not_applicable`, the stored `dispositivo` text.

## Sub-features

- `regenerate-insights`: rebuild a case's aggregated insights from its completed runs.
- `export-insights-json`: write the insights to a JSON file.

## How to get to it (user POV)

- CLI: `lc insights show <case> --regenerate`, `lc insights export <case> json --output <file>`.
- API (GUI): `POST /cases/:caseId/insights` (generate), `GET /cases/:caseId/insights` (read), also reflected in `GET /cases/:caseId` views.

## Driving it with the CLI (`verify.sh --feature insights-export`)

Preconditions: a finalized case with a **completed** run (the `case-dossier` and `run-simulation` steps run first inside the feature), mock up.

- Regenerate from the completed runs:
  `$NODE dist/cli/index.js insights show verify-case --regenerate`
  Evidence: `insights.txt`; expect `Insights regenerated for case verify-case (1 completed runs)` then an `Insights — Case verify-case` block with `STRENGTHS:` / `WEAKNESSES:` / `ACTIONABLE POINTS:` sections.
- Export as JSON:
  `$NODE dist/cli/index.js insights export verify-case json --output "$EVIDENCE/insights.json"`
  Evidence: `insights.json`; expect a parseable JSON object (the `STRENGTHS` names appear as structured items), size in the low KB, and `"runs"`/run count matching 1 completed run.

Side-effect proof: `insights show --regenerate` overwrites the stored insights row; re-running without `--regenerate` returns the same stored content. The API returns 404 for a case with no insights until generated.

## Gotchas

- Regeneration needs at least one **completed** run with a simulated outcome to analyze; otherwise it refuses with `precondition_failed` (the stored insights are deleted first, so a later GET answers 404).
- The insight labels come from the stored normalized outcome (`favourable`/`partial`/`unfavourable`) plus the `dispositivo` text for `not_applicable`. With the canned favourable mock output, expect a correspondingly favourable `STRENGTHS` set.
- `export ... json` prints structured arrays, not a JSON string of strings. Parse and read the array shape instead of string-matching the whole file.
- The insights language is Italian regardless of the session language (the former `language` field had no effect and was removed).
