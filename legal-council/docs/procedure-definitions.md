# Procedure definitions

Legal Council loads the civil and criminal procedures from [the bundled definitions](../data/procedures/definitions.yaml). The local API and CLI use these bundled files for run setup. They do not load custom procedures from your home directory.

[`src/types/engine.ts`](../src/types/engine.ts) defines the TypeScript types. [`src/core/procedures/validator.ts`](../src/core/procedures/validator.ts) checks the definitions before run setup. Edit a bundled definition in a development checkout and run the procedure tests before using it.

## Bundled procedures

Each phase below is played in order. A turn with several roles is one act per role.

### `civil_ordinary`: civil ordinary procedure, single judge

Based on the c.p.c. after the Cartabia reform. Roles: `attore`, `convenuto`, `giudice`.

| Phase | Articles | Medium | Acts |
| --- | --- | --- | --- |
| `costituzione_attore` | 165 | written | Plaintiff enters an appearance |
| `comparsa_risposta` | 166-167 | written | Defendant answers |
| `verifiche_preliminari` | 171-bis | ruling | Judge issues a decree |
| `memorie_integrative` | 171-ter | written | Both sides file briefs in three rounds (one combined round when compressed) |
| `prima_udienza` | 183, 185 | oral | Free questioning, attempt to settle, evidence order. The judge also asks questions with `judge_role: active` |
| `istruttoria` | 188 ff. | oral | Both sides propose evidence. With `evidence_contest`, they also object to it |
| `precisazione_conclusioni` | 189 | written | Both sides state their conclusions |
| `comparse_conclusionali` | 189 | written | Closing briefs and replies |
| `decisione` | 281-quinquies | ruling | Judge issues the simulated sentenza |

### `penal_dibattimento`: first-instance criminal trial, single judge

Based on book VII of the c.p.p. Roles: `pubblico_ministero`, `difesa_imputato`, `imputato`, `giudice`, and the optional `difesa_parte_civile`. No phase currently gives `difesa_parte_civile` a turn.

| Phase | Articles | Medium | Acts |
| --- | --- | --- | --- |
| `costituzione_parti` | 484 | oral | Judge checks that the parties are present |
| `apertura_lettura` | 492 | oral | Judge opens the trial and reads the charge |
| `questioni_preliminari` | 491 | oral | Prosecutor and defence raise objections, judge rules |
| `ammissione_prove` | 495, 190 | ruling | Judge admits the evidence |
| `istruttoria_dibattimentale` | 494-507 | oral | Defendant's statement, examination, cross-examination. Objections with `evidence_contest`, judge's questions with `judge_role: active` |
| `chiusura_istruttoria` | 524 | ruling | Judge closes the evidence phase |
| `discussione_finale` | 523 | oral | Closing speeches, replies, the defendant's last word |
| `camera_di_consiglio` | 525-527 | ruling | Deliberation. It is not shown in the transcript |
| `lettura_dispositivo` | 545 | ruling | Judge reads the simulated sentenza |

With the default options, one simulation records 23 acts in the civil procedure and 16 in the criminal one.

## Run options

Set these for each run with the options of `runs create` or the API field `profile`. The web interface uses the defaults.

| Option | Values | Default | Effect |
| --- | --- | --- | --- |
| `fidelity` | `full`, `compressed` | `full` | `compressed` joins the three rounds of civil briefs into one |
| `medium` | `written`, `oral`, `both` | `both` | How acts other than rulings are recorded. `both` records them as written |
| `judge_role` | `referee`, `active` | `referee` | `active` adds the judge's own questions |
| `evidence_contest` | on, off | off | Adds the objections to evidence |
| `length` | `concise`, `standard`, `detailed` | `standard` | Asks for shorter or longer acts and scales the cost estimate |

Each run also has three variation axes, derived locally from the dossier: the judge's temperament (`judge`), the opponent's strategy (`opposing`), and the procedural framing (`procedural`). They shape the prompts. `runs create --axes <json>` or the API field `axes` overrides them. Custom axes take each kind at most once, with exactly the fields listed in [Run setup](api-v1.md#runs); a `prompt_fragment` may hold up to 2000 characters and the other texts up to 200. The estimate counts their text.

## Schema

```yaml
procedure:
  id: string                    # Unique identifier (e.g. "civil_ordinary")
  type: civil | penal            # Must match the case type at run setup
  version: integer              # Procedure definition version
  label_it: string              # Italian display label
  applies_if: string            # Date condition (e.g. ">= 2023-02-28")
  law_basis: string             # Legal reference (e.g. "c.p.c. post-Cartabia")
  legal_areas_hint: string[]    # Legal area tags

  roles:
    - { id: string, kind: string, selectable: boolean, optional?: boolean, note?: string }

  phases:
    - id: string
      ref: string               # Article reference (e.g. "art. 165")
      medium: written | oral | ruling
      fidelity: string[]        # [full] or [full, compressed]
      turns:
        - actor: string | string[]
          act: string
          schema?: string
          when?: string         # Conditional expression
          optional?: boolean

      # For simultaneous submissions:
      simultaneous?: boolean
      rounds?:
        - { t_minus_days: number, content: string }
      compressed?: string       # "one combined round" combines the listed rounds for a new compressed run
      visible_in_transcript?: boolean

  outcome:
    raw: string                 # Output type (e.g. "Sentenza_civile")
    presentation_sections: string[]
    dispositivo?: string[]      # Can also separate conviction and acquittal values
    normalized: string[]        # informational: only its presence is validated. Runs store
                                # favourable | partial | unfavourable | not_applicable
```
