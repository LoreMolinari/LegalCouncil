# Demo documents for Legal Council

Mock Italian legal documents for testing the Legal Council simulator. People, companies,
facts and addresses are invented. Companies are named `ESEMPIO`, people carry the traditional
placeholder names of Italian law teaching (Tizio, Caio, Sempronio), street addresses are `Via Esempio N`,
and tax codes, IBANs and register numbers are blanked.

## Case 1: Civil contract dispute (civil rito ordinario)

A contract dispute between ALFA ESEMPIO S.R.L. and BETA ESEMPIO S.P.A. over a custom ERP software delivery.

| #   | File                                | Side        | Classification | Description                                                          |
| --- | ----------------------------------- | ----------- | -------------- | -------------------------------------------------------------------- |
| 01  | `01-atto-citazione.txt`             | `attore`    | `claim`        | ALFA ESEMPIO S.R.L. claims contract termination and €225,000 damages |
| 02  | `02-comparsa-risposta.txt`          | `convenuto` | `defense`      | BETA ESEMPIO S.P.A. denies wrongdoing and offers remediation         |
| 03  | `03-perizia-cta.txt`                | `convenuto` | `evidence`     | Technical expert report on software compliance                       |
| 04  | `04-dichiarazione-direttore-it.txt` | `attore`    | `testimony`    | IT Director's witness statement                                      |
| 05  | `05-pec-risposta.txt`               | `convenuto` | `submission`   | BETA ESEMPIO's formal response offering remediation                  |
| 06  | `06-specifiche-contrattuali.txt`    | `attore`    | `evidence`     | Contract technical specifications                                    |

**Key disputes**:

- The IVA automatic update (art. 3.2.a) is manual, not automatic.
- FatturaPA v2.0.0 was not yet mandatory at delivery time.
- The bank integration is technically done, but the SSL certificates were missing (the client's obligation, art. 8.3).
- Performance is within contractual limits (2.8s vs 5.0s max).
- Phase 2 (warehouse) has not started because ALFA ESEMPIO delayed the Phase 1 validation.

## Case 2: Penal fraud (penale dibattimento)

Criminal proceedings against Stico, IT Director of GAMMA ESEMPIO S.R.L., for financial fraud via a shell company (DELTA ESEMPIO S.R.L.).

| #   | File                            | Side     | Classification | Description                                     |
| --- | ------------------------------- | -------- | -------------- | ----------------------------------------------- |
| 07  | `07-attacco-pubblico-frode.txt` | `pm`     | `claim`        | Prosecution brief concerning €185,000 fraud     |
| 08  | `08-dichiarazione-socio.txt`    | `pm`     | `testimony`    | Minor partner testimony                         |
| 09  | `09-difesa-penal-frode.txt`     | `difesa` | `defense`      | Defense brief concerning services and approvals |

**Key disputes**:

- Were IT services actually rendered or purely fabricated?
- Did Stico have the "dirigente" quality for aggravated fraud?
- Was the dolo (intent) present, or merely negligence?
- Prescription: some facts predate the 3-year limit

## How to use

From `legal-council/`, build the CLI and seed both cases:

```bash
npm run build
node dist/cli/index.js demo seed
node dist/cli/index.js config set default_provider mock
node dist/cli/index.js runs launch <run-id> --yes
```

The seed command prints the run IDs, uploads the documents with the sides and
classifications above, drafts and finalizes each dossier locally, and loads
the demo corpus (`data/corpus/`). The demo corpus laws are named `Codice Civile (testo
dimostrativo)` and `Codice Penale (testo dimostrativo)`: their article numbers follow the codes,
but every text is an invented paraphrase, not the statute. Use `demo seed --case civil` or `--case penal` to seed one
case. Replace `<run-id>` with the printed ID; the mock provider uses no network
or provider credentials.
