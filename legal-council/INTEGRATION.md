# Integration notes

These notes explain how the engine, storage, and services connect. For module boundaries and dependency rules, see [the architecture map](./ARCHITECTURE.md). For HTTP requests and responses, see [the local API contract](./docs/api-v1.md).

## How the modules connect

- **Run persistence.** Production supervised strict-v2 workers write through `StrictWorkerWrites` in `src/types/strict-worker-contract.ts`; `src/db/strict-v2-worker-writes.ts` records those writes in the strict journal and the tables that legacy readers use. `src/types/run-store.ts` also defines `LegacyRunStore`, used by the internal in-process runner and its `src/db/run-store.ts` adapter, plus an experimental strict `RunStore` contract and adapter that do not authorize production admission or settlement. The engine has no SQL.
- **Launch registry.** Each owner creates a `LaunchRegistry` (`src/services/launch-registry.ts`) and passes it to the calls that start, stop, recover or report a run. The API server uses the registry it is given; `lc runs launch` creates one per invocation. No module-level state holds a registry.
- **Provider factory.** `src/services/run-providers.ts` is the one place that builds a model from settings: the run model (`modelFromSettings`) and the AI drafting target (`draftingTargetFromSettings`). Keys come from the keychain through `primeProviderKeys`, and environment reads for keys live in `src/services/credentials.ts`.
- **Drafting.** `core/extractor` depends only on its `AiProvider` interface. The OpenAI adapter that implements it is `src/services/drafting-provider.ts`, because the endpoint, model and key come from settings.
- **Procedure definitions.** Bundled procedures are data (see [docs/procedure-definitions.md](./docs/procedure-definitions.md)). Validation runs before a run is set up.

## Privacy

[docs/privacy.md](./docs/privacy.md) lists what leaves the machine and what Legal Council stores.
