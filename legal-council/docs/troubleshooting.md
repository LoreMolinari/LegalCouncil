# Troubleshooting

In messages, `lc` means `node dist/cli/index.js`, run from `legal-council/`.

## Installation

| Problem | Solution |
| --- | --- |
| `npm` stops with `EBADENGINE` | Use Node.js 22.13 or later, or 24, and npm 11.16.0 or later. Run `nvm use` in `legal-council/`, then `npm install -g npm@11`. Node.js 25 and later are not supported |
| An error contains `NODE_MODULE_VERSION` | The database module was built for another Node.js version. Select the version from `.nvmrc` and run `npm ci` again |
| `GUI build not available` | Run `npm run build:gui`, or `npm run setup:all` from the repository root |

## Connection

| Problem | Solution |
| --- | --- |
| The page is not connected, or asks for a token | Open the latest link printed in the terminal. Each server start creates a new link. Do not paste the token from `api-token` into the browser |
| `EADDRINUSE` when the server starts | Another program, or another Legal Council server, uses the port. Stop it, or use `serve --port <port>` |
| `Cannot reach the server` from `room` | Start `serve` in another terminal. If it uses another port, add `--api 127.0.0.1:<port>` |

## Documents and dossier

| Problem | Solution |
| --- | --- |
| `The document has no extractable text` | The file is blank or a scanned PDF. Run text recognition with another tool, then upload the result |
| `The document could not be read: ... _rels/.rels ...` | The DOCX file is damaged: its package relationships (`_rels/.rels`) must name exactly one main document part, and that part must be in the file. Open the file in a word processor, save it again as DOCX, then upload it |
| `The document could not be read: ...` with `styles part` or `.xml.rels` | The styles of the DOCX file are damaged, so the app cannot tell which text is hidden. Open the file in a word processor and save it again |
| `The dossier is finalized` | Select **Reopen dossier** in the web interface before you change the text or the documents. The CLI has no reopen command |
| A side is refused at upload | Civil cases accept `attore`, `convenuto`, and `sistema`. Criminal cases accept `difesa`, `pm`, `parte_civile`, and `sistema` |
| `The managed document path must not contain symbolic links` | `~/.legal-council`, its `documents` folder or the case folder is a link, even one whose target is missing. Replace the link with a real folder, then upload again |

## Provider and keys

| Problem | Solution |
| --- | --- |
| `No model is selected` | Set a default model in Settings, or run `config set default_model <model>` |
| `No ... key is configured` | Run `keys set <provider>`, or set the provider's environment variable |
| `The ... key is not in the OS keychain` | A key was stored before, but the keychain does not hold it, for example [after an update](providers.md#enter-keys-again-after-an-update). Enter it again in Settings or with `keys set <provider>`. If a LiteLLM proxy needs no key, run `keys remove litellm` instead |
| The OS keychain is unavailable | Unlock the keychain and try again, or use the environment variable for this session. On Linux, a Secret Service such as GNOME Keyring or KWallet must be running |
| `LiteLLM is selected but no proxy URL is set` | Set the proxy URL in Settings, or run `config set litellm_base_url <url>` |
| A setting cannot be edited in the page | An environment variable controls it. Remove the variable and restart the server |

## Runs and cost

| Problem | Solution |
| --- | --- |
| `cost_cap_usd must be at least ...` | The cap is lower than what one call can reserve. Use the suggested cap, or a cheaper model |
| The run would exceed the global budget | Wait for running simulations to finish, lower the cap, or raise `global_budget_usd` |
| `only pending runs can be launched` | A run starts once. Create a new run |
| A run ended with an error or was interrupted | Read what it recorded in Results, then create a new run. Runs cannot be resumed |
| A run stays `running` after a crash, or a case cannot be deleted | See [Simulations that keep their reservation](#simulations-that-keep-their-reservation) |
| `The stored ... of run ... is not ...` with `The database may be damaged` | A saved run setting or result in the database no longer reads as the app wrote it, usually after a disk fault or a manual edit. The app refuses that run rather than guess. Restore the database from a backup. Other runs are not affected |
| `The stored profile of run ... is incomplete` | The run was saved without all its options. Create the run again |
| `The stored cost cap of run ... is not valid` | Launch with a new cap, `runs launch <run> --cap <usd>`, or create the run again |

## Simulations that keep their reservation

At startup, `lc serve` may print `... simulation(s) still hold their budget reservation, although the process that ran them has ended`, followed by the run IDs and their caps.

**What it means.** The process that ran these simulations stopped before it finished, for example after a crash, a forced quit or a power cut, or a provider call ended without a clear answer. The provider may have charged for that call. So the app keeps each run `running` and keeps its whole cap counted against `global_budget_usd`, on purpose: releasing it could let new runs spend more than the budget allows. The app never releases it on its own.

**What you can do:**

- Read what the run recorded in **Results** before anything else.
- To free the budget and the case, stop `lc serve`, then run `lc runs release <run-id>` in a terminal and type the run ID. The run ends as `errored` and counts its full cap as spent. This cannot be undone. See [Release a stuck run](cli.md#release-a-stuck-run).
- To launch new runs without releasing, raise `global_budget_usd` in Settings, or run `config set global_budget_usd <amount>`, by at least the caps listed.
- The case of such a run [cannot be deleted](privacy.md#delete-a-case) until you release the run. Keep the database as it is. Do not edit the run in the database to free it, because that removes the record of a possible charge.
- If the command refuses and you must remove that case's data now, the only way is to stop Legal Council, [back up](privacy.md#back-up-the-database) and then move the whole `~/.legal-council` folder somewhere private. Legal Council then starts with no cases at all.

**If `lc runs release` refuses:**

| Message | What to do |
| --- | --- |
| Activity less than 5 minutes ago | The run may still be finishing. Wait 5 minutes and try again |
| Times missing or in the future | The computer's clock probably changed. The first attempt is noted. Try again 5 minutes later |
| A process is still running, or cannot be shown to have ended | Stop `lc serve` and any `lc runs launch`. If nothing is running, the system may have given the process ID to another program: restart the computer |
| Another process is working on the run | Try again in a moment |
| Started by an older version | The run has no records that show what it sent, so it cannot be released |

The startup message shows only run IDs and caps, no case data.

## Report a problem

Open an issue with the version (`node dist/cli/index.js version`), your operating system, the Node.js version, and the steps. Use the demo cases, never real documents or keys. Report security problems privately, as the [security policy](../../SECURITY.md) describes.
