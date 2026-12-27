// ─── Actionable Points Engine ───────────────────────────────────────────────
// Turns weaknesses, strengths and keyword matches over the outcomes into ranked actionable
// points. Each point gets a timeline, a cost estimate and a case-wide confidence level.

import type {
  ActionablePoint,
  AggregationState,
  ConfidenceLevel,
  Strength,
  Timeline,
  Weakness,
} from './types.js';

// ─── Pattern tables ─────────────────────────────────────────────────────────

/** Keyword patterns over the outcome texts. A match adds the point; order is the output order. */
const ACTION_TEMPLATES: Array<{ pattern: RegExp; title: string; description: string }> = [
  {
    pattern: /(?:document|prova|testimonianza|prova.*scritta)/i,
    title: 'Integrazione documentale',
    description:
      'Raccogliere e organizzare la documentazione aggiuntiva a supporto della tesi difensiva. Verificare autenticit\u00e0 e completezza.',
  },
  {
    pattern: /(?:perizia|tecnico|consulente|CTU|CTP)/i,
    title: 'Nomina di consulente tecnico',
    description:
      'Valutare la nomina di un consulente tecnico di parte (CTP) per supportare le proprie tesi con pareri specialistici.',
  },
  {
    pattern: /(?:termin|scadenz|prescrizione|decadenz)/i,
    title: 'Verifica termini processuali',
    description:
      'Verificare tutti i termini processuali rilevanti: prescrizione, decadenza, termini di comparizione. Agire tempestivamente.',
  },
  {
    pattern: /(?:mediazione|arbitrato|negoziazione|composition)/i,
    title: 'Valutare vie alternative di risoluzione',
    description:
      'Valutare la possibilit\u00e0 di risoluzione stragiudiziale tramite mediazione obbligatoria o negoziazione assistita.',
  },
  {
    pattern: /(?:citazione|ricorso|memoria|comparsa|atto)/i,
    title: 'Pianificazione atti processuali',
    description:
      'Pianificare la redazione e il deposito degli atti processuali necessari con tempistiche adeguate.',
  },
  {
    pattern: /(?:sequestro|conservazione|prova.*digital|informatic)/i,
    title: 'Conservazione delle prove',
    description:
      'Provvedere alla conservazione probatoria tramite descrizione giudiziale o sequestro conservativo.',
  },
  {
    pattern: /(?:condanna|spesa|costo|rischio)/i,
    title: 'Valutazione costi e rischi',
    description:
      'Effettuare una valutazione dettagliata dei costi processuali e dei rischi economici connessi al giudizio.',
  },
  {
    pattern: /(?:appello|impugnazione|gravame)/i,
    title: 'Pianificazione eventuale impugnazione',
    description:
      "Prevedere le strategie di eventuale impugnazione, valutando tempi e costi dell'eventuale appello.",
  },
];

/** Added, in order, when fewer than three points were derived. */
const DEFAULT_ACTIONS: Array<{ title: string; description: string }> = [
  {
    title: 'Consulenza legale specialistica',
    description:
      'Affidarsi a un avvocato specializzato nella materia per una valutazione completa della posizione.',
  },
  {
    title: 'Revisione strategica',
    description:
      "Programmare una revisione periodica della strategia difensiva in base all'evolvere del procedimento.",
  },
  {
    title: 'Monitoraggio giurisprudenziale',
    description:
      "Monitorare l'evoluzione giurisprudenziale nella materia per adattare le argomentazioni.",
  },
];

const STRENGTH_ACTION_DESCRIPTION =
  'Mantenere e rafforzare questo aspetto favorevole nella strategia processuale.';

// ─── Engine ─────────────────────────────────────────────────────────────────

/** A point before timeline and cost. `risk` drives the timeline. */
interface DraftPoint {
  title: string;
  description: string;
  risk: string;
}

/**
 * Ranked actionable points. Titles are unique: weakness mitigations first, then strength
 * follow-ups, then pattern matches; defaults only when those give fewer than three.
 */
export function generateActionablePoints(
  aggregation: AggregationState,
  strengths: Strength[],
  weaknesses: Weakness[],
): ActionablePoint[] {
  const drafts: DraftPoint[] = [];
  const add = (draft: DraftPoint): void => {
    if (!drafts.some((existing) => existing.title === draft.title)) drafts.push(draft);
  };

  for (const weakness of weaknesses) {
    add({
      title: `Mitigazione: ${weakness.title}`,
      description: `${weakness.mitigation} (${weakness.description})`,
      risk: weakness.risk,
    });
  }
  for (const strength of strengths) {
    add({
      title: `Valorizzare: ${strength.title}`,
      description: STRENGTH_ACTION_DESCRIPTION,
      risk: 'low',
    });
  }
  for (const template of ACTION_TEMPLATES) {
    const matched = aggregation.outcomes.some((outcome) =>
      template.pattern.test(`${outcome.dispositivo} ${outcome.diritto}`),
    );
    if (matched) add({ title: template.title, description: template.description, risk: 'medium' });
  }
  if (drafts.length < 3) {
    for (const action of DEFAULT_ACTIONS) add({ ...action, risk: 'low' });
  }

  const confidence = inferActionConfidence(aggregation);
  return drafts.map((draft, index) => {
    const { timeline, costEstimate } = timelineAndCost(draft);
    return {
      id: `action-${String(index + 1).padStart(3, '0')}`,
      title: draft.title,
      description: draft.description,
      timeline,
      confidence,
      costEstimate,
    };
  });
}

/** Overall confidence in the actionable points, from how often the outcome was favourable. */
function inferActionConfidence(aggregation: AggregationState): ConfidenceLevel {
  const favourableRatio =
    (aggregation.outcomeDistribution['favourable'] ?? 0) / Math.max(aggregation.runCount, 1);

  if (aggregation.runCount >= 5 && favourableRatio >= 0.5) return 'ALTO';
  if (aggregation.runCount >= 3 && favourableRatio >= 0.3) return 'MEDIO';
  return 'BASSO';
}

/**
 * Timeline and cost USD estimate for one point. Immediate: critical or high risk, or urgent
 * wording. Short-term: medium risk, or evidence wording. Medium-term: everything else.
 */
function timelineAndCost(draft: DraftPoint): { timeline: Timeline; costEstimate: number } {
  const combined = `${draft.title} ${draft.description}`.toLowerCase();

  if (
    draft.risk === 'critical' ||
    draft.risk === 'high' ||
    /prescrizione|urgente|immediat|termin|scad/i.test(combined)
  ) {
    return { timeline: 'immediate', costEstimate: draft.risk === 'critical' ? 2000 : 800 };
  }
  if (draft.risk === 'medium' || /prova|document|testimon|integrazione/i.test(combined)) {
    return { timeline: 'short-term', costEstimate: 1200 };
  }
  return { timeline: 'medium-term', costEstimate: 300 };
}

/** Sort by timeline (immediate first), then by confidence (ALTO first). Stable. */
export function sortActionablePoints(points: ActionablePoint[]): ActionablePoint[] {
  const timelineOrder: Record<Timeline, number> = {
    immediate: 0,
    'short-term': 1,
    'medium-term': 2,
  };
  const confOrder: Record<ConfidenceLevel, number> = { ALTO: 0, MEDIO: 1, BASSO: 2 };

  return [...points].sort(
    (a, b) =>
      timelineOrder[a.timeline] - timelineOrder[b.timeline] ||
      confOrder[a.confidence] - confOrder[b.confidence],
  );
}
