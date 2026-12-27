# Strict v2 resume reservation

`reserveStrictV2ResumeCap` in `strict-v2-reservation.ts` reserves the full cost cap of an interrupted run again. It only does the accounting. It does not permit a resume.

**Status:** used only by the experimental admission code (`strict-v2-admission-budget.ts`). No public launch or resume calls it. A normal launch reserves its cap in the launch transaction; see [the launch note](../services/strict-v2-launch-blockers.md).

## What it does

It must run inside a transaction opened by `strictV2Write`.

```mermaid
flowchart TB
  A[Approved cap] --> B{Same cap in the run and in its strict root?}
  B -->|no| X[Refuse, no change]
  B -->|yes| C{Run status}
  C -->|errored| D{Running caps + this cap within the budget?}
  D -->|no| X
  D -->|yes| E[Set the run to running]
  C -->|"running, kept on purpose"| F[Keep the reservation, add nothing]
  C -->|anything else| X
```

- The budget counts the full caps of running root runs, not their recorded spend.
- A running root that the caller explicitly retains is counted once. Its reservation is never released here.
- If a later step in the same transaction fails, the change is rolled back.

## What it does not do

It does not create an attempt, change the worker's ownership, validate the history, authenticate a decision or start a worker.

A production resume would also need to:

- read the global budget inside the same transaction, because the environment can set a lower limit for one process;
- validate the stored history, the preview and the approval independently;
- prove that the previous worker is fenced, and bind the new generation to a verified worker;
- write the attempt, ownership, journal, receipt and reservation together, before any request is sent;
- keep the reservation through an uncertain startup, drain or recovery, and release it only after settlement.

The cap is an estimate, not a limit on provider charges. Arbitrary SQL and older versions of the app can bypass the check.
