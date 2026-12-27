import type { CaseRole, NormalizedOutcome } from '../types/domain.js';

// Labels here are oriented to the claim or accusation: `favourable` means the claim was granted
// or the defendant convicted. `outcomeForRole` turns that into the label for the user's side.

type Polarity = 1 | -1;
/** A classified label; `not_applicable` is only a storage placeholder. */
export type ClassifiedOutcome = Exclude<NormalizedOutcome, 'not_applicable'>;

/** Verbs and nouns that decide the claim; each stem matches every inflection. */
const DECISIVE: ReadonlyArray<[RegExp, Polarity]> = [
  [/^accogli|^accolt/, 1],
  [/^rigett/, -1],
  [/^respin/, -1],
  [/^assol(?!ut)/, -1],
  [/^proscio/, -1],
  [/^inammissibil/, -1],
  [/^infondat/, -1],
  [/^improcedibil/, -1],
  [/^estint/, -1],
];
const CONVICTION = /^condann/;

/** Findings that count only in a clause without a decisive verb: they often just name the claim. */
const DESCRIPTIVE = /^(?:accert|riconosc|risarc|responsabil|colpevol)/;

const NEGATORS = /^(?:non|né|nessun\w*|esclu\w*)$/;
/** "non definitivamente pronunciando" is a formula, not a negation of the ruling verb. */
const NEGATION_BARRIER = /^(?:pronunciand|definitivament)/;
const NEGATION_WINDOW = 4;
const CLAIMANT = /^(?:attor|attric|ricorrent|querelant|istant)/;
const DEFENDANT = /^(?:convenut|imputat|resistent|accusat)/;
/** "rigetta ogni altra domanda" is boilerplate after the main decision. */
const OTHER_CLAIMS_REVISION_3 = /^(?:altr|ulterior|restant)/;
/** Rejected objections and instances ("rigetta l'eccezione di prescrizione") are not the claim. */
const OTHER_CLAIMS = /^(?:altr|ulterior|restant|contrari|eccezion|istanz)/;
/** A participle or adjective follows what it rejects: "ogni eccezione rigettata". */
const TRAILING_REJECTION = /^(?:rigettat|respint|infondat|inammissibil|improcedibil)/;
/** "condanna Caio a corrispondere all'attrice": the party after the preposition is paid. */
const INDIRECT_OBJECT = /^(?:a|ad|al|all|alla|allo|alle|ai|agli)$/;
/** "il danno subito dall'attore": the party after "da" suffered the harm, it is not ordered. */
const AGENT = /^(?:da|dal|dall|dalla|dallo|dai|dagli|dalle)$/;
/** A passive order's subject sits before the verb, but not across a coordinated clause. */
const SUBJECT_BARRIER = /^(?:e|ed)$/;
/** Dots inside these abbreviations ("art. 91 c.p.c.") do not end a sentence. */
const ABBREVIATION =
  /(?<!\p{L})(?:c\.p\.c|c\.p\.p|c\.p|c\.c|s\.r\.l|s\.p\.a|s\.a\.s|s\.n\.c|artt?|nn?|co)\./giu;

function words(clause: string): string[] {
  return clause
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
}

function negated(tokens: string[], index: number): boolean {
  for (let i = index - 1; i >= Math.max(0, index - NEGATION_WINDOW); i--) {
    if (NEGATION_BARRIER.test(tokens[i])) return false;
    if (NEGATORS.test(tokens[i]) && !noProceedings(tokens, i)) return true;
  }
  return false;
}

/** "non luogo a procedere" and "non doversi procedere" end the case against the defendant. */
function noProceedings(tokens: string[], index: number): boolean {
  return tokens[index] === 'non' && ['luogo', 'doversi'].includes(tokens[index + 1] ?? '');
}

/**
 * Each revision's rules. Stored histories replay under the revision that labelled them, so a
 * released revision never changes. `beneficiary` marks a party named within two words after it
 * as one the order is not against ("in favore dell'attore"); `phrasings` holds the revision-4
 * rules: indirect objects, a passive subject after the verb, an active order whose party sits in
 * a later clause, abbreviation dots and rejected trailing objections. `agents` holds the
 * revision-5 rules: a party after "da" is skipped and a passive order reads its subject first.
 */
type Rules = {
  readonly beneficiary?: RegExp;
  readonly sentenceLookback: boolean;
  readonly otherClaims: RegExp;
  readonly phrasings: boolean;
  readonly agents: boolean;
};
const CURRENT: Rules = {
  beneficiary: /^favore$/,
  sentenceLookback: true,
  otherClaims: OTHER_CLAIMS,
  phrasings: true,
  agents: true,
};
const REVISION_4: Rules = { ...CURRENT, agents: false };
const REVISION_3: Rules = {
  beneficiary: /^(?:favore|carico)$/,
  sentenceLookback: true,
  otherClaims: OTHER_CLAIMS_REVISION_3,
  phrasings: false,
  agents: false,
};
const REVISION_2: Rules = {
  sentenceLookback: false,
  otherClaims: OTHER_CLAIMS_REVISION_3,
  phrasings: false,
  agents: false,
};

function partyAt(tokens: string[], index: number, rules: Rules): Polarity | undefined {
  const { beneficiary } = rules;
  if (beneficiary && tokens.slice(Math.max(0, index - 2), index).some((t) => beneficiary.test(t)))
    return undefined;
  if (rules.phrasings && INDIRECT_OBJECT.test(tokens[index - 1] ?? '')) return undefined;
  if (rules.agents && AGENT.test(tokens[index - 1] ?? '')) return undefined;
  if (DEFENDANT.test(tokens[index])) return 1;
  if (CLAIMANT.test(tokens[index])) return -1;
  return tokens[index] === 'parte' && tokens[index + 1] === 'civile' ? -1 : undefined;
}

/** The earlier and later clauses of the sentence a clause belongs to. */
type Around = { readonly before: string[]; readonly after: string[] };

function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from) }, (_, k) => from + k);
}

/** Where to look for the party ordered, as token lists with the indexes in search order. */
function searchOrder(
  tokens: string[],
  index: number,
  around: Around,
  rules: Rules,
): Array<[string[], number[]]> {
  if (!/^condannat/.test(tokens[index])) {
    const context = rules.phrasings ? [...tokens, ...around.after] : tokens;
    return [[context, range(index + 1, context.length)]];
  }
  const back = [...around.before, ...tokens.slice(0, index)];
  const backward: [string[], number[]] = [back, range(0, back.length).reverse()];
  const forward: [string[], number[]] = [tokens, range(index + 1, tokens.length)];
  if (!rules.phrasings) return [backward];
  return rules.agents
    ? [[tokens, subjectRange(tokens, index)], forward, backward]
    : [forward, backward];
}

/** The tokens before a passive verb in its own clause, nearest first, up to a coordination. */
function subjectRange(tokens: string[], index: number): number[] {
  const order: number[] = [];
  for (let i = index - 1; i >= 0 && !SUBJECT_BARRIER.test(tokens[i]); i--) order.push(i);
  return order;
}

/**
 * An order against the claimant, for example to pay costs, defeats the claim. An active order
 * ("condanna, altresì, l'attore") reads forward through the rest of its sentence. A passive order
 * reads its subject in its own clause ("il convenuto è condannato a pagare l'attore"), then its
 * own clause forward ("è condannato il convenuto"), then looks back over the sentence
 * ("l'attore, soccombente, è condannato").
 */
function conviction(tokens: string[], index: number, around: Around, rules: Rules): Polarity {
  for (const [context, order] of searchOrder(tokens, index, around, rules)) {
    for (const i of order) {
      const party = partyAt(context, i, rules);
      if (party !== undefined) return party;
    }
  }
  return 1;
}

/** "rigetta ogni altra domanda" or "ogni eccezione rigettata" does not decide the claim. */
function otherClaim(tokens: string[], index: number, rules: Rules): boolean {
  const near = tokens.slice(index + 1, index + 4);
  if (rules.phrasings && TRAILING_REJECTION.test(tokens[index]))
    near.push(...tokens.slice(Math.max(0, index - 3), index));
  return near.some((t) => rules.otherClaims.test(t));
}

function decisive(
  tokens: string[],
  index: number,
  around: Around,
  rules: Rules,
): Polarity | undefined {
  const token = tokens[index];
  if (noProceedings(tokens, index)) return -1;
  let polarity: Polarity | undefined = CONVICTION.test(token)
    ? conviction(tokens, index, around, rules)
    : DECISIVE.find(([stem]) => stem.test(token))?.[1];
  if (polarity === undefined) return undefined;
  if (polarity < 0 && otherClaim(tokens, index, rules)) return undefined;
  if (negated(tokens, index)) polarity = -polarity as Polarity;
  return polarity;
}

function clauseSignals(
  tokens: string[],
  around: Around,
  rules: Rules,
): { signals: Polarity[]; partial: boolean } {
  const signals = tokens.flatMap((_, i) => decisive(tokens, i, around, rules) ?? []);
  if (signals.length)
    return {
      signals,
      partial: tokens.some(
        (t, i) => /^parzial/.test(t) || (t === 'in' && tokens[i + 1] === 'parte'),
      ),
    };
  const descriptive = tokens.flatMap((token, i): Polarity[] =>
    DESCRIPTIVE.test(token) ? [negated(tokens, i) ? -1 : 1] : [],
  );
  return { signals: descriptive, partial: false };
}

/** Classifies a dispositivo for the claim or accusation; unrecognised or mixed text is partial. */
export function classifyDispositivo(dispositivo: string): ClassifiedOutcome {
  return classifyWith(dispositivo, CURRENT);
}

/** The revision-4 classifier, kept only so histories it labelled still replay. */
export function classifyDispositivoRevision4(dispositivo: string): ClassifiedOutcome {
  return classifyWith(dispositivo, REVISION_4);
}

/** The revision-3 classifier, kept only so histories it labelled still replay. */
export function classifyDispositivoRevision3(dispositivo: string): ClassifiedOutcome {
  return classifyWith(dispositivo, REVISION_3);
}

/** The revision-2 classifier, kept only so histories it labelled still replay. */
export function classifyDispositivoRevision2(dispositivo: string): ClassifiedOutcome {
  return classifyWith(dispositivo, REVISION_2);
}

/** The dispositivo as sentences of clauses of tokens. */
function sentencesOf(dispositivo: string, rules: Rules): string[][][] {
  const text = rules.phrasings
    ? dispositivo.replace(ABBREVIATION, (m) => m.replace(/\./g, ' '))
    : dispositivo;
  const sentences = rules.sentenceLookback ? text.split(/[.;\n]+/) : [text];
  return sentences.map((sentence) => sentence.split(/[.;:,\n]+/).map(words));
}

function classifyWith(dispositivo: string, rules: Rules): ClassifiedOutcome {
  let granted = false;
  let refused = false;
  let partial = false;
  for (const clauses of sentencesOf(dispositivo, rules)) {
    clauses.forEach((tokens, c) => {
      const around: Around = rules.sentenceLookback
        ? { before: clauses.slice(0, c).flat(), after: clauses.slice(c + 1).flat() }
        : { before: [], after: [] };
      const result = clauseSignals(tokens, around, rules);
      granted ||= result.signals.includes(1);
      refused ||= result.signals.includes(-1);
      partial ||= result.partial;
    });
  }
  if (partial || granted === refused) return 'partial';
  return granted ? 'favourable' : 'unfavourable';
}

const DEFENCE_ROLES: ReadonlySet<CaseRole> = new Set<CaseRole>(['resistente', 'difesa']);

/** The label for the user's side: the defence wins exactly when the claim or accusation fails. */
export function outcomeForRole(claimOutcome: ClassifiedOutcome, role: CaseRole): ClassifiedOutcome {
  if (!DEFENCE_ROLES.has(role) || claimOutcome === 'partial') return claimOutcome;
  return claimOutcome === 'favourable' ? 'unfavourable' : 'favourable';
}
