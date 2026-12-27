/**
 * Bundled acts — the single source of truth for act metadata used across the engine.
 *
 * Three concerns live here, so adding an act requires editing this file exactly once:
 *   1. Output schema  (what JSON schema the model uses)
 *   2. Token budget   (estimated input / output tokens per turn)
 *   3. Length hints   (word-count ranges rendered into the prompt)
 *
 * The prompt builder, cost estimator, and schema mapper all derive from this table.
 */

// ─── Act entries ──────────────────────────────────────────────────────────────

interface ActDef {
  /** Act name — matches `TurnDef.act` in procedure definitions. */
  name: string;
  /**
   * Output schema for the act. Overrides `procedure.outcome.raw` when present.
   * `null` means the procedure's outcome schema applies (e.g. sentenza).
   */
  schema: string | null;
  /** Estimated input tokens for a turn of this act. */
  inputTokens: number;
  /** Estimated output tokens for a turn of this act. */
  outputTokens: number;
  /** Word-count ranges for the three length modes. */
  wordCounts: { concise: string; standard: string; detailed: string };
}

const ACTS: ActDef[] = [
  // ── Civil rito ordinario ──────────────────────────────────────────────────

  {
    name: 'costituzione',
    schema: 'Atto',
    inputTokens: 7000,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'comparsa',
    schema: 'Atto',
    inputTokens: 8500,
    outputTokens: 3500,
    wordCounts: { concise: '200–500', standard: '500–1500', detailed: '1500–2500' },
  },
  {
    name: 'memoria',
    schema: 'Memoria',
    inputTokens: 8000,
    outputTokens: 3000,
    wordCounts: { concise: '200–600', standard: '500–2000', detailed: '2000–3000' },
  },
  {
    name: 'comparizione_personale_interrogatorio_libero',
    schema: 'Atto',
    inputTokens: 7500,
    outputTokens: 2500,
    wordCounts: { concise: '100–400', standard: '400–1000', detailed: '1000–2000' },
  },
  {
    name: 'tentativo_conciliazione',
    schema: 'Atto',
    inputTokens: 7000,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1200' },
  },
  {
    name: 'domande_chiarimento',
    schema: 'Domanda',
    inputTokens: 7500,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'ordinanza_prove_e_calendario',
    schema: 'Ordinanza',
    inputTokens: 9000,
    outputTokens: 2000,
    wordCounts: { concise: '100–400', standard: '400–1000', detailed: '1000–2000' },
  },
  {
    name: 'proposta_prove',
    schema: 'Atto',
    inputTokens: 7000,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'opposizione_ammissibilita_valutazione',
    schema: 'Atto',
    inputTokens: 8000,
    outputTokens: 3000,
    wordCounts: { concise: '150–400', standard: '400–1200', detailed: '1200–2000' },
  },
  {
    name: 'conclusioni',
    schema: 'Memoria',
    inputTokens: 9000,
    outputTokens: 4000,
    wordCounts: { concise: '300–800', standard: '800–2500', detailed: '2500–4000' },
  },
  {
    name: 'comparsa_conclusionale',
    schema: 'Memoria',
    inputTokens: 9000,
    outputTokens: 3500,
    wordCounts: { concise: '200–600', standard: '500–2000', detailed: '2000–3000' },
  },
  {
    name: 'replica',
    schema: 'Memoria',
    inputTokens: 9500,
    outputTokens: 3000,
    wordCounts: { concise: '200–500', standard: '500–1500', detailed: '1500–2500' },
  },
  // ── Penal dibattimento ───────────────────────────────────────────────────

  {
    name: 'accertamento_costituzione_parti',
    schema: 'Atto',
    inputTokens: 7000,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'apertura_e_lettura_imputazione',
    schema: 'Atto',
    inputTokens: 8000,
    outputTokens: 2500,
    wordCounts: { concise: '150–400', standard: '400–1000', detailed: '1000–2000' },
  },
  {
    name: 'eccezione',
    schema: 'Atto',
    inputTokens: 8000,
    outputTokens: 3000,
    wordCounts: { concise: '150–400', standard: '400–1200', detailed: '1200–2000' },
  },
  {
    name: 'ordinanza_ammissione',
    schema: 'Ordinanza',
    inputTokens: 9000,
    outputTokens: 2000,
    wordCounts: { concise: '100–400', standard: '400–1000', detailed: '1000–2000' },
  },
  {
    name: 'domande',
    schema: 'Domanda',
    inputTokens: 7500,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'dichiarazioni_spontanee',
    schema: 'Atto',
    inputTokens: 7000,
    outputTokens: 2500,
    wordCounts: { concise: '150–400', standard: '400–1000', detailed: '1000–2000' },
  },
  {
    name: 'esame_diretto',
    schema: 'Atto',
    inputTokens: 7500,
    outputTokens: 2500,
    wordCounts: { concise: '200–500', standard: '500–1500', detailed: '1500–2500' },
  },
  {
    name: 'controesame',
    schema: 'Atto',
    inputTokens: 8000,
    outputTokens: 2500,
    wordCounts: { concise: '200–500', standard: '500–1500', detailed: '1500–2500' },
  },
  {
    name: 'opposizione_ammissibilita_domande',
    schema: 'Atto',
    inputTokens: 8000,
    outputTokens: 3000,
    wordCounts: { concise: '150–400', standard: '400–1200', detailed: '1200–2000' },
  },
  {
    name: 'dichiarazione_chiusura',
    schema: 'Ordinanza',
    inputTokens: 9000,
    outputTokens: 2000,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'requisitoria',
    schema: 'Atto',
    inputTokens: 10000,
    outputTokens: 5000,
    wordCounts: { concise: '300–800', standard: '800–2500', detailed: '2500–4000' },
  },
  {
    name: 'arringa',
    schema: 'Atto',
    inputTokens: 10000,
    outputTokens: 5000,
    wordCounts: { concise: '300–800', standard: '800–2500', detailed: '2500–4000' },
  },
  {
    name: 'deliberazione',
    schema: 'Deliberazione',
    inputTokens: 12000,
    outputTokens: 3000,
    wordCounts: { concise: '200–500', standard: '500–1500', detailed: '1500–3000' },
  },
  {
    name: 'ultima_parola',
    schema: 'Atto',
    inputTokens: 8000,
    outputTokens: 1500,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  // ── Shared ────────────────────────────────────────────────────────────────

  {
    name: 'decreto',
    schema: 'Decreto',
    inputTokens: 10000,
    outputTokens: 1500,
    wordCounts: { concise: '100–300', standard: '300–800', detailed: '800–1500' },
  },
  {
    name: 'ordinanza',
    schema: 'Ordinanza',
    inputTokens: 10000,
    outputTokens: 2000,
    wordCounts: { concise: '100–400', standard: '400–1000', detailed: '1000–2000' },
  },
  {
    name: 'sentenza',
    schema: null, // derived from procedure.outcome.raw
    inputTokens: 15000,
    outputTokens: 6000,
    wordCounts: { concise: '300–800', standard: '800–2500', detailed: '2500–5000' },
  },
];

// ─── Lookups ──────────────────────────────────────────────────────────────────

/**
 * Map a turn act name to an output schema name.
 * Falls back to the procedure's outcome schema when the act has no override
 * (e.g. sentenza → procedure.outcome.raw).
 */
export function getActSchema(actName: string): string | null {
  const act = ACTS.find((a) => a.name === actName);
  return act?.schema ?? null;
}

/**
 * Estimated token budget for a turn of the given act.
 * Falls back to the default budget when the act is not in the table.
 */
export function getActTokenBudget(actName: string): { input: number; output: number } {
  const act = ACTS.find((a) => a.name === actName);
  if (act) return { input: act.inputTokens, output: act.outputTokens };
  // Default budget for acts not yet added to the table.
  return { input: 8000, output: 3000 };
}

/**
 * Word-count string for the given length mode, derived from the act definition.
 * Returns a generic string for acts without explicit word-count data.
 */
export function getWordCountHint(
  actName: string,
  length: 'concise' | 'standard' | 'detailed',
): string {
  const act = ACTS.find((a) => a.name === actName);
  if (act) {
    const wc = act.wordCounts[length];
    return `Massimo ${wc} parole.`;
  }
  // Generic fallback
  const defaults: Record<string, string> = {
    concise: 'Massimo 500 parole.',
    standard: '500-1500 parole.',
    detailed: '1500-3000 parole.',
  };
  return defaults[length] ?? '500-1500 parole.';
}

/** All act names defined in the table. */
export const ACT_NAMES = ACTS.map((a) => a.name) as readonly string[];
