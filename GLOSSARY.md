# Legal Council

Legal Council simulates an Italian legal case and aggregates the runs into insights. Each run follows the procedure turn by turn and ends in a simulated sentenza. This is the shared vocabulary for the outcome model and the run operations around it.

## Outcome vocabulary

**NormalizedOutcome**:
The four labels that `run_outcomes.normalized_outcome` stores: `favourable`, `partial`, `unfavourable`, and `not_applicable` for a sentenza without a recognised outcome. The stored label is oriented to the claim or accusation, because a strict run's snapshot does not carry the case role. Readers derive the label for the user's side with `outcomeForRole`. `RunOutcomeLabel` is another name for the same type. Both are defined in `legal-council/src/types/domain.ts`.

**ClassifiedOutcome**:
The three values the classifier can assign to a dispositivo: `favourable`, `partial`, `unfavourable`. It is `NormalizedOutcome` without `not_applicable`.

**RunOutcomeRecord**:
One completed run's outcome data as the insights aggregation consumes it: normalized value, dispositivo text, sentenza sections, run cost, axes snapshot. It is package-internal. It was formerly the `NormalizedOutcome` in `core/insights`, whose name collided with the public type.

## Spelling

**Canonical spelling**:
British spelling, `favourable` and `unfavourable` (and `partial`). The stored labels and the procedure definitions use it. A 2026-10 fix re-spelled the definitions and updated the code to match.
_Avoid_: favorable, unfavorable

## Run operations

**Priming**:
Copying a provider's key from the OS keychain into the process environment before use (`loadProviderKeysIntoEnvironment`). The run coordinator primes the run provider's keys on launch, from the same settings reading it builds the model from.

## Room

**Sub-run**:
One of the `n_runs` independent simulations of a parent run, stored as the run row `<run>-<n>` with `parent_run_id` set. A transcript entry's `run_id` names its sub-run, and `sequence` is ordered only within it. Sub-runs are never merged into one proceeding.
_Avoid_: round, trial

**Seat**:
A simulated procedural role at the table: the stored actor string of a transcript entry, with the role kind and optionality its procedure gives it (`kind: 'unknown'` when the procedure does not define it). A seat is a read-time projection of procedure metadata plus observed actor participation (`RunView.seats`, `TranscriptEntry.seat`), never stored state and never a verified person.
_Avoid_: participant, player

**Courtroom table**:
The GUI view of exactly one sub-run of a parent run, with each seat in place and acts grouped by observed phase. It shows recorded acts only. It highlights the latest recorded speaker but never labels them as currently speaking.

**Room**:
A live view of one existing parent run, through either the courtroom table (GUI) or `lc room` (terminal). Both read the same stored transcript through the local API. A room has no record of its own. Opening one persists, launches, and stops nothing unless the user explicitly asks.
