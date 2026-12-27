# Legal Council

[Legal Council](./legal-council/README.md) is a local mock-trial simulator for Italian civil and criminal proceedings. Use it to test case arguments against simulated counsel and a judge. It does not predict court rulings or provide legal advice.

> **MVP / proof of concept. Not legal advice.** No lawyer or judge has validated this project: not its procedures, its prompts, its legal texts or its results. Every ruling is simulated by an AI model, has no legal effect and can be wrong. Do not rely on it for a real case.

![A simulated hearing in the courtroom view](./docs/images/courtroom.png)

## How it works

```mermaid
flowchart LR
  A[Upload the case documents] --> B[Draft and review the dossier]
  B --> C[Estimate the cost and set a cap]
  C --> D[Simulate the hearing 1 to 10 times]
  D --> E[Read the simulated rulings]
  E --> F[Compare runs and analyse the case]
```

AI agents play the judge and the parties. They follow the phases of the Italian civil or criminal procedure and write each act in Italian. Several simulations of the same case show which arguments hold up and which do not. The [web interface guide](./legal-council/docs/gui.md) shows every step with screenshots.

## Status

Legal Council is a source-available MVP and proof of concept, before version 1.0. No lawyer or judge has validated it. Interfaces and the database schema can change.

- **Platforms:** developed on macOS and tested in CI on Ubuntu. Windows is untested.
- **Language:** the web interface opens in Italian and has an English option. Cases, procedures and simulated acts are in Italian.
- **Data:** cases stay in a local database. With a provider other than the offline mock, case text is sent to that provider. Read [privacy and local data](./legal-council/docs/privacy.md) before you use real documents.
- **Not supported:** resuming an interrupted run. Internal recovery modules named `strict-v2` that the app does not expose are experimental.

## Try it offline

Use Node.js 22.13 or later, or 24, and npm 11.16.0 or later. From the repository root, run:

```bash
npm run setup:all
npm run demo
```

On Linux, install the `libsecret` development package first (`libsecret-1-dev` on Debian and Ubuntu), because the OS keychain module needs it.

The demo opens the browser with sample cases. It uses an offline mock provider without changing your saved provider settings. It adds demo cases to the local Legal Council database. To open the app without adding demo cases, run `npm run start` instead.

## Documentation

- [Start using Legal Council](./legal-council/README.md) explains the case workflow and how to open the GUI, CLI, and local API.
- [Use the web interface](./legal-council/docs/gui.md) follows a case through every screen.
- [Run a case from the CLI](./legal-council/docs/cli.md) covers case creation, dossier review, simulation, and export, with a list of all commands.
- [Configure a provider](./legal-council/docs/providers.md) covers models, credentials, and cost estimates.
- [Settings, environment variables, and files](./legal-council/docs/configuration.md) lists every setting and where data is stored.
- [Privacy and local data](./legal-council/docs/privacy.md) explains what leaves your device and how to back up the database.
- [Procedures](./legal-council/docs/procedure-definitions.md) lists the phases of the two simulated proceedings.
- [Local API](./legal-council/docs/api-v1.md) is the HTTP contract.
- [Troubleshooting](./legal-council/docs/troubleshooting.md) covers common errors.
- [Architecture](./legal-council/ARCHITECTURE.md) and [contributing](./legal-council/CONTRIBUTING.md) cover the code and development checks. The [glossary](./GLOSSARY.md) explains the terms.

## Repository layout

| Path | Content |
| --- | --- |
| [`legal-council/`](./legal-council/) | The application: CLI, local API, engine, web interface (`gui/`), tests, and guides (`docs/`) |
| [`legal-council/demo-docs/`](./legal-council/demo-docs/README.md) | Invented documents for the two demo cases |
| [`docs/`](./docs/) | Decision records, screenshots, and notes for coding agents |
| [`.design/`](./.design/DESIGN.md) | Design specification of the web interface theme |
| [`.agents/skills/`](./.agents/skills/) | Verification recipes for coding agents |

## Take part

Read [contributing](./legal-council/CONTRIBUTING.md) and the [code of conduct](./CODE_OF_CONDUCT.md). Report vulnerabilities privately, as the [security policy](./SECURITY.md) describes. Changes are listed in the [changelog](./CHANGELOG.md).

## Licence

Copyright (c) 2026 Lorenzo Molinari. This project is **source available**: you can read the code, and noncommercial use is free. Commercial use needs a paid licence.

| Use | Terms |
| --- | --- |
| Personal use, study, research and hobby projects | Free. You may use, change and share it under the [PolyForm Noncommercial License 1.0.0](./LICENSE) |
| Schools, universities, charities and public bodies | Free, under the same licence |
| Companies, law firms, and professionals who use it for their work | Not covered. You need a paid commercial licence first |

To ask for a commercial licence, open an issue in this repository. Do not include confidential information. This table is a summary; the [licence text](./LICENSE) applies. Third-party material keeps its own licence.

## Credits

The web interface theme is adapted from [ThoughtStream on DESIGNmd](https://designmd.ai/chef/thoughtstream). See the [third-party notices](./THIRD_PARTY_NOTICES.md).
