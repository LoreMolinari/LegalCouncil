# Contributing to Legal Council

Set up Legal Council locally and run its tests before submitting changes. See [Coding standards](#coding-standards) for repository rules.

---

## Table of contents

- [Code of conduct](#code-of-conduct)
- [Getting started](#getting-started)
- [Development setup](#development-setup)
- [Project structure](#project-structure)
- [Coding standards](#coding-standards)
- [Writing tests](#writing-tests)
- [Submitting changes](#submitting-changes)
- [Adding a new procedure](#adding-a-new-procedure)
- [Adding a new provider](#adding-a-new-provider)
- [Security considerations](#security-considerations)
- [Legal and compliance](#legal-and-compliance)

---

## Code of conduct

Everyone taking part in this project follows the [code of conduct](../CODE_OF_CONDUCT.md).

---

## Getting started

### Prerequisites

| Requirement | Minimum | Notes |
|-------------|---------|-------|
| Node.js | 22.13 or later, or 24 (`engines`: `>=22.13 <25`) | CI tests 22 and 24; `.nvmrc` pins 24, so run `nvm use`. `.npmrc` sets `engine-strict=true`: installs refuse Node 25+, which cannot load the pinned `better-sqlite3`. Node before 22.13 has no `--permission` flag, which the document parsers need |
| npm | 11.16.0 or later (`engines`: `>=11.16.0`, core and `gui/`) | Older npm ignores `strict-allow-scripts` in `.npmrc` and runs unreviewed install scripts, so `engine-strict` refuses it. Node 22 bundles npm 10: run `npm install -g npm@11` first. CI does the same in every job |
| TypeScript | 5.4+ | Managed via devDependency |

### Initial setup

```bash
# Clone the repository
git clone <repo-url>
cd <repo-directory>/legal-council

# Select the pinned Node (.nvmrc)
nvm use

# Upgrade npm if `npm -v` is below 11.16.0
npm install -g npm@11

# Install dependencies
npm install

# Build TypeScript
npm run build

# Run the test suite
npm test

# Run type checking
npm run typecheck
```

All tests must pass and all types must be clean before submitting changes.

**Why `better-sqlite3` is pinned exactly (12.11.1).** It is a native module built against the Node ABI. Version 11 crashed vitest workers on Node 24, and version 13 crashes on Node 22.13. Do not bump it without running the full suite on Node 22 and 24 (CI matrix). On a `NODE_MODULE_VERSION` mismatch, run `npm rebuild better-sqlite3` under the Node version in `.nvmrc`.

---

## Development setup

### Recommended tools

| Tool | Purpose |
|------|---------|
| [TypeScript Language Server](https://code.visualstudio.com/docs/languages/typescript) | Type checking, IntelliSense |
| ESLint (via `npm run lint`) | Code style enforcement |
| Vitest (via `npm run test:watch`) | Fast test runner with watch mode |
| SQLite Browser | Inspect `~/.legal-council/legal-council.db` |

### Useful commands

The commands, with what each checks, are in [ARCHITECTURE.md](./ARCHITECTURE.md#tests-and-checks). In short, use `npm test`, `npm run typecheck`, `npm run lint`, `npm run format:check`, and `npm run dev:gui` for the GUI.

`npm test` runs only the core suite (`tests/`, vitest). The GUI has its own suite in `gui/`, run with `npm run test:gui`. To run everything a change must pass, use:

```bash
npm run check:all   # typecheck, format check, lint (with budgets), core tests, then GUI lint, build and tests
```

The repository-root `package.json` forwards `npm test`, `npm run test:gui` and `npm run check:all` to `legal-council/`, so they also work from the root.

`npm run test:coverage` runs the core suite with coverage over `src/**` and fails when a folder (`src/api`, `src/cli`, `src/core`, `src/db`, `src/engine`, `src/services`, `src/types`) or the total drops below its floor in `vitest.config.ts`. Raise a floor when coverage rises; do not lower one to make a change pass.

### Run the GUI during development

From `legal-council/`, run `npm run dev:gui` to rebuild the GUI when files change. In another terminal, run `node dist/cli/index.js serve --gui`. Open the GUI link printed by the server and refresh the page after a rebuild. Vite does not proxy the local API.

### Database management

Legal Council creates the SQLite database automatically at `~/.legal-council/legal-council.db`. To inspect it:

```bash
# Open with sqlite3 CLI
sqlite3 ~/.legal-council/legal-council.db ".tables"

# Inspect a specific table
sqlite3 ~/.legal-council/legal-council.db "SELECT * FROM cases LIMIT 5;"

# Remove the database file. This deletes the data it contains.
rm ~/.legal-council/legal-council.db
```

---

## Project structure

```
legal-council/
├── data/
│   ├── corpus/                 # Demo law articles (invented text)
│   └── procedures/             # Bundled procedure definitions (YAML)
├── demo-docs/                  # Invented documents for the two demo cases
├── docs/                       # User guides, API contract, references
├── scripts/                    # Demo, smoke test, size budgets, CI summary
├── gui/                        # React + Vite web GUI
│   └── src/
│       ├── components/         # Reusable UI components
│       ├── pages/              # Page-level components
│       └── lib/                # State store, i18n
├── src/
│   ├── cli/                    # CLI commands (primary interface)
│   ├── core/
│   │   ├── extractor/          # Document extraction (PDF, DOCX, text)
│   │   └── insights/           # Cross-run analysis
│   ├── api/                    # Local HTTP API (lc serve)
│   ├── db/                     # SQLite data layer
│   ├── engine/                 # Simulation engine, chat-completions client
│   │   └── providers/          # Price table, cost, keychain seam
│   ├── services/               # Logic shared by the CLI and the API
│   └── types/                  # Shared types
├── tests/                      # Vitest test suite
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

### Module responsibilities

| Directory | Responsibility |
|-----------|---------------|
| `src/cli/` | CLI commands, NDJSON output, cost display |
| `src/core/extractor/` | Parse documents, AI extraction, classification |
| `src/core/insights/` | Cross-run aggregation, confidence calibration |
| `src/db/` | SQLite CRUD, migrations, schema |
| `src/engine/` | State machine, turn resolution, run orchestration |
| `src/engine/providers/` | Model catalogue and prices (`capabilityTable`), per-call cost (`calculateCallCost`), the `KeyStore` keychain seam |
| `src/services/` | Application logic the CLI and the API share: cases, documents, dossiers, runs, insights, settings, provider keys |
| `src/api/` | Local HTTP API (`lc serve`) over the services |
| `gui/src/` | React pages, components, Zustand store, i18n |

---

## Coding standards

### The five rules

Lint rules and tests enforce these rules where possible. Read them before a first change.

1. **SQL only in the DB layer.** Statements live in `src/db/`. Services, routes, CLI and core code call DB functions; they never call `.prepare(`. The SQL lint rule in `eslint.config.mjs` enforces this.
2. **One home per fact.** A value, default, type, DDL statement or projection has one definition; other sites import it. Do not copy a constant or a validator into a second module.
3. **Barrels export only used symbols.** `index.ts` re-exports a symbol only when something outside its directory imports it. Dead exports fail `tests/meta/exports.test.ts`.
4. **Budgets.** Files should stay ≤ ~300 lines and functions ≤ ~60 lines. A file over 400 lines must be split. `scripts/check-budgets.mjs` fails on a new offender (files > 400 lines, functions > 60 lines) and on any baseline entry that grew.
5. **Delete dead code in the same commit as its last caller.** Do not leave an unused export or helper behind for a later cleanup.

#### Running the meta-tests

- `npm test` runs `tests/meta/exports.test.ts` (dead exports) and `tests/meta/budgets.test.ts` (the budget script against fixtures and the real tree).
- `npm run check:budgets` (also run by `npm run lint`) reports size-budget offenders.

When they fail:

- **Dead export:** delete the symbol, or add a reason to `tests/meta/dead-exports.allowlist.json` only if a consumer is planned. Remove the entry when the symbol gains a consumer or is deleted; stale entries fail the test.
- **Budget:** split the file or function. Do not raise a ceiling in `tests/meta/size-budgets.allowlist.json`; that baseline may only shrink.

### TypeScript

- **Strict mode enabled.** No `any` types. Use `unknown` with proper narrowing.
- **Unused code is an error.** `noUnusedLocals`, `noUnusedParameters` and ESLint's `@typescript-eslint/no-unused-vars` fail on unused locals, imports and parameters; prefix a deliberately unused binding with `_` (the ignore pattern is `^_`).
- **Explicit return types** on all exported functions.
- **Named exports over default exports** for better tree-shaking and refactoring.
- **No `// @ts-ignore` or `// @ts-expect-error`.** Fix the underlying issue.
- **Prefer interfaces for public APIs**, type aliases for internal unions/intersections.

```typescript
// Good
export function createCase(db: Database, data: CreateCaseData): Case {
  const id = generateUUID();
  const now = new Date().toISOString();
  // ...
  return { id, ...data, createdAt: now, updatedAt: now };
}

// Avoid
export default function createCase(db: any, data: any) {
  // @ts-ignore
  return { id: generateUUID(), ...data };
}
```

#### Compiler settings

`tsconfig.json` enables `strict` together with `noImplicitAny`, `noUnusedLocals` and `noUnusedParameters`; `tsconfig.tests.json` inherits all of them, so `src/` and `tests/` are held to the same rules. ESLint reports unused names as errors in both trees (see the rule comment in `eslint.config.mjs`).

Keep full `strict` on, not `strictNullChecks` alone. There are no per-file exceptions. If a file-level disable is ever unavoidable, document the reason next to it and record it here.

### Formatting

Prettier sets code layout, so reviews do not discuss layout. The config is in `.prettierrc.json` (print width 100, single quotes, trailing commas, semicolons; one config serves the core package and the GUI, resolved per file). The repository-root `.prettierignore` excludes build output, `data/`, `.scratch/` and markdown docs.

```bash
npm run format        # Rewrite src, tests, scripts, gui/src and the GUI's config files
npm run format:check  # Verify without writing; CI runs this before lint
```

### File organization

- One logical module per file. Cohesion matters more than a strict 1:1 match with the directory.
- Barrel exports (`index.ts`) re-export all public symbols from a module.
- Private utilities stay in-file; only cross-file symbols go in barrel exports.
- Constants at the top of files, followed by types, then implementation.

### Build artifacts

Earlier `tsc` runs generate compiled `.d.ts` and `.d.ts.map` files under `tests/` and at the package root (`vitest.config.d.ts`). These files are gitignored (see `.gitignore`), as are `dist/` and every `.d.ts.map`. Only those locations are ignored. A hand-written declaration file (for example under `src/`, or `gui/src/vite-env.d.ts`) is source and shows up in `git status`. The generated files do not need to be committed, because the source files are the contract. If you find them on disk, delete them; they may also appear from stale `npm run build` runs in a cloned repo.

### Naming conventions

| Element | Convention | Example |
|---------|-----------|---------|
| Files | `kebab-case.ts` (a few `src/db/` CRUD modules are named after their table: `api_keys.ts`, `law_articles.ts`) | `turn-resolution.ts` |
| Components (GUI) | `PascalCase.tsx` | `DossierEditor.tsx` |
| Functions/variables | `camelCase` | `resolveTurn()` |
| Types/interfaces | `PascalCase` | `RunConfig` |
| Constants | `UPPER_SNAKE_CASE` | `DOCUMENT_SIDES` |
| Private class members | `camelCase` with the `private` modifier, no prefix | `private readonly client` |
| Database columns | `snake_case` | `proceeding_start_date` |
| Procedure IDs | `snake_case` | `civil_ordinary` |
| Role IDs | `snake_case` | `difesa_imputato` |

### Error handling

- Use typed error classes or structured error objects.
- Never swallow errors. Log them or propagate them.
- User-facing errors should be actionable (tell the user what to do).

```typescript
// Good
// src/engine/providers/keychain.ts
export class KeychainError extends Error {
  readonly provider: ProviderFamily;

  constructor(provider: ProviderFamily, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "KeychainError";
    this.provider = provider;
  }
}

// Avoid
try {
  // ...
} catch (e) {
  // silently swallow
}
```

### CLI output

- Machine-readable: NDJSON mode (`--ndjson`) for programmatic consumption.
- Human-readable: colored text for interactive use.
- Always include `is_ai_generated` flag in output events.
- Never use percentages or prediction wording.
- Always label simulated outputs with `simulata`.

---

## Writing tests

### Test organization

Tests generally mirror the source structure: a test for `src/<dir>/<file>.ts` lives in
`tests/<dir>/<file>.test.ts`, and `tests/providers/` mirrors `src/engine/providers/`. The outline
below is representative, not a complete file inventory; focused database, service, and integration
suites are omitted for brevity.

```
tests/
├── setup.ts                         # points HOME at a temp directory for every test
├── api/                             → src/api/ (the real server over HTTP)
│   ├── api.test.ts
│   └── provider-keys.test.ts
├── cli/                             → src/cli/
│   ├── cli.test.ts
│   └── insights.test.ts
├── core/
│   ├── extractor/                   → src/core/extractor/
│   │   ├── ai-provider.test.ts
│   │   ├── docx-runs.test.ts
│   │   ├── extraction.test.ts
│   │   └── extractor.test.ts
│   ├── insights/                    → src/core/insights/
│   │   ├── analyze.test.ts
│   │   ├── outcomes.test.ts
│   │   └── fixtures.ts
│   └── procedures/validation.test.ts → src/core/procedures/
├── db/                              → src/db/
│   ├── api_keys.test.ts
│   ├── cases.test.ts
│   ├── connection.test.ts           # the test database strategy (openTestDb, path guard)
│   ├── documents.test.ts
│   ├── dossier.test.ts
│   ├── insights.test.ts
│   ├── migrations.test.ts           # every migration test: fresh, legacy, checksums, rollback
│   ├── runs.test.ts
│   └── transcripts.test.ts
├── e2e/server-restart.test.ts       # the real lc serve process across restarts
├── engine/                          → src/engine/
│   ├── axis-derivation.test.ts
│   ├── chat-completion.test.ts
│   ├── cost-control.test.ts
│   ├── cost-estimation.test.ts
│   ├── index.test.ts                # the ./engine entry point
│   ├── redact.test.ts
│   ├── run-orchestrator.test.ts
│   ├── state-machine.test.ts
│   ├── transcript-writer.test.ts
│   └── turn-resolution.test.ts
├── fixtures/multirun.docx
├── helpers/key-stores.ts            # shared keychain fixtures (memory and locked stores)
├── integration/run-lifecycle.test.ts
├── providers.test.ts                → src/engine/providers/models.ts
├── providers/                       → src/engine/providers/
│   ├── cost.test.ts
│   ├── keychain.test.ts
│   └── run-providers-parity.test.ts # GUI RUN_PROVIDERS = LAUNCH_PROVIDERS
└── services/                        → src/services/
    ├── credentials.test.ts
    ├── run-coordinator.test.ts
    ├── run-reads.test.ts
    └── workspace-insights.test.ts
```

GUI tests live next to their source in `gui/src/` (`*.test.ts`, `*.test.tsx`) and run with `npm test` in `gui/`.

The live Playwright suite uses the built CLI and GUI, a temporary home/database, and the offline mock provider:

```sh
npm run build && npm run build:gui
cd gui && npx playwright install chromium && npm run test:e2e:live
```

It pauses the mock provider's second call through the test-only `LC_MOCK_TEST_GATE` file, checks the active transcript and page reload against the real local API, then releases the call and checks completion. The gate is absent in normal use and times out after two minutes. `LC_LIVE_PORT` can select a different local port. This exercises one live run in one server process, not server restart, crash recovery, or production resume; resume remains disabled.

### Test requirements

| Requirement | Standard |
|-------------|----------|
| **Coverage** | All new code must have tests. Aim for ≥ 80% coverage on new modules. |
| **Passing suite** | `npm run check:all` (core and GUI tests, typecheck, lint) must pass before any PR. |
| **Type checking** | `npm run typecheck` must be clean. |
| **Determinism** | No flaky tests. Mock external calls (AI providers, filesystem). |
| **Naming** | `describe('moduleName', () => { it('describes behavior', () => { ... }) })` |

### In-memory run store

Engine tests that need persistence use `InMemoryRunStore` from `tests/helpers/in-memory-store.ts`. It implements the production `LegacyRunStore` contract with array-backed records; it is a test helper, not a database implementation shipped under `src/engine/`.

Tests of the data layer, the services, the API and the integration flows use a real SQLite database in memory: `freshTestDb()` from `tests/helpers/db-fixtures.ts` (a reset plus `openTestDb()`). `openDb()` applies the migrations itself, so do not call `applyMigrations(db)` on top of it.

Code, not convention, enforces the test-database rules (`src/db/connection.ts`):
- `openTestDb()` returns an in-memory database and refuses while a file database is open.
- Under the test runner, `openDb({ path })` refuses any file outside the OS temp directory before creating it. `tests/setup.ts` points `HOME` at a temp directory, so the default path is inside it too. The user's `~/.legal-council/legal-council.db` cannot be opened from a test.
- `openDb()` refuses a second open at a different path; close the first one with `closeDb()` / `resetDb()`.

Only suites that need a file (persistence across reopen, legacy-database adoption, the restart suite in `tests/e2e/server-restart.test.ts`) use a temp file. Migration tests live in `tests/db/migrations.test.ts`; a suite that must create a pre-migration schema by hand opens a raw `better-sqlite3` database and says so.

### Testing guidelines

```typescript
// Good: isolated, deterministic, descriptive
import { describe, it, expect } from 'vitest';
import { deriveAxesFromDossier } from '../../src/engine/axis-derivation.js';

describe('deriveAxesFromDossier', () => {
  it('returns the three axes in order', () => {
    const dossier = {
      id: 'd1',
      case_id: 'c1',
      facts: 'Contratto di vendita tra parti.',
      issues: "Controversia sull'adempimento.",
      timeline: 'Il 01/01/2023 contratto. Il 15/01/2023 inadempimento.',
      finalized: true,
    };
    const axes = deriveAxesFromDossier(dossier);
    expect(axes.map((a) => a.kind)).toEqual(['judge', 'opposing', 'procedural']);
  });

  it('uses the derived value until the user overrides it', () => {
    const dossier = { id: 'd1', case_id: 'c1', facts: '', issues: '', timeline: '', finalized: true };
    const judge = deriveAxesFromDossier(dossier).find((a) => a.kind === 'judge')!;
    expect(judge.effective_value).toBe(judge.derived_value);
    expect(judge.user_override).toBe(false);
  });
});

// Avoid: integration test mixed with unit test, side effects
import { createCase, runSimulation, getResults } from './full-flow.js';

describe('full flow', () => {
  it('end-to-end', async () => {
    // Calls a live AI provider, so the result can change between runs.
    const caseId = createCase();
    const runId = runSimulation(caseId);
    const results = getResults(runId);
    expect(results).toBeDefined();
  });
});
```

### Integration tests

The integration test (`tests/integration/run-lifecycle.test.ts`) drives the full case lifecycle (case, dossier, run, outcome, then insights) through the shared services, against a SQLite database in a temporary directory, with a fake provider and no network. `tests/e2e/server-restart.test.ts` starts the real `lc serve` process.

---

## Submitting changes

### Workflow

1. **Fork** the repository.
2. **Create a feature branch**: `git checkout -b feature/my-feature`
3. **Make changes** following the coding standards above.
4. **Write tests** for all new functionality.
5. **Run the full suite**: `npm run check:all`
6. **Commit** with a clear, descriptive message:
   ```
   feat(engine): add evidence contest conditional turns

   Adds support for the evidence_contest toggle, which inserts
   objection turns after evidence phases. Includes tests for
   the state machine and turn resolution.

   Fixes #42
   ```
7. **Push and open a PR** with:
   - A clear title and description
   - Links to related issues
   - Screenshots for GUI changes
   - Test results (all passing)

### Licence of contributions

The project uses the [PolyForm Noncommercial License](../LICENSE) and is also offered under paid commercial licences. By opening a pull request, you confirm that the contribution is your own work. You keep your copyright, and you allow the project owner to use, change and license your contribution under the project licence and under commercial licences, without payment.

### PR checklist

- [ ] Tests added and passing
- [ ] Type checking clean
- [ ] Linting clean
- [ ] No `any` types introduced
- [ ] The five rules above hold (no SQL outside `src/db/`, no duplicated facts, no unused exports, budgets respected)
- [ ] New public types documented
- [ ] CLI output follows NDJSON + disclaimer conventions
- [ ] No prediction language or percentages in outputs
- [ ] All sentenze labelled `simulata`
- [ ] Procedure definitions use correct article references

---

## Adding a new procedure

You add new procedure types (labour, administrative, tax) as data files, not code changes.

### Steps

1. **Create a YAML file** in `data/procedures/` (bundled). The engine loads bundled procedures only; it does not read from `~/.legal-council/procedures/`.
2. **Follow the procedure schema** in [docs/procedure-definitions.md](./docs/procedure-definitions.md).
3. **Define roles**, marking which are selectable and which are system-played.
4. **Define phases** in order, with medium and conditional turns.
5. **Define the outcome**: raw output format, disposizione options, normalized classification.
6. **Add tests** in `tests/core/procedures/` for validation, resolution and edge cases.
7. **Update [docs/procedure-definitions.md](./docs/procedure-definitions.md)** if the new procedure adds fields or conventions.

### Checklist

- [ ] `id` is unique
- [ ] `applies_if` date condition is correct
- [ ] All roles have `kind` defined
- [ ] Phases have `medium` specified
- [ ] Conditional turns use `when:` expressions
- [ ] Outcome has `normalized` values
- [ ] Italian labels are present
- [ ] Tests pass

---

## Adding a new provider

Runs and AI drafting call models through one OpenAI chat-completions adapter, so a provider with an OpenAI-compatible endpoint needs configuration, not a new adapter module. A provider without such an endpoint can go through a LiteLLM proxy (`default_provider = litellm`) instead.

### Steps

1. **Add the provider family** to `ProviderFamily` in `src/engine/providers/types.ts`, if it is not there.
2. **Make it launchable** in `src/services/credentials.ts`: add it to `LAUNCH_PROVIDERS` (the providers runs can use, also what `default_provider` accepts), to `ENV_NAMES` (its key environment variable), and to `KNOWN_PROVIDERS` (what `lc keys set` and the key routes accept). Add a format check to `validateKeyFormat` if its keys have a known prefix.
3. **Route it** in `src/services/run-providers.ts`: add its OpenAI-compatible base URL to `DIRECT_ENDPOINTS` and update both run and drafting target resolution. Configure `maxTokensField` and JSON-mode behavior for its endpoint in `src/services/drafting-provider.ts`, and update the drafting disclosure in the CLI/API service and GUI. Run calls go through `OpenAICompatibleAgentProvider` (`src/engine/turn-resolution.ts`), which wraps `ChatCompletionClient` (`src/engine/chat-completion.ts`).
4. **Update `lc setup`** in `src/cli/index.ts`: its `--provider` help text and its list of valid providers.
5. **Offer it in the GUI**: add it to `RUN_PROVIDERS` in `gui/src/lib/api.ts`. `tests/providers/run-providers-parity.test.ts` fails while that list and `LAUNCH_PROVIDERS` differ.
6. **Add its models and prices** to `capabilityTable` in `src/engine/providers/models.ts`: exact provider model ids, per-million-token prices, tier, and required `pricingProvenance` (`sourceUrls` and `verifiedOn`). Use first-party pricing and model-ID pages, and verify the exact model/version rather than inferring from a similar name. Record an announced price change as a further entry in `schedules` with its `effectiveOn` date; it applies from that date. An entry can also carry `runRequest`, which holds request defaults for run calls (an output budget above the default 4,096, and extra body fields merged into the chat-completions body last, for endpoint-specific switches). `calculateCallCost` reads prices from there and prices a model missing from the table at the most expensive known rate.
7. **Add tests**: `tests/engine/turn-resolution.test.ts` (`providerFromSettings`), `tests/services/credentials.test.ts` (key format, environment variable), `tests/providers.test.ts` (catalog prices and provenance), `tests/providers/cost.test.ts` (cost behavior).

Keys need no provider-specific code. `credentials.ts` stores every provider's key through the `KeyStore` seam (`src/engine/providers/keychain.ts`), one keychain account per provider family.

### Checklist

- [ ] Listed in `LAUNCH_PROVIDERS`, `ENV_NAMES` and `KNOWN_PROVIDERS`
- [ ] Endpoint added to `DIRECT_ENDPOINTS` in `src/services/run-providers.ts`
- [ ] `lc setup` provider list and help text updated
- [ ] GUI `RUN_PROVIDERS` updated (parity test passes)
- [ ] Models, prices, and required first-party provenance in `capabilityTable`; source URLs, verified dates, and scheduled changes are checked
- [ ] Tests pass
- [ ] [docs/providers.md](./docs/providers.md) updated with provider info

---

## Security considerations

Report vulnerabilities privately, as [SECURITY.md](../SECURITY.md) describes. Never attach real case documents or a real database to an issue or pull request.

### API Keys

- **Never hardcode API keys.** Use the `KeyStore` seam (`src/engine/providers/keychain.ts`) for OS keychain storage.
- **Only key hashes are stored in SQLite.** Real keys stay in the OS keychain.
- **Never log API keys.** Mask them in all output.

### Document handling

- **Raw documents never leave the device.** Legal Council copies uploads to `~/.legal-council/documents/`, and the database stores that managed path; the API never returns it.
- **Runs send the dossier text** (facts, issues, timeline) to the configured provider. **AI drafting sends extracted document text** to the selected OpenAI or Anthropic endpoint or LiteLLM proxy only after the user confirms that provider and endpoint. The mock provider is offline; a proxy may forward text elsewhere.
- **No cloud sync.** Legal Council uploads no data to any external service except the configured AI provider API.

### Data validation

- **File size limits:** 10 files per case, 50 MB per file and 50 MB per case; content must match the extension.
- **Date validation:** `proceeding_start_date` must be a valid `YYYY-MM-DD` date. Procedure regime checks (`applies_if`) exist as `procedureApplies`, but case and run creation does not enforce them.
- **No citation or tier enforcement:** cited articles are not checked against `law_articles`, and every role uses the model chosen in settings.

### Output safety

- **No prediction language.** Results are categorical and descriptive.
- **Always labelled `simulata`.** Outputs are never ambiguous about being AI-generated.
- **EU AI Act marking.** Every output event carries the `is_ai_generated` flag.
- **Disclaimer banner.** The banner shows on every run and shows again when its text or version changes.

---

## Legal and compliance

This project involves simulated legal proceedings. Contributors should be aware of:

1. **EU AI Act (Art. 50(2)):** All AI-generated outputs must be marked. Keep the marking accurate in the CLI and GUI.
2. **Italian Law 132/2025 (Art. 13):** Client-information duty. The app includes a client-information template, which no lawyer has reviewed.
3. **No automated decision-making:** The tool must never present outputs as legally binding. All sentenze are explicitly labelled "simulata."
4. **Liability:** Any liability limitations belong in the software licence ([PolyForm Noncommercial](../LICENSE)), not in disclaimers.
5. **No professional validation:** This is an MVP and proof of concept. No lawyer or judge has validated the procedures, prompts, disclaimers, client notices or regulatory claims. Keep this statement in the READMEs, and do not describe the project as legally validated.

---

## Questions?

If you're unsure about anything:

1. Read [ARCHITECTURE.md](./ARCHITECTURE.md) for the module map, storage rules, and dependency rules.
2. Check `AGENTS.md` for current documentation pointers. This repository does not maintain an active delivery plan.
3. Open an issue or discussion with your question.
