# Local API v1

`lc serve` starts the local HTTP API. The GUI and CLI use the same services and see the same case data.

## Transport and security

The default address is `http://127.0.0.1:7411/api/v1`. Use `lc serve --port` to pick another port. The server binds only to loopback.

Every response with a body carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

### Authentication

Send `Authorization: Bearer <token>` on every API request except `GET /health`. The server creates the persistent token in `~/.legal-council/api-token` with mode `0600`. Use that token for local CLI and API clients. Do not paste it into the browser or save it in browser storage. `lc room` checks the health proof before sending the token.

For the GUI, open the link printed by `lc serve --gui`. The server creates a new random link key on each start. With `--open`, it opens a private launcher file instead of passing the link in a process argument. The page keeps the key in tab-scoped `sessionStorage`. The key is separate from the persistent token.

The page sends the key to `POST /__local-token` on each load. This endpoint requires a same-origin request with `Sec-Fetch-Site: same-origin`. It returns a bearer token for that server instance. The page keeps the bearer token in memory. An earlier server's key cannot obtain a new token, and a replacement server does not accept the earlier instance's GUI token. An absent or invalid key returns `403 forbidden_gui_key`. Other methods return `405`. GUI responses carry a Content-Security-Policy that allows scripts and connections from the same origin only and forbids framing.

Vite builds the GUI in watch mode. `lc serve --gui` serves the build and API on the same origin. The Vite server does not proxy authenticated API requests or issue GUI tokens.

### Request checks

- **Host header:** must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (blocks DNS rebinding).
- **Origin:** the server accepts a request with an `Origin` header only from its own origin (`http://` plus the `Host` the request names, such as `http://127.0.0.1:7411`) or from the allowlist. The allowlist is empty by default: `lc serve --dev` adds the Vite dev server origins (`http://localhost:5173`, `http://127.0.0.1:5173`), and each `lc serve --allow-origin <origin>` adds one more.
- **Content type:** `POST`, `PUT`, `PATCH` and `DELETE` must send `Content-Type: application/json`, including requests with an empty body (`{}`). The one exception is the raw document upload, which takes `application/octet-stream`. Cross-site requests with these methods are non-simple, so browsers send a CORS preflight first, and the server answers it only for allowed origins; the preflight allows `Authorization`, `Content-Type` and the `X-Document-*` upload headers, and responses expose `Content-Disposition` for downloads.
- **Body limit:** per route. `POST /cases/:caseId/documents` (base64 upload) and `PUT /cases/:caseId/dossier`: 70 MB. `POST /cases/:caseId/documents/raw`: 50 MB. Every other `/api/v1` route: 1 MB. The server checks every `POST`, `PUT`, `PATCH` and `DELETE` body before the route runs, including routes that ignore their body: a larger body, by `Content-Length` or while streaming a body sent without one, answers 413 `payload_too_large`, and a non-empty body that is not a JSON object answers 400 `invalid_json` (the raw upload excepted). An empty body passes this check; a route that needs a body then answers 400 `validation_failed`. The per-file limit is 50 MB.

## Errors

Every error has the same shape. Codes are stable; messages are for people and may change.

```json
{ "error": { "code": "validation_failed", "message": "n_runs must be an integer between 1 and 10" } }
```

| HTTP | `code` | Meaning |
|------|--------|---------|
| 400 | `validation_failed` | A field is missing or invalid |
| 400 | `invalid_json` | The body is not a JSON object |
| 401 | `unauthorized` | Token missing or wrong |
| 403 | `forbidden_host` / `forbidden_origin` | Host or Origin not allowed |
| 403 | `forbidden_gui_key` | `POST /__local-token` without the GUI link key |
| 404 | `not_found` | Unknown route or record |
| 405 | `method_not_allowed` | Route exists with another method (see `Allow`) |
| 409 | `conflict` | State does not allow the change (e.g. editing a finalized dossier, launching a completed run) |
| 409 | `precondition_failed` | Something required is missing (e.g. dossier not finalized, no provider key) |
| 409 | `budget_exceeded` | Launching would take the running simulations over `global_budget_usd` |
| 413 | `payload_too_large` | Body or file over the limit |
| 415 | `unsupported_media_type` | State-changing request without `application/json` |
| 428 | `confirmation_required` | The request needs an explicit confirmation flag (AI drafting, cost of a launch) |
| 500 | `internal_error` | Unexpected; details are in the server log only |

Error messages never include filesystem paths or credentials. A guarded legacy write can return
`409 precondition_failed` when strict evidence exists, its table definitions are incomplete or
altered, or v2 foreign keys are broken. The response
tells the user to stop writers, preserve the database and WAL, and seek inspection; it does not
identify the affected records or authorize deleting them.

## Endpoints

Identifiers are strings. Dates are `YYYY-MM-DD`. Timestamps are ISO 8601 in UTC with a `Z` suffix (for example `2025-03-04T05:06:07.000Z`), including rows an older version stored without a zone.

### Health and settings

| Method | Path | Notes |
|--------|------|-------|
| GET | `/health` | No token. `{ status, api_version, schema_version, version }`. Optional `?challenge=<32 to 128 hex characters>` adds `address` and `port`, the local address (IPv4-mapped prefix `::ffff:` removed) and port of the server socket that accepted the request, never taken from the `Host` header, and `proof`: HMAC-SHA256 of `legal-council-health:<challenge>\|<address>\|<port>` keyed by the token, as hex. Before sending the token, clients check `proof` and that `address` and `port` equal the peer of the socket the answer arrived on, without following redirects. A process squatting the port never gets the token, even if it redirects or relays `/health` to the real server. `lc room` repeats the check on every new connection and sends the token only on a connection that passed it. 400 for a malformed challenge. |
| GET | `/settings` | `config` (effective values), `config_sources` (`environment`/`stored`/`default`), `providers` (`{ id, key_configured, source }`), `disclaimer_acknowledged`, `drafting_model` (the model AI drafting calls: `LEGAL_COUNCIL_MODEL` when set, else `default_model`; `mock` for the mock provider; empty when none is configured), `litellm_base_url_suggestion` (when the host of the effective `litellm_base_url` is `localhost` or ends in `.localhost`, the same address with `127.0.0.1`; otherwise `null`. Such an address is accepted, but show the user a warning before data is sent: it can reach another program on the same port of `::1`). Never returns a key. |
| PUT | `/providers/:provider/key` | Body: `{ "key": "...", "label"?: "..." }`. Stores the key in the server's OS keychain. Write-only. Returns the settings view, never the key. 404 for an unknown provider; 400 for a malformed key (a key must be printable ASCII with no spaces or line breaks, at most 1024 characters) or a label over 200 characters. 409 `precondition_failed` when the OS keychain is unavailable or cannot be written; nothing is stored and the message says to unlock the keychain or set the environment variable. |
| DELETE | `/providers/:provider/key` | Removes the stored key. Returns the settings view. 404 for an unknown provider. 409 `precondition_failed` when the OS keychain cannot delete the key; the key and its record are kept. |
| PUT | `/settings` | Body: `{ "<config key>": "<value>" }`. The server validates the body and rejects invalid values without changing anything. Returns the same view as `GET /settings`, plus `updated`. Keys: `default_provider` (`openai`, `anthropic`, `litellm` or `mock`, the provider that runs use; `mock` runs offline with simulated text and spends no credit), `default_model` (at most 200 characters; required to launch except with `mock`; for LiteLLM, the model name on the proxy), `litellm_base_url` (https, or plain http only for a loopback proxy such as `http://127.0.0.1:4000`; no credentials. Prefer `127.0.0.1` to `localhost`, which can resolve to `::1` first and reach another program on that port), `cost_cap_multiplier` (a plain decimal such as `1.5`, 0 < x ≤ 10), `global_budget_usd` (0 < x ≤ 10000; the total of cost caps allowed across simultaneously running simulations, in all processes). The server rejects a budget below running root reservations with `budget_exceeded`; a process environment override can lower, but not raise, the stored or default budget. All budget and spend figures are **estimates** based on the price table and token counts. They are not provider charges. A request with any invalid value changes nothing. |
| GET | `/procedures` | `{ procedures: [{ id, type, version, label_it }] }`. `type` is the case procedure type the procedure applies to (`civil`, `penal`); estimate and launch reject a procedure whose type differs from the case. |

### Cases

| Method | Path | Body / notes |
|--------|------|------|
| GET | `/cases` | `{ cases: Case[] }` |
| POST | `/cases` | `{ id?, name?, procedure_type: "civil"\|"penal", role, proceeding_start_date }`. Returns 201 with `{ case }`. Also creates the empty dossier. The role must belong to the procedure type and `name` is at most 120 characters; 400 otherwise, and nothing is created. 409 `conflict` when the id exists. |
| GET | `/cases/:caseId` | `{ case }` |
| PATCH | `/cases/:caseId` | `{ name: string \| null }`. Renames or clears the name (max 120 characters). |
| DELETE | `/cases/:caseId` | 204. Erases the case: its dossier, insights, documents and their managed copies, its runs and sub-runs with their transcripts, cost events and outcomes, and the strict-v2 launch records of those runs (dossier snapshot, checkpoints, journal, receipts, settlements). The database rows go in one transaction, then the files. 409 `conflict` while one of its runs is running or still holds its budget reservation, has a strict attempt that has not ended, or is claimed by a worker; nothing is removed. A run whose provider call ended in an uncertain state keeps its reservation, so its case cannot be deleted (see `docs/privacy.md`). 409 `precondition_failed` when the strict schema is incomplete or altered, or strict records link the case to runs of another case. |

`Case`: `{ id, name, procedure_type, role, proceeding_start_date, dossier_finalized, created_at, updated_at }`. `name` is a string or `null`.

Roles: `attore`, `attore_civile`, `resistente`, `difesa`, `pubblico_accusato`, `parte_civile`.

The role must belong to the procedure type:

Civil roles: `attore`, `attore_civile`, `resistente`.

Penal roles: `difesa`, `pubblico_accusato`, `parte_civile`.

### Documents

| Method | Path | Body / notes |
|--------|------|------|
| GET | `/cases/:caseId/documents` | `{ documents: DocumentView[] }` |
| POST | `/cases/:caseId/documents/raw` | The document bytes are the body (`Content-Type: application/octet-stream`). Headers: `X-Document-Filename` (percent-encoded), `X-Document-Side`, `X-Document-Classification`. Returns 201 with `{ document }`. Preferred: one copy of the file in memory. |
| POST | `/cases/:caseId/documents` | `{ filename, side, classification, content_base64 }`. Returns 201 with `{ document }`. Kept for compatibility; it holds several copies of the file in memory. |
| PATCH | `/cases/:caseId/documents/:documentId` | `{ side?, classification? }`. Returns `{ document }`. 409 once the dossier is finalized. |
| DELETE | `/cases/:caseId/documents/:documentId` | 204. Removes the record and the managed copy. 409 once the dossier is finalized. |

- `side` must match the case's procedure type: a `civil` case takes `attore`, `convenuto` or `sistema`; a `penal` case takes `difesa`, `pm`, `parte_civile` or `sistema`. Another side answers 400 `validation_failed` on upload and on `PATCH`, and nothing changes. `classification`: `claim`, `defense`, `evidence`, `submission`, `testimony`, `other`.
- `filename`: the server keeps the last path component, replaces characters other than letters, digits, `.`, `_`, `-` and space with `_`, and shortens a name over 120 characters while keeping its extension.
- Allowed extensions: `.pdf`, `.docx`, `.txt`, `.md`. Content must match the extension (PDF signature, DOCX zip, text without NUL bytes, or starting with a UTF-16 byte order mark; UTF-32 is refused).
- Text encoding: `.txt` and `.md` files may be UTF-8, UTF-16 with a byte order mark (little or big endian), or Windows-1252. The server tries them in that order: a UTF-16 byte order mark decides UTF-16, valid UTF-8 is read as UTF-8, anything else as Windows-1252.
- Limits: 10 documents per case, 50 MB per file, 50 MB per case. The raw route refuses bodies over 50 MB while reading them.
- Text check: the server parses the content before storing it. For a document with no extractable text, it returns 400 `validation_failed` with the message "The document has no extractable text: scanned PDFs are not supported. ...", and stores nothing. Scanned (image-only) PDFs and blank files fail this way. For a PDF it cannot read, it returns 400 `validation_failed` ("The document could not be read: ...").
- The server copies the file into its own documents directory. `DocumentView` has `filename` but no filesystem path.

`DocumentView`: `{ id, case_id, filename, side, classification, size_bytes, created_at }`.

The `document` that the two upload routes return also has `warnings`, a list of codes that is empty when there is nothing to report. The server does not store warnings, so `GET` and `PATCH` do not return them. Clients should ignore codes they do not know.

| Code | Meaning |
|------|---------|
| `possibly_invisible_text` | A DOCX file contains text that a reader may not see: smaller than 4 pt, or nearly the colour of its background. The text is kept and is part of the extracted text. |

### Dossier

| Method | Path | Body / notes |
|--------|------|------|
| GET | `/cases/:caseId/dossier` | `{ dossier: Dossier }` |
| PUT | `/cases/:caseId/dossier` | `{ facts?, issues?, timeline? }`. 409 when finalized. |
| POST | `/cases/:caseId/dossier/draft` | `{ mode: "local" }` (default). Builds a draft from the text of the uploaded documents, using local parsers only. Nothing leaves the machine. 409 when finalized, a simulation is running, or the dossier, its source documents or case inputs change during drafting. 409 `precondition_failed` when the case has no documents, or when the stored file of a document can no longer be read (delete the document and upload it again). |
| POST | `/cases/:caseId/dossier/draft` | AI drafting requires `{ mode: "ai", provider_disclosure_confirmed: true, expected_provider: "<disclosed provider>", expected_base_url: "<disclosed endpoint>", expected_model: "<disclosed model>" }`; use `""` for the offline mock endpoint and `"mock"` as its model. The model is the `drafting_model` of `GET /settings`. Sends extracted text to the configured OpenAI or Anthropic endpoint or LiteLLM proxy; a proxy may forward text elsewhere. Missing confirmation, both destination terms, or `expected_model` returns 428 with the destination and model; a partial provider and endpoint pair returns 400. A different provider, endpoint or model returns 428 before extraction and requires fresh disclosure. 409 when finalized, a simulation is running, another AI draft of the case is running in this server, or the dossier, source documents or case inputs change during drafting. |
| POST | `/cases/:caseId/dossier/finalize` | Requires non-empty `facts`. Sets `finalized`. Required before creating a run. |
| POST | `/cases/:caseId/dossier/reopen` | Clears `finalized`. |

`Dossier`: `{ case_id, facts, issues, timeline, finalized, updated_at }`. The text is plain text with `## [side / classification] filename` headings in drafts.

### Insights

| Method | Path | Body / notes |
|--------|------|------|
| GET | `/cases/:caseId/insights` | `{ insights: Insights }`. 404 until insights are generated, and also when the stored row does not parse (the server treats it as absent). |
| POST | `/cases/:caseId/insights` | No body. Generates insights from the completed runs and stores them, replacing the stored insights; `run_ids` lists exactly the completed runs analyzed. Returns `{ insights: Insights }`. 409 `precondition_failed` when the case has no completed run, or its completed runs have no simulated outcome to analyze; the server deletes the case's stored insights first, so a following GET answers 404. |

The insight content is Italian. The route ignores the body of this request (the API removed the former `language` field because it had no effect on stored output); a non-empty body must still be a JSON object within 1 MB.

### Runs

A run is a parent record with `n_runs` simulated sub-runs. Sub-runs are internal (`<run>-<n>`) and are included in transcripts and outcomes; they are not listed separately.

Statuses: `pending`, `running`, `completed`, `stopped_at_cap`, `stopped` (stopped by the user), `errored`.

| Method | Path | Body / notes |
|--------|------|------|
| GET | `/cases/:caseId/runs` | `{ runs: RunView[] }`, newest first |
| POST | `/cases/:caseId/runs/estimate` | `{ procedure_id, n_runs, profile?, axes?, cost_cap_usd? }` (see Run setup below). `{ estimate }` with `cost_estimate_usd`, `cost_per_run_usd`, `suggested_cap_usd`, `breakdown`, `priced_model`. The estimate counts conditions, rounds, and every participant. It prices estimated token use for the configured model. Direct providers use the frozen rates when available. LiteLLM estimates use catalogue rates and can differ from provider charges. When no model is set, `priced_model` is null and the estimate uses rough default rates. 409 if the dossier is not finalized. 409 `precondition_failed` when `default_provider` is `litellm` and the last part of `default_model` is `mock` (such as `openai/mock`), which the price table would price as free. |
| POST | `/cases/:caseId/runs` | Same body. Returns 201 with `{ run }` in status `pending`. The cap defaults to the suggested cap. 400 for an invalid setup, including a cap below one per-call bound (see Run setup below); nothing is stored. 409 `precondition_failed` when `default_provider` is `litellm` and the last part of `default_model` is `mock` (such as `openai/mock`), which the price table would price as free. Nothing is stored. |
| GET | `/runs/:runId` | `{ run: RunView }` |
| GET | `/runs/:runId/estimate` | `{ estimate }` as above. Prices the saved setup of a pending root run using the current finalized dossier and settings. The result can differ from the estimate saved when the run was created. 404 for an unknown run. 409 if the run is not a pending root or the dossier is not finalized. 409 `precondition_failed` when the run's stored axes or profile are damaged or incomplete, or its stored cost cap is out of range. |
| POST | `/runs/:runId/launch` | `{ confirm_cost: true, cost_cap_usd?, expected_provider, expected_model, expected_base_url }`. The three `expected_*` fields name the destination the client showed when the user confirmed the cost. Send the provider, the model (`mock` for the mock provider), and the endpoint (the LiteLLM proxy URL, the provider's fixed endpoint for `openai` and `anthropic`, or `""` for `mock`). The server returns 400 for an incomplete or malformed destination. It returns 428 `confirmation_required` if cost confirmation is missing, all three destination fields are missing, or the destination changed. No run starts in those cases. Re-estimate and confirm again if the destination changes. Returns 202 with `{ run }` in status `running`. The run continues in the background. 409 if not `pending`. 400 `validation_failed` when the cap (the body's `cost_cap_usd`, else the run's stored cap) is below one per-call bound for the configured model (see Run setup below), or when the body's `cost_cap_usd` is out of range; nothing starts. 409 `precondition_failed` when the run's stored axes or profile are damaged or incomplete, or when its stored cap is out of range and the body has no `cost_cap_usd` to replace it. 409 `precondition_failed` when no model or provider key is configured, when a LiteLLM `mock` model is configured (as for the estimate), or when the OS keychain entry of the run's provider (`default_provider`) cannot be read, or is missing although a key was stored; the server only logs keychain failures for other providers. 409 `budget_exceeded` when the run's cap would take the running simulations over `global_budget_usd`. |
| POST | `/runs/:runId/stop` | Requests a stop at the next act boundary. Returns 202. 404 for an unknown run. 409 if the run is not executing in this server process. |
| GET | `/runs/:runId/results` | `{ results: { run, outcomes, transcript_count, total_spend_usd } }` |
| GET | `/runs/:runId/transcript?limit=&offset=` | `{ entries, total, limit, offset }`. `limit` is an integer from 1 to 1000, default 200. `offset` is a non-negative integer, default 0. Anything else, an empty value included, answers 400 `validation_failed`. |
| GET | `/runs/:runId/transcript?after=&limit=` | Live feed: `{ entries, total, limit, next_after }`, the entries written after cursor `after` (0 for the start) in write order. `after` is a non-negative integer and `limit` follows the rule above; anything else answers 400. Pass `next_after` back to continue. Offset pages follow sub-run order, which shifts while sub-runs run in parallel; use this form for polling. |
| GET | `/runs/:runId/export?format=json\|ndjson\|md\|txt\|pdf` | Text formats return a text body with the matching content type. PDF returns binary `application/pdf`. Every format comes with `Content-Disposition: attachment` and the file name `run-<id>.<format>`. In `md`, text from the run (rulings, transcript) is escaped, so raw HTML, links and images in it show as text; `json`, `ndjson` and `txt` keep it verbatim. Nothing is written to disk. |
| GET | `/runs/compare?left=&right=` | `{ left, right }`, each shaped like `results` above |

Run setup (estimate and create):

- `procedure_id` must name a bundled procedure of the case's procedure type (`civil_ordinary` for a civil case, `penal_dibattimento` for a penal one); 400 otherwise.
- `n_runs` is an integer from 1 to 10, default 3.
- `profile` may hold only `fidelity` (`full`, `compressed`), `medium` (`written`, `oral`, `both`), `judge_role` (`referee`, `active`), `evidence_contest` (boolean) and `length` (`concise`, `standard`, `detailed`). Missing keys take defaults; an unknown key answers 400.
- For a new civil run with `fidelity: compressed`, both parties submit once in a combined supplementary-brief round instead of submitting in three rounds.
- `axes`, when given, replaces the axes derived from the dossier. Each element is `{ kind, derived_value, label, effective_value, prompt_fragment, user_override }` with no other key: `kind` is `judge`, `opposing` or `procedural`, each at most once, `user_override` a boolean, the rest strings. `prompt_fragment` is at most 2000 characters and the other strings at most 200; 400 otherwise. The estimate counts the axis text, which every prompt carries. A pending run created before these limits keeps its axis text: `GET /runs/:runId/estimate` and launch accept it. They refuse stored axes that are not a list, or that have a missing, unknown or repeated field or kind, with 409 `precondition_failed`, naming the run and the axis: the database may be damaged.
- `cost_cap_usd` is greater than 0 and at most 10000. The suggested cap is the estimate times `cost_cap_multiplier` (1.5 when the setting is not a positive number), plus one per-call bound for the configured model, rounded to the cent, at least 0.01 and at most 10000. For `mock` it is 0.01.
- The per-call bound is the most one call of the configured model can reserve before it is sent: the full input limit plus the full output limit at the highest rates of the pricing window, rounded up to the cent. It applies to `openai`, `anthropic` and `litellm` models that can be priced. Creation and launch refuse a lower cap with 400 `validation_failed` and the message `cost_cap_usd must be at least <bound> USD: one <model> call can reserve up to that much before it is sent`.

The API does not support run resume and has no client interface or route for it. Create a new run instead.

For `format=pdf`, `language` is optional and accepts `it` or `en`; the default is `it`. Other values return 400 `validation_failed`. The PDF includes the run summary, generated outcomes, case-level insights when they include this run, recorded transcript actor values, and the complete transcript. Actor values are reproduced as stored and do not verify real identities or roles. Insights are not attributed to either side.

`RunView`: `{ id, case_id, procedure_id, n_runs, status, created_at, started_at, completed_at, cost_estimate_usd, cost_cap_usd, spend_usd, error_message, active_in_this_process, seats }`. `seats` is described under Shapes and appears on every `RunView`: detail, list, create and launch, `results.run` and both sides of compare. `spend_usd` is the **estimated** spend recorded so far across the run's sub-runs and updates while the run is active. Cost events are authoritative per sub-run when present; a sub-run with no cost events falls back to legacy outcome spend. It is not reconciled with the provider invoice.

`results.outcomes`: each outcome is `{ id, procedure_id, normalized_outcome, fatti, diritto, motivazione, dispositivo, penal_part, total_spend_usd, labelled_simulata }`, where `id` is the sub-run id (`<run>-<n>`).

`outcome`: `{ id, procedure_id, normalized_outcome, fatti, diritto, motivazione, dispositivo, penal_part, total_spend_usd, labelled_simulata: true }`. Every outcome is a simulation; clients must present the text as simulated.

`normalized_outcome`: `favourable`, `partial`, `unfavourable`, `not_applicable`. The label is for the case's side: for a `resistente` or `difesa` case a granted claim or a conviction reads `unfavourable`.

## Shapes

`Insights`: `{ id, case_id, run_ids: string[], strengths, weaknesses, actionable_points, generated_at }`. `strengths` items are `{ id, title, description, legalBasis, confidence }` (confidence: `ALTO`, `MEDIO` or `BASSO`). `weaknesses` items are `{ id, title, description, risk, mitigation }` (risk: `low`, `medium`, `high` or `critical`). `actionable_points` items are `{ id, title, description, timeline, confidence, costEstimate? }`. These are parsed JSON values from the template analysis. Show them as data, not as legal advice.

`TranscriptEntry` (from `/runs/:runId/transcript`): `{ id, run_id, sequence, actor, act_type, content, is_ai_generated, phase_id, turn_act, timestamp, seat }`. `run_id` is the sub-run that produced the act. `seat` equals the stored `actor` string exactly, in both offset and cursor pagination; all other fields and the cursor semantics are unchanged. `(run_id, seat)` identifies an entry's participation. `act_type` is `written`, `oral` or `ruling`. `content` is simulated text.

`Seat` (each element of `RunView.seats`): `{ id, kind, optional, sub_run_ids }`. `seats` is a read-time projection, not stored state, and it is parent-level metadata. The server computes it from the run's procedure and the actors in the complete stored transcript of the parent run and its sub-runs; it does not depend on a transcript page or a client's retained entries.
- `id` is the stored actor string, which is also `TranscriptEntry.seat`.
- `kind` is the procedure role's kind (`party_counsel`, `judge`, `prosecutor`, `party`, `expert` or `witness`), or `unknown` for an actor the procedure does not define.
- `optional` is the procedure role's `optional` flag; `false` for `unknown`.
- `sub_run_ids` lists the sub-runs with at least one recorded entry from that actor, in sub-run order (`<run>-2` before `<run>-10`). It is empty for a required role that has not acted yet.
- `seats` contains every non-optional role of the procedure, each optional role observed in at least one sub-run, and every observed actor the procedure does not define. Known seats follow the procedure's `roles` order; `unknown` seats follow in raw actor-id order (code-unit comparison).
- The server matches the procedure by the run's stored procedure id and version together. If it is missing, unreadable or a different version, the server does not substitute another version, so every observed actor becomes an `unknown` seat and the read still succeeds. The server does not detect a definition edited without a version bump.
- A seat is a simulated procedural role, not a verified person.

`CostBreakdown` entries (estimate `breakdown`): `{ role, cost_usd, turns }`, one per procedural role; `turns` counts calls across all simulated runs. All amounts are USD.

## Provider keys

`lc keys set <provider>` and `PUT /providers/:provider/key` store keys in the OS keychain. Keys can also come from `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `LITELLM_API_KEY`. The API accepts a key only on that write-only route and never returns one. `GET /settings` reports only `key_configured` and `source`.

## Compatibility

- Breaking changes need a new version prefix (`/api/v2`).
- Adding optional request fields, response fields, and routes is compatible.
- Error codes are stable. Do not match on message text.
