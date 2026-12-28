# Configure an AI provider

Use Settings in the GUI or `node dist/cli/index.js config` from `legal-council/`. Choose the provider and model before creating a run. Legal Council uses one model for every role in a run.

| Provider | Settings and credentials |
| --- | --- |
| `mock` | Runs offline. No model or key is required. |
| `openai` | Set `default_model` and supply `OPENAI_API_KEY` or a keychain key. |
| `anthropic` | Set `default_model` and supply a workspace-scoped `ANTHROPIC_API_KEY` or keychain key. The client uses Anthropic's OpenAI-compatible endpoint and does not set a workspace header. |
| `litellm` | Set `default_model` and `litellm_base_url`, for a local proxy `http://127.0.0.1:4000` (not `localhost`, which can reach another program listening on `::1`). Supply `LITELLM_API_KEY` or a keychain key if the proxy requires one. The proxy may send data to another provider. A model whose last part is `mock` (such as `openai/mock`) is refused when you estimate, create or launch a run, because it would be priced as free; use the `mock` provider for offline runs. |

Calls to a provider or proxy do not follow redirects: an endpoint that answers with a redirect fails the call, so the key and the case text are not resent elsewhere. A reply larger than 16 MiB fails the call too, and only the first 64 KiB of an error reply is read.

For example, to select Anthropic and enter its key at a masked prompt:

```bash
node dist/cli/index.js config set default_provider anthropic
node dist/cli/index.js config set default_model claude-sonnet-5-5
node dist/cli/index.js keys set anthropic
```

A key must be printable ASCII with no spaces or line breaks, at most 1024 characters, and a label at most 200 characters. A key in `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `LITELLM_API_KEY` that breaks this rule is refused before AI drafting or a run uses it, and the error does not quote it. A run accepts fewer characters in a key: letters, digits and `- . _ ~ + /`, with `=` only at the end. Any other key is refused when you launch the run.

Do not pass a raw key as a command argument. If the keychain is unavailable, supply the provider's environment variable for the session. Use `node dist/cli/index.js config show` to check the active settings.

## Enter keys again after an update

Legal Council now uses another library for the OS keychain, and nothing is copied from the old entries. On Windows and Linux it does not find keys stored by an earlier version, and on macOS you may be asked to allow access. If a key is not found, enter it again in Settings or with `node dist/cli/index.js keys set <provider>`.

You can then delete the old entries in the system's keychain tool: Keychain Access on macOS, Credential Manager on Windows, or Passwords and Keys (Seahorse) or KWalletManager on Linux. Look for the name `legal-council`. If you delete the new entry too, enter the key again.

## LiteLLM on this computer

Give the proxy URL as `http://127.0.0.1:4000`, not `http://localhost:4000`. The name `localhost` covers both `127.0.0.1` and `::1`. If the proxy listens on only one of them, another program can listen on the same port of the other and receive the case data and the proxy key.

A `localhost` address, or one ending in `.localhost`, keeps working. The app warns and suggests the same address with `127.0.0.1`:

- when you save it, with `config set`, `setup` or in Settings
- before data is sent, in `runs launch` (also with `--yes`), `room start`, AI drafting and the launch panel of the web interface

The CLI prints the warning to stderr, so JSON and NDJSON output is not affected. An address from `LC_CONFIG_LITELLM_BASE_URL` counts too. If the proxy listens only on `::1`, use `http://[::1]:4000`. With HTTPS, the proxy's certificate must cover the address you use.

## Confirm disclosure for AI drafting

The default dossier draft runs locally. Use `--ai` to review the provider, endpoint and model before sending extracted document text. The following command displays the destination and exits without drafting when you have not confirmed it:

```bash
node dist/cli/index.js cases draft-dossier "$case_id" --ai
```

After reviewing the destination, pass the values it displayed. This example confirms OpenAI, with `drafting_model` set to the model the command displayed:

```bash
node dist/cli/index.js cases draft-dossier "$case_id" --ai --confirm-provider-disclosure \
  --expected-provider openai --expected-base-url https://api.openai.com/v1 --expected-model "$drafting_model"
```

Use the displayed proxy URL for LiteLLM. Use an empty URL and the model `mock` for `mock`. Drafting uses the configured model unless `LEGAL_COUNCIL_MODEL` overrides it; the disclosure, the GUI and `GET /settings` (`drafting_model`) show the model drafting will call. If the provider, endpoint or model changes, review and confirm it again. One AI draft of a case runs at a time in a process; a second request gets a conflict until the first finishes. AI drafting is not counted against `global_budget_usd`, which covers simulation runs only. See [what text leaves your device](privacy.md#data-handling).

## Review costs before launch

Token counts and costs are estimates, not invoices. Review the displayed estimate and cap before launching. The cap limits what Legal Council authorizes using its cost accounting. Direct providers use frozen catalogue rates when available. LiteLLM estimates can differ from provider charges. The global budget limits the combined caps reserved by running simulations. See [API run setup](api-v1.md#runs) for pricing and confirmation fields.
