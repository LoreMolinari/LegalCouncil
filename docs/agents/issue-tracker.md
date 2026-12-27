# GitHub issue tracker

Issues and specs for this repo live in GitHub Issues. Use the `gh` CLI from inside a clone; it infers the repository from the remote.

## Conventions

- **Create:** `gh issue create --title "..." --body-file <file>`
- **Read:** `gh issue view <number> --comments`
- **List:** `gh issue list --state open --json number,title,labels`
- **Comment:** `gh issue comment <number> --body-file <file>`
- **Triage:** `gh issue edit <number> --add-label "..."` with the labels in `triage-labels.md`

Never put case documents, API keys, or a real database in an issue. Report vulnerabilities as `SECURITY.md` describes, not in an issue.

## When a skill says "publish to the issue tracker"

Create a GitHub issue, after the user confirms: issues in this repository are public.

## When a skill says "fetch the relevant ticket"

Run `gh issue view <number> --comments`.

## Local scratch files

`.scratch/` is ignored by git. Skills may write temporary evidence there; it is not an issue tracker.
