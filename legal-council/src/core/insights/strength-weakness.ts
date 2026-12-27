// ─── Strength / Weakness Analysis ───────────────────────────────────────────
// Derives strengths and weaknesses from the dispositivo and diritto of each run outcome.

import type { AggregationState, ConfidenceLevel, Strength, Weakness } from './types.js';

// ─── Pattern Libraries ──────────────────────────────────────────────────────

/** Legal keywords mapped to strength indicators. */
const STRENGTH_PATTERNS: Array<{
  pattern: RegExp;
  title: string;
  description: string;
  legalBasis: string;
}> = [
  {
    pattern: /(?:accoglie|riconosce|riconoscimento)[\s:]/i,
    title: 'Posizione giuridicamente fondata',
    description:
      'La sentenza simulata accoglie la domanda, indicando che la posizione giuridica è solida e ben fondata sul piano normativo.',
    legalBasis: 'Art. 1218 c.c. — Responsabilità contrattuale',
  },
  {
    pattern: /(?:condanna|obbligazione|risarcimento)[\s:]/i,
    title: 'Riconoscimento del danno',
    description:
      'Il simulato giudizio riconosce un obbligo a favore della parte, indicando la fattibilità della richiesta risarcitoria.',
    legalBasis: 'Art. 2043 c.c. — Risarcimento per fatto illecito',
  },
  {
    pattern: /(?:prova|documentale|testimonianza|consistente|concludente)/i,
    title: 'Fondo probatorio favorevole',
    description:
      'La documentazione e le prove risultano coerenti e sufficienti a sostenere la tesi difensiva.',
    legalBasis: 'Art. 2697 c.c. — Onere della prova',
  },
  {
    pattern: /(?:prescrizione|decadenza)[^i]/i,
    title: 'Questioni prescrizionali a favore',
    description: 'Analisi delle condizioni prescrizionali relative al caso.',
    legalBasis: 'Art. 2946 c.c. — Prescrizione generale',
  },
  {
    pattern: /(?:competenza|giurisdizione)[\s:]/i,
    title: 'Competenza del giudice',
    description: 'Il foro indicato è competente a conoscere della controversia.',
    legalBasis: 'Art. 6 c.p.c. — Competenza per materia',
  },
  {
    pattern: /(?:legittimo|diritto|titolo)[\s:]/i,
    title: 'Titolo legittimante',
    description: 'Esiste un titolo o un fondamento giuridico che legittima la pretesa.',
    legalBasis: 'Art. 1372 c.c. — Efficacia del contratto',
  },
];

/** Legal keywords mapped to weakness indicators. */
const WEAKNESS_PATTERNS: Array<{
  pattern: RegExp;
  title: string;
  description: string;
  mitigation: string;
}> = [
  {
    pattern: /(?:rigetta|inammissibile|improcedibile)[\s:]/i,
    title: 'Rischio di rigetto della domanda',
    description:
      'Il simulato indica un rigetto della domanda, segnalando possibili criticità nella formulazione della pretesa.',
    mitigation:
      "Rivedere la struttura della domanda e i presupposti di fatto. Valutare l'integrazione probatoria.",
  },
  {
    pattern: /(?:prescrizione|decadenza|estinguere|estinto)/i,
    title: 'Rischio prescrizionale',
    description: 'Potenziale estinzione del diritto per decorso del termine di prescrizione.',
    mitigation:
      "Verificare l'interruzione o sospensione della prescrizione. Agire tempestivamente.",
  },
  {
    pattern: /(?:mancanza|insufficienza|insussistente|insufficiente)[\s:]/i,
    title: 'Insufficienza probatoria',
    description: 'Le prove raccolte potrebbero risultare insufficienti per sostenere la tesi.',
    mitigation: 'Integrare la documentazione con ulteriori prove documentali o testimoniali.',
  },
  {
    pattern: /(?:onere|prova)[^a-f-]/i,
    title: "Inversione dell'onere della prova",
    description:
      "L'onere della prova potrebbe ricadere sulla parte, richiedendo ulteriori evidenze.",
    mitigation: 'Raccogliere documentazione supplementare a supporto della propria tesi.',
  },
  {
    pattern: /(?:imprescrittibile|imperativ|divieto|nullit[\u00e0a])/i,
    title: 'Questioni di nullità o invalidità',
    description: 'Potenziali vizi formali o sostanziali negli atti o nel contratto.',
    mitigation: 'Verificare la validità formale di tutti gli atti. Valutare la sanatoria dei vizi.',
  },
  {
    pattern: /(?:contrario|opposto|resistente)[\s:]/i,
    title: 'Posizione avversaria favorevole',
    description:
      'Il simulato suggerisce una posizione avversaria solida, con argomentazioni resistenti.',
    mitigation:
      'Preparare replica argomentativa strutturata. Identificare punti deboli della tesi avversaria.',
  },
];

// ─── Analysis Engine ────────────────────────────────────────────────────────

/**
 * Strengths and weaknesses across all simulated outcomes. Each title is reported once, from the
 * first outcome that matches it.
 */
export function analyzeStrengthsAndWeaknesses(aggregation: AggregationState): {
  strengths: Strength[];
  weaknesses: Weakness[];
} {
  const strengths: Strength[] = [];
  const weaknesses: Weakness[] = [];
  const seenTitles = new Set<string>();
  const { outcomeDistribution } = aggregation;

  for (const outcome of aggregation.outcomes) {
    const content = [outcome.dispositivo, outcome.diritto].join(' ');

    for (const pattern of STRENGTH_PATTERNS) {
      if (pattern.pattern.test(content) && !seenTitles.has(pattern.title)) {
        seenTitles.add(pattern.title);
        strengths.push({
          id: `str-${strengths.length + 1}`,
          title: pattern.title,
          description: pattern.description,
          legalBasis: pattern.legalBasis,
          confidence: inferConfidence(outcome.normalized, outcomeDistribution),
        });
      }
    }

    for (const pattern of WEAKNESS_PATTERNS) {
      if (pattern.pattern.test(content) && !seenTitles.has(pattern.title)) {
        seenTitles.add(pattern.title);
        weaknesses.push({
          id: `weak-${weaknesses.length + 1}`,
          title: pattern.title,
          description: pattern.description,
          risk: inferRisk(outcome.normalized, outcomeDistribution),
          mitigation: pattern.mitigation,
        });
      }
    }
  }

  return { strengths, weaknesses };
}

/** Share of all outcomes that are `key`. Half when there are no outcomes. */
function shareOf(key: string, distribution: Record<string, number>): number {
  const total = Object.values(distribution).reduce((a, b) => a + b, 0);
  return total > 0 ? (distribution[key] ?? 0) / total : 0.5;
}

/** A strength's confidence follows how common its outcome is across runs. */
function inferConfidence(
  normalized: string,
  distribution: Record<string, number>,
): ConfidenceLevel {
  const ratio = shareOf(normalized, distribution);
  if (ratio >= 0.7) return 'ALTO';
  if (ratio >= 0.4) return 'MEDIO';
  return 'BASSO';
}

/** An unfavourable outcome's risk follows how common it is; partial is medium; the rest low. */
function inferRisk(normalized: string, distribution: Record<string, number>): Weakness['risk'] {
  if (normalized === 'unfavourable') {
    const ratio = shareOf('unfavourable', distribution);
    if (ratio >= 0.7) return 'critical';
    if (ratio >= 0.4) return 'high';
    return 'medium';
  }
  if (normalized === 'partial') return 'medium';
  return 'low';
}
