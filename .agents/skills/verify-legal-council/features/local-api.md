# Local API

Start the real loopback HTTP API (`lc serve`) and check the three things a client must satisfy: it is healthy, it hands case data to a bearer token, and it refuses requests without one. These are the guards the GUI depends on.

## Sub-features

- `serve-health`: `GET /api/v1/health` answers without a token.
- `serve-cases-authed`: `GET /api/v1/cases` returns the driven case with the token.
- `serve-noauth`: the same route without a token answers `401`.

## How to get to it (user POV)

- CLI: `lc serve --port <port>`.
- HTTP: `curl http://127.0.0.1:<port>/api/v1/...` with `Authorization: Bearer <token>` (token read from the temp HOME's `~/.legal-council/api-token`).

## Driving it with the CLI (`verify.sh --feature local-api`)

Preconditions: fresh temp HOME with a case created, `lc serve` started as a child of the run. The API binds loopback only; the token file is created on first serve.

- Start the real server:
  `$NODE dist/cli/index.js serve --port "$API_PORT" &`
  Wait until `GET /api/v1/health` answers (poll loop in `verify.sh`).
- Read the token and hit health (no auth needed):
  `TOKEN="$(cat "$HOME/.legal-council/api-token")"`
  `curl -s "http://127.0.0.1:$API_PORT/api/v1/health"`
  Evidence: `api-health.json`; expect `{"status":"ok","api_version":"v1","schema_version":19,...}`.
- Authed case list:
  `curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$API_PORT/api/v1/cases"`
  Evidence: `api-cases.json`; expect an object containing `"cases":[{"id":"verify-case",...}]`.
- No token:
  `curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$API_PORT/api/v1/cases"`
  Evidence: `api-noauth-status.txt`; expect exactly `401`.

Side-effect proof: the server wrote `~/.legal-council/api-token` (mode 0600) on first serve; the health `schema_version` matches the `db init` schema version from the CLI phase (both report the migrated schema, currently 19).

## Gotchas

- Every route except `/health` needs the bearer token, compared in constant time; the no-token probe must be a distinct request (not a reused `curl` command that picked up a header).
- `lc serve` binds `127.0.0.1` only; `0.0.0.0` is refused. The Host header must name the loopback address, and a non-allowlisted `Origin` is rejected (`forbidden_origin`). The allowlist is empty unless `lc serve --dev` (which adds Vite dev origins such as `http://localhost:5173`) or `--allow-origin` is passed.
- `POST`/`PUT`/`PATCH`/`DELETE` must send `Content-Type: application/json` (else `415`); a cross-site form cannot make a state change without a refused CORS preflight.
- Kill only the PID this run started (`verify.sh` tracks `API_PID`), never by process name, so other `lc` processes on the machine are untouched.
- The GUI's own Playwright suite (`gui/e2e`) intercepts all `/api/v1` calls with `e2e/support/mock-api.ts`. It proves the GUI against a mock, not this server. This feature proves the real server.
