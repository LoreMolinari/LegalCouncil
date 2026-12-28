# Privacy and local data

## Data handling

```mermaid
flowchart TB
  subgraph local [Your computer]
    D[Uploaded files] --> X[Extracted text]
    X -->|local draft| S[Dossier]
    S --> DB[(SQLite)]
  end
  X -->|"AI draft, after you confirm"| P[AI provider or proxy]
  S -->|simulation| P
```

| Data | Where it goes |
| --- | --- |
| Case records, dossiers, and run results | Local SQLite. The app does not sync cases to the cloud. |
| Uploaded files | The app keeps a managed copy under `~/.legal-council/documents/`. It does not send the original file to a provider. |
| Dossier text during a run | The app sends facts, legal issues, and the timeline to the configured provider. The mock provider stays offline. |
| Extracted document text during AI drafting | The app sends the text to the endpoint you confirm. A LiteLLM proxy may forward it. Local drafting and the mock provider do not send it. |
| Provider keys | The app uses the OS keychain or the session environment. SQLite stores a hash and label, not the key. |

You control the case documents you add. Simulated rulings are not legally binding. Legal Council labels AI-generated outputs and provides a client-information template. These measures do not replace your own assessment of disclosure duties or professional responsibility.

## Computers shared with other users

If you use a LiteLLM proxy on this computer, set its address with `127.0.0.1`, not `localhost`. Another program, also one of another user, can listen on the same port of the other loopback address and receive the case data and the proxy key. The app warns about such an address but does not refuse it. See [LiteLLM on this computer](providers.md#litellm-on-this-computer).

`lc serve` uses the fixed port 7411 unless you choose another. While it is stopped, another user of the same computer can run a server on that port. If you open the address at that time, for example from an old tab, their page can leave a service worker in your browser. That worker could later read the key in your GUI link.

On a shared computer, use a random free port, which makes a new browser origin each time:

```bash
lc serve --gui --open --port 0
```

The GUI then starts without its saved browser preferences, and `lc room` needs `--api` with the printed address. Open only the link that `lc serve` prints.

## Back up the database

Use SQLite's backup command to take a consistent copy of `~/.legal-council/legal-council.db`, including changes in the write-ahead log:

```bash
mkdir -p "$HOME/legal-council-backups"
sqlite3 "$HOME/.legal-council/legal-council.db" \
  ".backup '$HOME/legal-council-backups/legal-council-$(date +%Y%m%d-%H%M%S).db'"
```

Back up the `~/.legal-council/documents/` directory separately. The SQLite copy contains document records, not the uploaded files. Keep both backups private. Stop Legal Council before replacing a database or its managed documents.

## Delete a case

Delete a case at the bottom of its page in the web interface, or with `DELETE /api/v1/cases/<case>`. The CLI has no command for this.

Case deletion removes its database rows and attempts to remove its managed file copies. It leaves original uploads, exports, and backups alone. The app refuses deletion if a run still holds a reservation, an attempt has not ended, or the case's run records are linked to another case in a way that prevents safe erasure. An uncertain provider call can leave its reservation in place until you [release the run](cli.md#release-a-stuck-run).

After SQLite commits the deletion, the app tries to truncate the write-ahead log. Another connection can block that step. The app warns if older page versions may remain. It also attempts a one-time `VACUUM` to remove free-space residue from earlier versions. The app skips that operation while a simulation is running and tries again on a later deletion if needed. See [case erasure in the architecture map](../ARCHITECTURE.md#data) for implementation details.
