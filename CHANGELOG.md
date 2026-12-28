# Changelog

Notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

First public version (planned as 0.1.0).

### Added

- Simulation of Italian civil and criminal proceedings, with AI agents as judge and counsel.
- Web interface, command line and local HTTP API over one local SQLite database.
- OpenAI, Anthropic and LiteLLM providers, and an offline mock provider.
- Case documents, reviewed dossiers, cost estimates and caps, run comparison and exports.
- Demo cases with placeholder parties (`ALFA ESEMPIO S.R.L.`, Tizio, Caio) and invented facts.
- Guides for the web interface, commands, settings, procedures and common errors.
- Free for noncommercial use under the PolyForm Noncommercial License 1.0.0. Commercial use needs a paid licence.

### Changed

- `runs launch` without `--yes` shows the provider, model, endpoint and cap, then asks you to type the cap. Without a terminal it refuses, so scripts need `--yes`.
- AI drafting asks you to confirm the model as well as the provider and endpoint. The command line needs `--expected-model`, and the API needs `expected_model`.
- The API refuses a transcript `limit` outside 1 to 1000 instead of adjusting it.
- Provider keys may have to be entered again: the OS keychain is now read through another library, and stored keys are not copied. You can delete the old `legal-council` entries in the system's keychain tool.
- Installing on Linux no longer needs the `libsecret` development package. Storing a key still needs a running Secret Service, such as GNOME Keyring or KWallet.
- `lc serve` names runs that still hold their budget after their process ended.
- `lc runs release` frees the budget of such a run after you type its ID, and counts its full cap as spent.
- The app warns about a LiteLLM address with `localhost` and suggests `127.0.0.1`. The address keeps working.
- Uploading a Word file warns when some text may be invisible to a reader, because it is tiny or in the colour of its background. The text is kept.

### Security

- The document parser process can no longer read your files, write files or start programs. This needs Node.js 22.13 or later.
- A simulation worker receives only the key of the provider it uses.
- The web interface blocks inline scripts, scripts from other sites and connections to other servers.
- JSON, error messages and summaries printed by the CLI escape every terminal control character.
- `lc serve` prints the address it is bound to, so a `localhost` link cannot lead to another program.
- LiteLLM addresses with a query, a fragment or a backslash are refused, and provider calls do not follow redirects.
- Markdown exports escape HTML, links and images that come from documents or from the AI.
- Word files are read from the part that Word itself shows, without text hidden directly or by a style.
- Files, keys and provider replies are read with a size limit.

### Known limitations

- This is an MVP and proof of concept. No lawyer or judge has validated it.
- An interrupted run cannot be resumed. Start a new run instead. If the app stops during a run, that run keeps its budget reserved and its case cannot be deleted until you release the run.
- Strict-v2 recovery and continuation modules that the application does not expose are experimental.
