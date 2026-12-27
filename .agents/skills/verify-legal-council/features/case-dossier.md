# Case & dossier

Create a legal case, upload a supporting document, draft a dossier from its text locally (nothing leaves the machine), and finalize it as the prerequisite for running a simulation.

## Sub-features

- `create-case`: make a civil case for the `attore` with a start date.
- `upload-doc`: attach a text document marked `attore` / `claim`.
- `draft-dossier`: build the dossier draft from the document's text with the local pipeline (no AI).
- `finalize-dossier`: lock the dossier so a run can be created.

## How to get to it (user POV)

- CLI: `lc cases create`, `lc cases upload`, `lc cases draft-dossier`, `lc cases finalize-dossier`.
- API (GUI): `POST /cases`, `POST /cases/:caseId/documents/raw`, `POST /cases/:caseId/dossier/draft`, `POST /cases/:caseId/dossier/finalize`.

## Driving it with the CLI (`verify.sh --feature case-dossier`)

Preconditions: fresh temp `HOME`, `db init`, `corpus demo`, mock provider up, `default_provider litellm`.

- Create the case:
  `$NODE dist/cli/index.js cases create civil attore 2024-01-15 --id verify-case`
  Evidence: `case-create.txt`; expect an `ID: verify-case` line and exit 0.
- Upload a text document marked `attore` / `claim`:
  `printf 'Con contratto del 15/01/2024 la societa Alfa ha venduto merci alla societa Beta. ...' > "$TMP_HOME/fattura.txt"`
  `$NODE dist/cli/index.js cases upload verify-case "$TMP_HOME/fattura.txt" --side attore --classification claim`
  Evidence: `doc-upload.txt`; expect `Document uploaded: fattura.txt ... [attore / claim]`.
- Draft the dossier locally (no AI, nothing leaves the machine):
  `$NODE dist/cli/index.js cases draft-dossier verify-case`
  Evidence: `dossier-draft.txt`; expect the `Facts:` section containing the document text under a `## [attore / claim] fattura.txt` heading.
- Finalize:
  `$NODE dist/cli/index.js cases finalize-dossier verify-case`
  Evidence: `dossier-finalize.txt`; expect `Dossier finalized for case verify-case. You can now create and launch simulation runs.`

Side-effect proof: `cases list --json` includes `verify-case` with `dossier_finalized: true` (the doctor step asserts the case id exists).

## Gotchas

- The document must have extractable text; a blank or binary file is refused ("The document has no extractable text..."). Use the `.txt` fixture above.
- Finalizing requires a non-empty `facts`; a case with no document and no draft cannot finalize.
- The dossier cannot be edited once finalized. Reopen it with `POST /cases/:caseId/dossier/reopen` or the GUI if a later step needs a change; the CLI has no reopen command.
- The upload stores a managed copy under the temp HOME's `~/.legal-council/documents/`; the original file path is never returned to the client.
