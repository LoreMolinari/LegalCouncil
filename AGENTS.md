# Legal Council

## Agent skills

### Issue tracker

Issues live in GitHub Issues for this repository. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the default label vocabulary: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: one `GLOSSARY.md` at the repo root. No decision records are published. See `docs/agents/domain.md`.

### Architecture map

The authoritative map of modules, entry points, data storage, secret handling, and test commands is `legal-council/ARCHITECTURE.md`. Read it before changing module boundaries or the database. No current delivery plan is maintained in this repository.

### Which document is what

- **Current:** `legal-council/ARCHITECTURE.md` (the one architecture description, with the dependency rules), `legal-council/README.md` (use), `legal-council/CONTRIBUTING.md` (rules), `legal-council/docs/api-v1.md` (the API contract), `legal-council/INTEGRATION.md` (design notes on the seams).
- **User guides** (in `legal-council/docs/`): `gui.md`, `cli.md`, `configuration.md`, `providers.md`, `privacy.md`, `procedure-definitions.md`, `troubleshooting.md`. Update the matching guide when behaviour, a command, or a setting changes. Screenshots are in `docs/images/`.
- **Plans:** No active delivery or simplification plan is maintained in this repository.
