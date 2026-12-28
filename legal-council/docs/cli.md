# Run a case from the CLI

Run these examples from `legal-council/` after [installing and building](../README.md#install-and-open-the-gui). The examples use the bundled civil procedure and a sample document. They do not contact an AI provider.

## Create and finalize a dossier

Use a fresh case ID. The environment variable selects the mock provider for this shell without changing your saved settings.

```bash
export LC_CONFIG_DEFAULT_PROVIDER=mock
case_id="cli-example-$(date +%s)"
node dist/cli/index.js cases create civil attore 2024-01-15 --id "$case_id"
node dist/cli/index.js cases upload "$case_id" demo-docs/01-atto-citazione.txt --side attore --classification claim
node dist/cli/index.js cases draft-dossier "$case_id"
node dist/cli/index.js cases review-dossier "$case_id"
node dist/cli/index.js cases finalize-dossier "$case_id"
```

The local draft reads the managed copy of the document. It does not send text to a provider. If you want AI drafting, follow the [provider disclosure instructions](providers.md#confirm-disclosure-for-ai-drafting): `--ai` shows the provider, endpoint and model, and you confirm them with `--confirm-provider-disclosure`, `--expected-provider`, `--expected-base-url` and `--expected-model`.

## Start a simulation and export the result

Create one simulation. Copy the run ID printed by `runs create` and substitute it for `RUN_ID` below. The creation command saves a pending run. It does not start it.

```bash
node dist/cli/index.js runs create "$case_id" civil_ordinary --n-runs 1 --yes
```

```bash
run_id=RUN_ID
node dist/cli/index.js runs launch "$run_id" --yes
node dist/cli/index.js runs status "$run_id"
node dist/cli/index.js runs results "$run_id"
node dist/cli/index.js runs export "$run_id" md --output report.md
node dist/cli/index.js insights show "$case_id" --regenerate
```

Without `--yes`, `runs launch` shows the estimate for the current provider and model, the cap, and the destination (provider, model, and endpoint), then asks you to type the cap. A different answer cancels the launch. If the provider, model, or endpoint in the settings changes while the prompt waits, the launch is refused. Without a terminal, for example in a script, the command shows the same details and refuses to launch. `--yes` skips the prompt. Omit it for paid runs unless you have reviewed the destination, estimate, and cap. Unset `LC_CONFIG_DEFAULT_PROVIDER` when you finish the offline example.

Run exports support `json`, `ndjson`, `md`, `txt`, and `pdf`. Pass `--language en` for an English PDF. Use `runs compare` with two run IDs to compare results. Legal Council does not resume interrupted runs. Start a new run instead.

## Follow a run in the terminal

Start `node dist/cli/index.js serve` in a separate terminal before using `room`. The room commands call the local API and use the token from `~/.legal-council/api-token`.

```bash
node dist/cli/index.js room attach "$run_id" --ndjson
```

Attaching does not start a run. To start and follow one, use `room start` in an interactive terminal. Review the cost prompt before confirming. The first Ctrl+C requests a stop. Press Ctrl+C again to detach.

Each request to the server must answer within 30 seconds and 32 MB, and the health check within 5 seconds and 64 KB. A request that runs over fails, so a stalled answer cannot hold back a stop request queued behind it. Following retries a failed poll. If the server does not answer the health check in time or closes the connection, `room` reports that it cannot reach the server. If the program on the port answers with something other than HTTP, or with an answer that is too large, `room` reports that the server did not prove it holds the token, and stops.

```bash
node dist/cli/index.js room start "$case_id" --procedure civil_ordinary --n-runs 1
```

## Release a stuck run

If the process of a run dies, the run stays `running` and its cap stays reserved. `serve` lists such runs when it starts. Stop `serve`, wait 5 minutes after the run's last activity, then run:

```bash
node dist/cli/index.js runs release "$run_id"
```

The command shows the run, its cap and the recorded spend, and asks you to type the run ID. It needs a terminal, and `--yes` does not skip the question. The provider may still bill calls that were already sent, so the run ends as `errored` and counts its full cap as spent. You cannot undo this, and the run cannot be resumed. Afterwards you can edit or delete the case.

The command refuses when a process that can send calls is still running or cannot be checked, when the run recorded activity in the last 5 minutes, and for finished runs, sub-runs and runs from older versions. See [troubleshooting](troubleshooting.md#simulations-that-keep-their-reservation).

## Command reference

The examples use `node dist/cli/index.js`. The package also names this program `lc`, and messages use that name. For a short form in the current shell, run `alias lc="node $PWD/dist/cli/index.js"` from `legal-council/`.

| Command | What it does |
| --- | --- |
| `setup` | Sets the provider, model, proxy URL, and key in one step. `--key` takes `env:VAR_NAME`, a key file, or `keychain:`, never the key itself |
| `db init` | Creates the database and applies migrations. Other commands also do this when needed |
| `demo seed [--case civil\|penal\|all]` | Adds the demo cases, with finalized dossiers and pending runs |
| `cases create <type> <role> <date>` | Creates a case. `type` is `civil` or `penal`, `date` is `YYYY-MM-DD` |
| `cases upload <case> <file> --side <side> --classification <type>` | Stores a copy of a document |
| `cases list [--procedure-type <type>]` | Lists cases |
| `cases draft-dossier <case> [--ai]` | Drafts the dossier locally, or with the AI provider |
| `cases review-dossier <case>` | Prints the dossier |
| `cases finalize-dossier <case>` | Locks the dossier. Required before a run |
| `runs create <case> <procedure>` | Estimates the cost and saves a pending run |
| `runs launch <run> [--cap <usd>]` | Starts a pending run. Ctrl+C stops it after the current act |
| `runs status <run>` | Shows the status and spend |
| `runs results <run> [--transcript-only]` | Shows the outcomes and transcript |
| `runs export <run> <format> [--output <file>]` | Exports `json`, `ndjson`, `md`, `txt`, or `pdf`. Prints to the terminal without `--output`, which `pdf` requires. In `md`, text from the run is escaped, so raw HTML, links and images in it show as text |
| `runs compare <run> <run>` | Compares two runs |
| `runs release <run>` | Frees the budget of a run whose process has ended, and counts its full cap as spent. See [Release a stuck run](#release-a-stuck-run) |
| `insights show <case> [--regenerate]` | Shows the analysis, or rebuilds it from completed runs |
| `insights export <case> <format> [--output <file>]` | Exports the analysis as `json`, `md`, or `txt`. `md` escapes the analysis text the same way |
| `corpus build <file>`, `corpus demo`, `corpus status` | Loads or describes the local store of law articles. Runs do not use it yet. A source holds at most 20,000,000 characters of article text, YAML aliases expanded, and its dates are `YYYY-MM-DD`. With `--clear`, both `build` and `demo` clear in the same transaction as the load, so a failed load keeps the previous corpus |
| `keys set\|list\|remove` | Manages provider keys in the OS keychain. `keys set <provider>` prompts for the key or reads it from stdin; it also takes `env:VAR_NAME` or a key file |
| `config show\|set\|reset` | Manages [settings](configuration.md) |
| `serve` | Starts the local API and the web interface |
| `room attach <run>`, `room start <case>` | Follows a run in the terminal through the local API |
| `version` | Prints the version |

Roles for `cases create` are `attore`, `attore_civile`, and `resistente` for civil cases, and `difesa`, `pubblico_accusato`, and `parte_civile` for criminal cases. The sides for `cases upload` are `attore`, `convenuto`, and `sistema`, or `difesa`, `pm`, `parte_civile`, and `sistema`. Classifications are `claim`, `defense`, `evidence`, `submission`, `testimony`, and `other`.

`cases upload` prints a warning when a DOCX file contains text that may be invisible to a reader (smaller than 4 pt, or nearly the colour of its background). The text is kept. With `--ndjson`, the `document_uploaded` event has `warnings`, a list that is empty or holds `possibly_invisible_text`.

`cases upload` takes a regular file of at most 50 MB and refuses a pipe, device or directory. A key file, or a key piped to `keys set`, may hold at most 16 KB; a key file can also be a pipe, as in `keys set openai <(pass show openai)`. `corpus build` reads a source of at most 20 MB.

The procedures are `civil_ordinary` and `penal_dibattimento`. `runs create` also takes `--n-runs` (1 to 10, default 3), `--cost-cap`, and the [run options](procedure-definitions.md#run-options). Write `--n-runs` as a whole number, and `--cost-cap`, `--cap` and `room start --cost-cap` as a plain decimal in USD such as `1.50`. A comma, a sign, an exponent or trailing text is refused, not read as another amount.

To delete a case, rename it, or reopen a dossier, use the web interface or the [local API](api-v1.md). The CLI has no command for these.

## Output and exit codes

- `--json` prints one JSON document, on commands that support it.
- `--ndjson` prints one JSON event per line. Use it to read progress from another program.
- `--yes` skips confirmation prompts. `runs launch` needs it when no terminal can answer the prompt. `runs release` always asks.

A command exits with `0` on success and `1` on an error, including a run that ends with an error. `room` exits with `130` when you detach with Ctrl+C.

## Get help for a command

Run `node dist/cli/index.js --help` to see the command groups. Append `--help` to a command for its arguments and options. Use `--json` on commands that support a JSON document. For a stream of transcript and lifecycle events, use `room attach --ndjson`.
