# Strict v2 resume: internal experiments and what blocks it

Legal Council cannot resume an interrupted run. The API, the CLI and the web interface have no resume action. This note is for contributors who work on the internal modules.

**Status:** `refuseResume` rejects every resume, and `computeResumePreview` reports every run as ineligible. The modules below run only in tests.

## What exists internally

| Module | Purpose |
| --- | --- |
| `strict-v2-resume-integration.ts` | Offline mock experiment: `previewExperimentalMockResume`, `startExperimentalMockResume`, `closeExperimentalMockResumeRequest` |
| `strict-v2-configured-resume-supervisor.ts` | The same idea for a configured provider. It checks credentials, settings, prices, the procedure and the generation again before admission |
| `resume-service.ts` | Diagnostic history reader and refusal records |
| `../db/strict-v2-admission.ts` | The admission transaction, which uses [the resume reservation](../db/strict-v2-reservation.md) |

## How the experiment works

```mermaid
flowchart TB
  A[Run stopped at a clean checkpoint] --> B[Preview: replay the history, return a token]
  B --> C[Record a startup intent with a one-time value]
  C --> D[Start a child process]
  D --> E{Child checks the token, settings, procedure and budget again}
  E -->|valid| F[Reserve the full cap and add a generation]
  E -->|stale or over budget| G[Record a refusal]
  F --> H[Continue without repeating successful calls]
  D -->|no answer| I[Outcome unknown: the intent stays]
```

- A preview is not permission to resume. The child checks everything again inside its own transaction.
- The startup intent is stored before the child starts. It survives a parent crash and blocks other requests for that run until the exact request is reconciled.
- If the parent receives no valid answer, the outcome is unknown. The caller must keep the exact request. A missing decision does not prove that a new attempt is safe.
- An existing decision is returned as unverified evidence. It never starts another worker.
- `closeExperimentalMockResumeRequest` records a lasting refusal if the request has not been admitted. A verified refusal of the exact request clears the block; an accepted or unverified decision does not.
- The mock experiment keeps its reservation unless the caller opts in to settlement. Settlement has the same requirements as a normal launch.

Accepted admissions carry a provenance record since migration 14, and refusals since migration 13. The records tell cooperating writers apart. They do not authenticate an approval, and older decisions without a record stay unverified.

## What blocks public resume

- Authenticated proof that an accepted decision came from a real approval.
- A public way to reconcile requests that are still in progress.
- Ownership and crash fencing that do not depend on cooperating processes.
- Safe settlement and recovery after an uncertain call.
- Verified provider credentials, prices and limits on remote charges.

The startup intent does not stop older versions of the app, arbitrary SQL, a replaced database or remote provider activity. After a crash, an intent can remain until its exact request is reconciled.

Do not connect these modules to a public route without a separate design for ownership, recovery and settlement.
