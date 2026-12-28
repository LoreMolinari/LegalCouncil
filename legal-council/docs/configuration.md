# Settings, environment variables, and files

## Settings

Change these in the Settings page, with `config set <key> <value>`, or with `PUT /api/v1/settings`. They are stored in the local database.

| Key | Default | Meaning |
| --- | --- | --- |
| `default_provider` | `openai` | Provider for runs and AI drafting: `openai`, `anthropic`, `litellm`, or `mock` |
| `default_model` | empty | Model for every role. Required, except with `mock` |
| `litellm_base_url` | empty | Address of the LiteLLM proxy, for example `http://127.0.0.1:4000`. It must use HTTPS, or HTTP on this computer. Use `127.0.0.1` rather than `localhost`: `localhost` can resolve to `::1` first, where another program on the same port would receive the key and case text. A `localhost` address still works, with a warning (see [LiteLLM on this computer](providers.md#litellm-on-this-computer)). A path prefix such as `/litellm/v1` is allowed; a query (`?`), fragment (`#`), backslash, control character or more than 2048 characters is refused, also when drafting reads a value stored by an earlier version |
| `cost_cap_multiplier` | `1.5` | Factor between the cost estimate and the suggested cap. Above 0, up to 10 |
| `global_budget_usd` | `50` | Highest total of the caps of all running simulations, in USD. Above 0, up to 10,000 |

`config show` prints the active values. `config reset` restores all defaults, and `config reset --key <key>` restores one.

## Environment variables

An environment variable applies to the process that has it and wins over the stored setting. The exception is the global budget: the variable can lower it but not raise it.

| Variable | Meaning |
| --- | --- |
| `LC_CONFIG_DEFAULT_PROVIDER` | Overrides `default_provider` |
| `LC_CONFIG_DEFAULT_MODEL` | Overrides `default_model` |
| `LC_CONFIG_LITELLM_BASE_URL` | Overrides `litellm_base_url` |
| `LC_CONFIG_COST_CAP_MULTIPLIER` | Overrides `cost_cap_multiplier`. An invalid value is ignored: settings show, and estimates use, the stored or default value |
| `LC_CONFIG_GLOBAL_BUDGET_USD` | Lowers `global_budget_usd` |
| `LEGAL_COUNCIL_MODEL` | Model for AI drafting only |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `LITELLM_API_KEY` | Provider keys for this process. They win over the OS keychain |

Variables that start with `LC_MOCK_`, `LC_LIVE_`, or `LC_TEST_` are for tests. See [mock fault injection](../src/engine/providers/README.md#offline-mock-fault-injection).

## Files

Everything is under `~/.legal-council/`, which only your user can open.

| Path | Content |
| --- | --- |
| `legal-council.db` | SQLite database: cases, dossiers, runs, transcripts, results, and settings |
| `legal-council.db-wal`, `legal-council.db-shm` | SQLite working files. They exist while the database is in use |
| `legal-council.db.strict-v2-*.lock` | Empty lock files, one or two for each run |
| `documents/<case>/` | Copies of the uploaded files |
| `api-token` | Token for the local API and `room` commands. Treat it as a password |

Provider keys are not in this folder. They are in the OS keychain under the service name `legal-council`. On Linux, that is the Secret Service (for example GNOME Keyring or KWallet).

To start again from nothing, stop Legal Council and move the folder away. This removes every case from the app, so [make a backup](privacy.md#back-up-the-database) first.

## Server address

The server listens on `127.0.0.1:7411`. Use `serve --port <port>` for another port. It accepts loopback addresses only, so other computers cannot connect.
