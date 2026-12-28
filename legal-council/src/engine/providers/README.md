# Legal Council AI provider layer

This directory defines the model catalogue, pricing helpers, provider types, and keychain adapter. For user settings, see [provider setup](../../../docs/providers.md); for the verified model-price audit, see [model-pricing-audit.md](../../../docs/model-pricing-audit.md).

## Modules

| File          | Responsibility                                                                                                                                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models.ts`   | `capabilityTable` and `findModelEntry`: the model catalogue, tiers, per-million-token prices with required first-party provenance, and per-model run request defaults (`runRequest`: output budget, extra body fields).                      |
| `cost.ts`     | `calculateCallCost`: unrounded catalog arithmetic over dated context bands and normalized usage; `createEstimatedUsage` builds heuristic usage estimates. `services/run-launch.ts` coordinates run caps; global budget policy is in the run and strict-v2 service modules. |
| `keychain.ts` | The `KeyStore` seam, its default on the OS keychain (`osKeychainStore`, `getKeyStore`, `setKeyStore`) and `KeychainError`. Nothing but `services/credentials.ts` calls it.                                                                         |
| `types.ts`    | Shared types, including the `AgentProvider` interface the run path calls.                                                                                                                                                                    |

## Call path

The supervised strict-v2 worker sends provider requests through the strict HTTP transport in `src/services/`. Configured runs use non-streaming requests. The legacy in-process runner uses `OpenAICompatibleAgentProvider` and can stream through `ChatCompletionClient`. AI drafting uses `ChatCompletionClient` with the configured provider endpoint.

### Offline mock fault injection

The offline `MockAgentProvider` reads `LC_MOCK_FAIL_AT` when it is created. Set it to a
canonical positive decimal integer, such as `LC_MOCK_FAIL_AT=2`, to fail exactly that
1-based provider call. The count is per provider instance, counts attempted actor calls
(not necessarily procedure turns), and includes failures. Unset or invalid values disable
injection; a new provider starts its count at one. Calls before and after the selected call
retain their normal deterministic, zero-cost behavior and never use the network.

Configured strict-v2 mock launches also support this test-only control. The supervised child
counts calls across the launch, after dispatch is committed; the value must be a canonical
positive safe integer, otherwise launch is refused before reservation. An injected failure is
recorded as uncertain and retains the reservation, not a clean resumable boundary.

For isolated tests, `LC_MOCK_INTERRUPT_AFTER_TURN` accepts a canonical positive safe integer
and interrupts after that many completed turns at a clean checkpoint. The supervised mock
worker drains and exits before settlement; this does not make an interrupted provider call
safe to resume. Unset the variable before continuing a run.

`LC_MOCK_TEST_GATE` may name an absolute, normalized path of at most 4096 characters. The
strict mock waits after dispatching its second call until that path exists, for at most
120 seconds. Use a private test directory, because the gate only checks path existence and does not
authenticate its creator. A timeout, filesystem error, stop, or shutdown during the wait
leaves the call uncertain and the reservation held. If failure and gate both select call two,
the failure happens first. Unset the variables to disable them; strict launches reject empty or
invalid values. These controls only affect the supervised offline mock launch,
not its default isolated transport or real-provider transports. Production resume remains
disabled. `npm run demo` and the first-run smoke script clear both variables.

Direct Anthropic calls use Anthropic's OpenAI SDK compatibility layer, not the native Messages
API. It accepts bearer authentication, `/v1/chat/completions`, streaming and usage, but Anthropic
describes it as primarily for evaluation rather than a production-ready long-term integration.
Drafting omits `response_format` because Anthropic rejects `json_object`; the prompt requests
JSON and the extraction pipeline validates it. The experimental strict transport rejects
Anthropic sampling overrides rather than silently accepting ignored or model-incompatible fields.
Keys not scoped to a workspace require an `anthropic-workspace-id` header, which this client does
not currently configure. See Anthropic's official OpenAI SDK compatibility documentation:
https://platform.claude.com/docs/en/cli-sdks-libraries/libraries/openai-sdk.

The experimental strict direct-provider transport requires the response's model ID to match
the frozen pricing policy exactly. Missing IDs, aliases resolved to a different ID, and model
mismatches fail closed after dispatch while retaining any reported cost as a lower bound.
The returned ID is provider-reported evidence, not proof of the model actually billed or used.

In `ChatCompletionClient` (AI drafting and the legacy runner), cost per call uses a valid `x-litellm-response-cost` header when present, otherwise `calculateCallCost` at the date captured when the request starts. A production run instead records the higher of the reported cost and the frozen catalogue estimate (`src/services/strict-http-response.ts`). Unknown ids (after route-prefix stripping) use maximum per-token-class rates across the catalog; exact local Ollama entries remain zero. The adapter accepts provider usage only as non-negative integer prompt/completion counts plus the documented OpenAI-compatible `prompt_tokens_details.cached_tokens` subset. This adapter cannot establish native Anthropic/Gemini cache writes or storage duration, so it never invents them; the calculator supports explicit normalized facts. Missing usage is marked `estimate`, based on request text and configured output limit, not treated as free. Catalog costs retain full precision.

## Keys

Provider keys live in the OS keychain (service `legal-council`, one account per provider family).
`src/services/credentials.ts` is the only caller of the `KeyStore`. Tests inject an in-memory store
with `setKeyStore`. SQLite stores only a hash and a label.

A missing key reads as `undefined` and deletes as a no-op. When the keychain reports a failure (a locked,
denied or unreachable keychain), the store throws `KeychainError`, which carries the provider and the
keychain's error as its cause. When the native module (`@napi-rs/keyring`) cannot be loaded at all, `get` returns `undefined`, `set`
throws `KeychainError` and `delete` does nothing. `credentials.ts` turns `KeychainError` into an
actionable precondition error (409 in the API).

## Data residency

The catalogue does not record where a model is hosted. A LiteLLM proxy cannot guarantee where the
underlying model runs either. Check residency with the provider.

## Tests

- `tests/engine/chat-completion.test.ts`: the request, the streamed reassembly, the error excerpt, the empty-completion causes and the cost rule.
- `tests/engine/turn-resolution.test.ts`: the run-path provider (`OpenAICompatibleAgentProvider`) and the settings that choose it (`providerFromSettings`).
- `tests/providers/cost.test.ts`: the price table and cost arithmetic.
- `tests/providers/keychain.test.ts`: the `KeyStore` seam, the OS keychain default and its failures.
- `tests/providers/run-providers-parity.test.ts`: the GUI run providers match the launcher's.
- `tests/providers.test.ts`: the model catalogue.
- `tests/services/credentials.test.ts`: key format, the hash, presence checks, keychain failures and copying keys into the environment.
