# Strict v2 settlement

Settlement ends a run and releases its budget reservation. A run that cannot settle can be [released by the user](../services/strict-v2-launch-blockers.md#releasing-a-stuck-run); it can never settle after that. This note describes the functions in `strict-v2-root-settlement.ts` and their limits.

**Status:** the launch supervisors settle every configured launch through these functions. A separate settlement format with per-generation prices exists, but only tests use it.

## Functions

| Function | Used for | Notes |
| --- | --- | --- |
| `settleStrictV2OfflineMock` | Mock launches | The mock worker's supervisor calls it |
| `settleStrictV2ConfiguredDirect` | OpenAI and Anthropic | Needs the credential scope and a cost bound for each call |
| `settleStrictV2ConfiguredProxy` | LiteLLM | As above, but the recorded figure per call is an estimate, not an upper bound |
| `settleStrictV2Root` | Nothing | Always refuses. It guards against settlement without evidence |
| `readVerifiedStrictV2FinalSettlement` | Checking a stored receipt | Read-only |

## From exit to receipt

```mermaid
flowchart TB
  A[Worker exits] --> B{Clean exit of the exact child?}
  B -->|no| R[Keep the reservation]
  B -->|yes| C[Take the execution claim, open one immediate transaction]
  C --> D{Worker PID dead, schema valid, drain published, lease matches?}
  D -->|no| R
  D -->|yes| E{Full history replays?}
  E -->|no| R
  E -->|yes| F{Every sub-run finished?}
  F -->|yes| G[Store the receipt, publish the final status, release the reservation]
  F -->|"no, configured provider"| R
  F -->|"no, mock"| H[Record the interruption, mark the run errored, release the reservation]
```

- The supervisor consumes a single-use exit authorization with `useStrictV2ExitAuthorization`. It exists only in memory, so it is lost if the supervisor stops.
- The root status is `stopped_at_cap` if any sub-run reached the cap, otherwise `stopped` if any was stopped, otherwise `completed`.
- If any check fails, the transaction rolls back and the reservation stays.
- Calling settlement twice does not return the first receipt. Read the receipt instead.

## Requirements for callers

The database functions cannot check these points themselves:

- The caller supervised the exact worker and saw it exit.
- Every provider request came from that worker and has ended.
- The replay functions are the engine's own: `replayStrictV2Generations` and `verifyStrictV2GenerationHistory` from `engine/strict-validator-v2-generations.ts`.
- The connection is file-backed, prepared with `prepareStrictV2Writer`, and uses a durable journal mode.

## Final receipts

Migration 12 added append-only receipts. A receipt binds the canonical history, the owner's lease, the revision, the cap, the statuses and the time. Runs that ended before the migration have no receipt.

`readVerifiedStrictV2FinalSettlement(db, rootId, generations, validate)` checks a receipt in one read snapshot. It refuses to run inside another transaction, rebuilds the state before settlement in memory, and replays the full history. Pass `verifyStrictV2FinalSettlement` from `engine/strict-validator-v2-settlement.ts` as `validate`. A missing receipt is an error.

## Experimental priced receipts

`insertExperimentalStrictV2PricedSettlement` and `readExperimentalStrictV2PricedSettlement` handle a second receipt version that also binds price evidence for each generation. The normal readers reject this version. It refuses price dates from older histories that were not recorded in the journal. No public path uses it.

## Limits

- `spendUsd` is the validated sum of recorded costs. It is an estimate, not an invoice.
- The credential scope is a binding. It does not prove which provider account was charged.
- A digest is not a signature. It does not prove that the worker exited or that nothing else sent requests.
- If the price catalogue no longer contains the recorded prices, the replay fails and the reservation stays.
- Arbitrary SQL, older versions of the app, PID reuse, replaced files and storage faults beyond SQLite's guarantees are not covered.
