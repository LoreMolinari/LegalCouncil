---
name: verify-budget-invariant
description: "Model-check Legal Council's global budget reservation and execution lease. Use when changing launch or resume, sumRunningCaps, run status or cap storage, completion or recovery, owner liveness, or the SQLite transaction boundary."
---

# Verify the global budget invariant

Use this check when a change affects reservation or the execution lease. Resume is currently disabled in the application; `BudgetDisabled` models that restriction. The other models explore a possible same-ID resume and conservative recovery protocol, not an enabled implementation. Compare each model with the implementation before relying on it.

## Promise and harm

The sum of full caps of running top-level runs stays within `global_budget_usd`. A pending run launches once. Resume is disabled today; the enabled-resume model explores an errored run reserving its **entire stored cap** in a fresh atomic check-and-reserve. Each attempt is reserved at most once, and at most one worker for that ID executes. A budget-exceeded retry is refused without changing status or the reservation. A dead owner may be recovered; a stale heartbeat alone must never release a live owner's reservation.

Without atomicity, concurrent reservations can exceed the budget. Without the status guard, one attempt can launch twice while SQL still counts one parent cap. Without conservative recovery or fencing, a live worker can keep spending after its reservation is released and a retry can start a second worker.

## Check code correspondence

Before running the model, inspect these seams and update the model when the contract changes:

| Model | Code to inspect |
|---|---|
| Initial launch requires pending; resume is disabled | `legal-council/src/services/run-launch.ts` (`validateLaunch` and `launchRun`), `legal-council/src/services/run-spawn.ts` (strict-v2 worker startup), `legal-council/src/services/legacy-run-launch.ts` (`reserveAndCreateChildren` for the legacy in-process seam), and `legal-council/src/services/run-resume.ts` (rejects all resumes). The other models explore a hypothetical errored-root resume with the unchanged full cap. |
| Status check, `sumRunningCaps`, budget check and reservation are one immediate transaction | `legal-council/src/services/legacy-run-launch.ts` (`reserveAndCreateChildren`), `legal-council/src/db/runs.ts` (`sumRunningCaps` and `setOwnerAndCap`), and the strict-v2 reservation path in `legal-council/src/db/`. Only running root caps are summed. Check that over-budget rejection maps to `budget_exceeded` (HTTP 409). |
| Error or completion releases the cap only when the old execution has stopped | `run-finish.ts`, `run-spawn.ts`, and their database writes. Check the full worker lifecycle: a status update alone is not a fence. |
| Recovery releases only a provably dead owner; a live or unknown owner retains its cap, even with a stale heartbeat | `run-recovery.ts`: `recoverOrphanedRuns`; `src/db/process-liveness.ts`: `ownerPidIsProvablyDead`; `src/db/run-recovery.ts`: candidate query and conditional `markOrphaned`. Inspect PID-liveness error handling, races, PID reuse, and all other status writers. |

The model assumes a **live-worker execution lease**: an ordinary failure or completion ends the old worker before release; a dead owner has no executing worker; a new reservation and worker start are abstracted as one step. Recovery checks that the owner is dead before changing status. This assumption is essential: there is no modeled fencing token that prevents an old worker from continuing. Conservative PID recovery alone does not prove the assumption for every other status transition. The model assumes an accurate liveness oracle; inspect whether the code treats unexpected PID-check errors as dead. Unknown or reused PIDs can delay recovery, which the model does not address.

## Run all checks

From the repository root:

```bash
.agents/skills/verify-budget-invariant/scripts/check.sh
```

Exit 0 means all expected results occurred. Optional selectors: `fixed`, `broken`, `duplicate`, `stale`, or `witness`. The script checks the pinned TLC jar checksum; with no installed tools it uses mise to install TLC and Java. Alternatively set `TLA2TOOLS` and `JAVA`. Each config's TLC output is `<config>.out` in a new private folder, printed on the last line.

- `BudgetDisabled`: the budget and lease invariants hold with resume disabled, under the same live-worker lease assumptions.
- `BudgetFixed`: budget, running-cap consistency, status/cap consistency, per-attempt reservation, live-worker reservation and at-most-one-worker invariants **hold** for the hypothetical enabled protocol.
- `BudgetBroken` and `BudgetBrokenResume`: split check/reserve **violates** the budget, including after a resume.
- `BudgetNoPendingGuard` and `BudgetDuplicateResume`: a second reservation while running **violates** the per-attempt rule, including on a resumed attempt, even though the SQL-style sum remains consistent. A witness-only bound permits at most two reservations per attempt.
- `BudgetStaleRecovery` and `BudgetStaleDoubleWorker`: recovering a live but stale owner **violates** the worker lease, then permits two workers on resume. The control bounds the faulty recovery to one live worker to keep its graph finite.
- `BudgetRetryWitness`, `BudgetRepeatWitness`, `BudgetRecoveryWitness`, and `BudgetRejectWitness`: the intentionally false `Never...` invariants **fail**. They witness a retry, two retries of the same ID, recovery of a dead owner, and an over-budget retry refusal. They are reachability goals, not bugs.

Interpret every result against the state chart of the model. Work from copies of the models and configs in a scratch directory; map the states and transitions, render the chart, then review each trace against it. Keep the full three-ID TLC checks above even if a smaller chart configuration is needed for legibility. For negative controls, report their numbered shortest paths as deliberate model defects, not reproduced application bugs. For a code model, replay the relevant path through real entry points in isolated tests and identify any unverified assumptions. Never access a user's database for verification.

## Scope

The exhaustive TLC configuration uses budget 10, three run IDs, and cap choices 5 and 9. The graph supports repeated error/resume cycles without a retry bound; `retried` and `retriedTwice` are saturating witness flags. `attemptReservations` is a ghost count for the current attempt: it starts at one on each successful resume and the duplicate control increments it within that same attempt. It is not the number of launches over the ID's lifetime. `liveWorkers` is a ghost count, not a persisted fence. The initial zero cap for pending IDs abstracts away their stored setup; an initial launch chooses the cap, which every retry retains. `rejectedResume` records an observed rejection; invalid-status responses and initial-launch rejection responses are not modeled explicitly.

TLC checks a finite abstraction, not SQLite isolation, PID detection, provider charges, spawn/finish timing, child accounting, replay validity, crash timing, API error mapping, or actual process behavior. Caps are estimates. The model derives `reserved` from the same running-cap sum as the query; it does not independently verify the SQL implementation. Passing does not prove the code implements the lease or all entry points. If source and model disagree, report the mismatch and resolve it rather than weakening an invariant.

## Maintenance record

2026-11-07: resume is disabled until durable snapshots, checkpoints and a fenced worker lifecycle are implemented. `BudgetDisabled` models this restriction; the enabled-resume models remain hypothetical. Recovery retains live and unknown owners regardless of heartbeat. The model does not prove the worker lease or SQLite/process behavior; inspect the actual code on every change.
