# Legal Council

Legal Council simulates Italian civil and criminal proceedings. AI agents play the judge and counsel. Review the arguments and simulated ruling to prepare for a case. The results have no legal effect and do not predict a real ruling.

> **MVP / proof of concept.** No lawyer or judge has validated this project or its results. Do not rely on it for a real case.
>
> **Source available.** Free for noncommercial use. Companies and professionals need a [paid licence](../README.md#licence).

## Install and open the GUI

Use Node.js 22.13 or later, or 24, and npm 11.16.0 or later. The `.nvmrc` pins Node 24. If Node 22 came with npm 10, upgrade npm before installing dependencies.

```bash
cd legal-council
npm run setup:all
npm start
```

To try sample cases without a provider key, use `npm run demo` instead of `npm start`. The demo uses the offline mock provider and adds sample cases to your local database. It does not change your saved provider settings.

If the browser does not connect, open the latest GUI link printed in the terminal. Restarting the server creates a new link. Do not paste the persistent API token into the browser. Press Ctrl+C in the terminal to stop the server.

## Work through a case

1. Create a case. Choose the procedure, your role, and the proceeding start date.
2. Upload documents. Assign each document to the side that submitted it.
3. Draft the dossier locally or ask an AI provider to draft it. Review the facts, legal issues, and timeline. Finalize the dossier when it is ready.
4. Set up a run. One run can contain several simulations of the same case. Review the provider, cost estimate, and cap before you start.
5. Follow the transcript in the courtroom. After the run, read the simulated ruling, compare runs, or export the results.

The [web interface guide](./docs/gui.md) shows these steps with screenshots.

The app stores cases and results in local SQLite. It sends dossier text to the configured provider during a non-mock run. AI drafting can send extracted document text after you confirm the destination. See [privacy and local data](./docs/privacy.md) before using real case documents.

## Use the CLI or local API

Run the CLI from `legal-council/` after building the app:

```bash
node dist/cli/index.js --help
```

Follow the [CLI guide](./docs/cli.md) for a full offline case, or start the local HTTP API:

```bash
node dist/cli/index.js serve
```

The default API address is `http://127.0.0.1:7411/api/v1`. See the [HTTP contract](./docs/api-v1.md) for authentication, requests, and errors.

## Find the right document

| If you want to | Read |
| --- | --- |
| See every screen of the web interface | [Web interface guide](./docs/gui.md) |
| Run a case, follow it in the terminal, export results, or look up a command | [CLI guide](./docs/cli.md) |
| Set up OpenAI, Anthropic, LiteLLM, or the offline mock | [Provider setup](./docs/providers.md) |
| Look up a setting, an environment variable, or a file location | [Configuration](./docs/configuration.md) |
| Solve an error | [Troubleshooting](./docs/troubleshooting.md) |
| Check what leaves your device or back up its database | [Privacy and local data](./docs/privacy.md) |
| Call the local HTTP API | [API contract](./docs/api-v1.md) |
| See the phases of a procedure, the run options, or edit a definition | [Procedure definitions](./docs/procedure-definitions.md) |
| Build or test the project | [Contributing](./CONTRIBUTING.md) |
| Understand storage, launch, or the GUI implementation | [Architecture](./ARCHITECTURE.md) and [integration notes](./INTEGRATION.md) |
