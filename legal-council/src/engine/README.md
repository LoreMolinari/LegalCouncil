# Simulation engine

Core simulation engine for Legal Council, the mock-trial simulator for Italian court proceedings.

## Architecture

```mermaid
flowchart TB
  D["Procedure definitions"] --> M["State machine: phases, turns, conditions"]
  A["Axis derivation: dossier to variation axes"] --> T["Turn resolution: prompt and schema"]
  W["Strict v2 worker (every production run)"] --> M
  M --> T
  T --> H["Strict HTTP transport, or offline mock"]
  H --> P["OpenAI, Anthropic or a LiteLLM proxy"]
  W --> S["Strict worker writes: acts, costs, checkpoints"]
  S --> DB[("SQLite")]
  L["Legacy orchestrator (engine tests only)"] -.-> M
  L -.-> C["ChatCompletionClient, transcript writer"]
```

The strict worker is `strict-worker.ts`. Its supervisor and HTTP transport live in `../services/`; see [how a launch works](../services/strict-v2-launch-blockers.md).

## Components

### State machine (`state-machine.ts`)

- Walks through procedure definition phases and turns
- Evaluates `when` conditions against simulation profile
- Tracks turn results and phase summaries
- Transitions: `pending` to `running` to `completed | stopped_at_cap | stopped | errored`

### Turn resolution (`turn-resolution.ts`)

- Builds prompts with stable content first so the provider can cache them
- Selects the agent role and labels its tier (judge = Tier 1, counsel and prosecutor = Tier 2); every call uses the model chosen in settings
- Calls the AI provider and returns the act content
- `OpenAICompatibleAgentProvider` sends streamed requests for the legacy in-process runner. The production worker uses the strict HTTP transport.

### Transcript writer (`transcript-writer.ts`)

- Legacy append-only recording of trial acts, used by the internal in-process runner and its engine tests.
- Uses the `LegacyRunStore` contract (`src/types/run-store.ts`); `src/db/run-store.ts` is its database adapter. The store assigns sequence numbers.
- Tracks costs and checks the legacy runner's cap.

Production supervised strict-v2 workers persist through `StrictWorkerWrites` in
`src/types/strict-worker-contract.ts`, which `src/db/strict-v2-worker-writes.ts` implements.
The experimental strict `RunStore` adapter is not the production launch path and does not
authorize admission or settlement.

### Legacy run orchestrator (`run-orchestrator.ts`)

This in-process runner is not used by production `startLaunch`; production runs use supervised
strict-v2 workers. Engine tests still reach the legacy runner through an internal service. It
does not authorize production settlement.

- Parallel execution of N runs with concurrency limit
- Shared cost budget across all runs
- Graceful stop at cost cap (finishes the current actor), and `stopGracefully()` for a user stop
- `RunOrchestratorConfig.resume` is disabled, and `run()` rejects before loading inputs or calling a provider. Historical transcripts cannot establish the original immutable inputs or hidden actor progress, so the runner must never replay them as a substitute for snapshots and versioned checkpoints.
- Strict resumption also requires fenced, drained worker attempts, atomic actor/cost and terminal checkpoints, provider-call uncertainty handling, and preview-bound approval and idempotency. The code guarantees none of these today, and interrupted calls may have incurred unrecorded charges.

### Axis derivation (`axis-derivation.ts`)

- Heuristic analysis of dossier facts/issues/timeline
- Produces three variation axes: judge temperament, opposing strategy, procedural framing
- Each axis includes a prompt fragment for the AI agents

### Cost estimation (`cost-estimation.ts`)

- Pre-run cost estimation based on procedure phases
- Token budget per turn type
- Length multiplier (concise/standard/detailed)

### Procedure loader (`procedure-loader.ts`)

- Loads procedure definitions from YAML/JSON files
- Reads the bundled directory. It does not load procedure files from your home directory.
- Parses YAML with `js-yaml` (multi-document files supported)

### Chat completion client (`chat-completion.ts`)

- AI drafting and the legacy runner use `ChatCompletionClient` for the OpenAI chat-completions format.
- Request body, timeout, error excerpt, empty-completion check, token usage
- The error for an empty completion names the cause when the endpoint reports it (output limit reached, tokens spent on hidden reasoning) and how to fix it
- `extraBody` adds endpoint-specific fields last.
- For streaming requests, the client assembles the response from SSE events. It rejects a stream that ends early.
- Cost per call from the `x-litellm-response-cost` header when present, otherwise `calculateCallCost`
- `ChatCompletionError`: typed failure with the endpoint label and the HTTP status

### Shared redaction (`../core/redact.ts`)

- `redactForStorage`: removes home paths and key-shaped strings, replaces storage errors, bounds the length of stored error text
- `redactError`: copies an error and its causes without keys, to keep as the `cause` of another error

### In-memory run store (`tests/helpers/in-memory-store.ts`)

- Array-backed implementation of `LegacyRunStore` for legacy engine tests. It lives in tests, not in the engine.

### Providers (`providers/`)

- `models.ts`: model catalogue and prices (`capabilityTable`)
- `cost.ts`: per-call cost (`calculateCallCost`)
- `keychain.ts`: the `KeyStore` seam for provider keys, with `KeychainError`
- `types.ts`: shared provider types, including the `AgentProvider` interface
- See [provider implementation notes](./providers/README.md).

### Internal entry point (`index.ts`)

- An in-repository barrel used by engine tests. It is not a package subpath; the package exports only `.`.

## Types

See `../types/engine.ts` for all type definitions.

## Testing

```bash
npm test
```
