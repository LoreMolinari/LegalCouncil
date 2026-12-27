# Strict v2 launches: how they work and what they do not prove

Every production launch runs in a supervised child process called a strict v2 worker. This note describes that path, the assumptions it relies on, and the work that remains.

**Status:** configured `mock`, `openai`, `anthropic` and `litellm` launches use this path. `startLaunch` refuses a provider override before any side effect, and never falls back to the legacy in-process runner. Resume is disabled; see [the resume note](./strict-v2-resume-blockers.md).

## One launch, step by step

```mermaid
sequenceDiagram
  participant S as Supervisor (server or CLI)
  participant W as Worker process
  participant DB as SQLite
  participant P as AI provider
  S->>S: Validate the run, freeze the snapshot and prices
  S->>W: Start with one provider key, then challenge
  W-->>S: Handshake with process identity
  W->>DB: Take the execution claim of this run
  W->>DB: One transaction: check the budget, reserve the full cap, store snapshot and checkpoints
  W-->>S: Accepted, or refused for budget
  loop Each act
    W->>DB: Record the request digest and its cost bound
    W->>P: Send the request
    P-->>W: Answer and token usage
    W->>DB: Record the act, the cost and a checkpoint
  end
  W->>DB: Close the transport and publish the drain
  W-->>S: Clean exit
  S->>DB: Replay the full history, then settle and release the reservation
```

The mock provider follows the same steps without a network call.

| Step | Code |
| --- | --- |
| Validate and route | `startLaunch` in `run-launch.ts`, then `run-spawn.ts` |
| Prepare the snapshot | `strict-v2-launch-preparation.ts` (mock), `strict-v2-configured-preparation.ts` |
| Supervise | `strict-v2-supervisor.ts` (mock), `strict-v2-configured-supervisor.ts` |
| Run in the child | `strict-v2-supervised-child.ts` and the two `strict-v2-owned-*-lifecycle.ts` files |
| Settle | `../db/strict-v2-root-settlement.ts`; see [the settlement note](../db/strict-v2-settlement.md) |

## When the reservation is released

A reservation is released only by settlement. Settlement needs all of these: an accepted startup, the clean exit of that exact child, a published drain, a dead worker PID, and a successful replay of the whole history.

| What happened | Result |
| --- | --- |
| The run completed, was stopped, or reached its cap | Settled. The reservation is released |
| The next request would exceed the remaining cap | Nothing is sent. The run settles as `stopped_at_cap` |
| A request cannot be priced | Nothing is sent. The run settles as `stopped`, with a fixed reason |
| The budget check failed at startup | Refused as `budget_exceeded`. Nothing was reserved |
| The startup answer was missing or invalid | Unknown. Any committed reservation stays |
| A call was sent and its result or cost is uncertain | The reservation stays |
| The worker or the supervisor died during the run | The reservation stays. Recovery can fence the attempt, but the run remains `running` |

No command releases a retained reservation. This is deliberate: the provider may still have charged for the call.

## What limits each call

- The worker records the request body's digest, its length and a cost bound before it sends the request. The store requires that bound for configured providers.
- The input part of the bound is the prompt's UTF-8 length times one token per byte, plus 100 framing tokens. The output part is the full output limit.
- A direct provider's answer is rejected when it reports more tokens or a higher cost than the bound. For a LiteLLM proxy the figure is an estimate, not an upper bound.
- An answer with missing usage, a tool call, a refusal, or a cut-off text is not published. The call is recorded as uncertain, with any reported cost as a lower bound.

## Assumptions and limits

- **Ownership is cooperative.** A SQLite sidecar lock excludes other cooperating workers for the same run. It does not stop arbitrary SQL, older versions of the app, or replacement of the database or sidecar file. The database must be a file with exactly one hard link.
- **Process identity is not an operating system token.** The exit proof is held in the supervisor's memory and is lost if the supervisor stops. A reused PID can delay recovery.
- **The check and the send are not atomic.** The worker checks its claim and lease before each request, but a change can still happen between the check and the send.
- **A local drain is not remote cancellation.** It proves that the worker stopped sending. It does not prove that the provider stopped working or charging.
- **SQLite protects only the database.** The environment, the keychain, the price catalogue and the procedure files can change outside the transaction. The worker checks them again before it reserves.
- **Costs are estimates.** They rely on the frozen prices and the token counts the provider reports. Proxy routing, retries and unreported charges are outside local control.

## Work that remains

- Durable proof of worker exit, so that a supervisor restart does not strand a reservation.
- A safe way to resolve uncertain calls and release their reservations.
- An ownership fence that does not depend on cooperating processes.
- Independent checks of provider billing.

The file-backed crash and multiprocess tests in `tests/integration/strict-v2-*.test.ts` cover reservation, dispatch, publication, drain, settlement and budget races. They support the behaviour above. They do not remove the assumptions.
