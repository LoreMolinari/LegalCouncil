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

### Security

- The document parser process can no longer read your files, write files or start programs. This needs Node.js 22.13 or later.
- A simulation worker receives only the key of the provider it uses.
- The web interface blocks inline scripts, scripts from other sites and connections to other servers.
- JSON printed by the CLI escapes every terminal control character.

### Known limitations

- This is an MVP and proof of concept. No lawyer or judge has validated it.
- An interrupted run cannot be resumed. Start a new run instead. If the app stops during a run, that run keeps its budget reserved and its case cannot be deleted.
- Strict-v2 recovery and continuation modules that the application does not expose are experimental.
