// ─── Axis Derivation from Dossier ────────────────────────────────────────────
// Derives the three variation axes (judge temperament, opposing team strategy,
// procedural framing) from the dossier content.
//
// These are NOT hardcoded — they come from analyzing the specific case facts,
// legal issues, and timeline. The user can override any axis independently.
//
// Output is three Axis objects with:
//   - derived_value: the auto-derived setting
//   - label: human-readable (e.g. "Measured Judge")
//   - prompt_fragment: system prompt fragment to inject

import { type Axis, type Dossier } from '../types/engine.js';

type AxisProfile = Pick<Axis, 'derived_value' | 'label' | 'prompt_fragment'>;

const JUDGE_PROFILES: Record<string, AxisProfile> = {
  analytical: {
    derived_value: 'analytical',
    label: 'Analytical Judge',
    prompt_fragment: [
      'Il giudice è di tipo analitico.',
      'Approfondisce ogni aspetto tecnico del caso. Tende a scrutinare',
      'minuziosamente le prove e i documenti. Richiede motivazioni',
      'dettagliate per ogni punto decisivo.',
      'Nel discutere, pone domande precise su dettagli normativi e',
      'interpretativi. Preferisce un approccio sistematico.',
    ].join(' '),
  },
  empathetic: {
    derived_value: 'empathetic',
    label: 'Empathetic Judge',
    prompt_fragment: [
      'Il giudice è di tipo empatico.',
      'Tiene conto della dimensione umana del caso. È sensibile alle',
      'conseguenze pratiche delle decisioni sulle parti coinvolte.',
      'Nel discutere, pone domande sulle circostanze personali e',
      'sulle conseguenze concrete degli atti delle parti.',
    ].join(' '),
  },
  formalistic: {
    derived_value: 'formalistic',
    label: 'Formalistic Judge',
    prompt_fragment: [
      'Il giudice è di tipo formalistico.',
      'Pone massima attenzione agli adempimenti procedurali.',
      'Accoglie eccezioni formali con rigore. Verifica scrupolosamente',
      'termini, forme e modalità degli atti.',
      'Nel discutere, verifica la conformità procedurale di ogni atto',
      'prima di valutare il merito.',
    ].join(' '),
  },
  measured: {
    derived_value: 'measured',
    label: 'Measured Judge',
    prompt_fragment: [
      'Il giudice è di tipo misurato e equilibrato.',
      'Valuta le argomentazioni delle parti con attenzione ma senza',
      'pregiudizi. Pone domande mirate per chiarire i punti rilevanti.',
      'Tende a una decisione ponderata, bilanciando interessi tecnici',
      'e considerazioni di equità.',
    ].join(' '),
  },
};

const OPPOSING_PROFILES: Record<string, AxisProfile> = {
  aggressive: {
    derived_value: 'aggressive',
    label: 'Aggressive Opponent',
    prompt_fragment: [
      'La parte avversa adotta una strategia aggressiva.',
      'Presenta molte istanze, contesta ogni atto della controparte,',
      'solleva eccezioni procedurali e cerca di guadagnare terreno',
      'su ogni fronte. È pronta a portare avanti battaglie su più',
      'fronti simultaneamente.',
      'Aspettati: richieste istruttorie multiple, eccezioni di',
      'inammissibilità, controdeduzioni tempestive.',
    ].join(' '),
  },
  procedural: {
    derived_value: 'procedural',
    label: 'Procedural Opponent',
    prompt_fragment: [
      'La parte avversa adotta una strategia procedurale.',
      'Punta a vincere su basi formali piuttosto che meritevoli.',
      'Contesta termini, modalità di notifica, competenze.',
      'Cerca di ritardare o deviare il procedimento su questioni',
      'preliminari.',
      'Aspettati: eccezioni di nullità, questioni di competenza,',
      'eccezioni procedurali.',
    ].join(' '),
  },
  strategic: {
    derived_value: 'strategic',
    label: 'Strategic Opponent',
    prompt_fragment: [
      'La parte avversa adotta una strategia mirata.',
      'Seleziona attentamente su quali punti combattere e su quali',
      'cedere. Concentra le proprie forze sui punti deboli della',
      'controparte.',
      'Aspettati: argomentazioni focalizzate sui punti chiave,',
      'accorgimenti tattici, possibili concessioni strategiche.',
    ].join(' '),
  },
  conservative: {
    derived_value: 'conservative',
    label: 'Conservative Opponent',
    prompt_fragment: [
      'La parte avversa adotta una strategia conservativa.',
      'Presenta le proprie difese in modo ordinato e standard.',
      'Non cerca battaglie inutili ma difende accuratamente le proprie',
      'posizioni. Tende a una condotta procedurale regolare.',
      'Aspettati: memorie tradizionali, poche eccezioni innovative,',
      'difesa solida sui punti fondamentali.',
    ].join(' '),
  },
};

const PROCEDURAL_PROFILES: Record<string, AxisProfile> = {
  strict: {
    derived_value: 'strict',
    label: 'Strict Procedure',
    prompt_fragment: [
      'Il framing procedurale è rigoroso.',
      'Il procedimento segue fedelmente le fasi previste dal codice.',
      'Ogni atto deve essere presentato nei tempi e nelle forme',
      'dovute. Le deviazioni sono contestate.',
      'Aspettati: rispetto ferreo dei termini, obiezioni formali,',
      'sequenza procedurale puntuale.',
    ].join(' '),
  },
  streamlined: {
    derived_value: 'streamlined',
    label: 'Streamlined Procedure',
    prompt_fragment: [
      'Il framing procedurale è snello.',
      'Il procedimento è caratterizzato da poche fasi e pochi atti.',
      'La semplicità del caso permette una trattazione più diretta.',
      'Aspettati: atti più brevi, poche fasi intermedie,',
      'concentrazione sul merito.',
    ].join(' '),
  },
  standard: {
    derived_value: 'standard',
    label: 'Standard Procedure',
    prompt_fragment: [
      'Il framing procedurale è standard.',
      "Il procedimento segue l'iter ordinario con tutte le fasi",
      'previste. Né particolarmente rigido né particolarmente flessibile.',
      'Aspettati: sequenza procedurale completa, con le usuali',
      'possibilità di eccezioni e istanze.',
    ].join(' '),
  },
};

function countMarkers(text: string, markers: readonly string[]): number {
  return markers.filter((marker) => text.includes(marker)).length;
}

// ── Judge Temperament ────────────────────────────────────────────────────────

/**
 * Derive judge temperament from dossier facts and issues.
 *
 * Heuristics:
 *   - Dense, technical facts → analytical judge
 *   - Simple facts with procedural complexity → formalistic judge
 *   - Emotional/human interest facts → empathetic judge
 *   - Balanced → measured judge (default)
 */
function deriveJudgeTemperament(dossier: Dossier): {
  derived_value: string;
  label: string;
  prompt_fragment: string;
} {
  const text = `${dossier.facts} ${dossier.issues}`.toLowerCase();
  const technicalTerms = [
    'obbligazione',
    'responsabilità',
    'adempimento',
    'inadempimento',
    'rescissione',
    'nullità',
    'nulla',
    'illecito',
    'danno',
    'prejudiziale',
    'imprescrittibilità',
    'usucapione',
    'pattuito',
    'condizioni',
    'clausole',
    'penali',
    'garanzie',
    'cauzione',
  ];

  const technicalCount = countMarkers(text, technicalTerms);
  const proceduralMarkers = ['art.', 'comma', 'co.', 'cpc', 'cpp', 'codice'];
  const proceduralCount = countMarkers(text, proceduralMarkers);
  const emotionalMarkers = [
    'sofferenza',
    'vittima',
    'danneggiato',
    'maltrattamento',
    'stresse',
    'umiliazione',
    'perdita',
    'dolore',
  ];
  const emotionalCount = countMarkers(text, emotionalMarkers);
  const profile =
    technicalCount >= 5 && proceduralCount <= 2
      ? JUDGE_PROFILES.analytical
      : emotionalCount >= 3
        ? JUDGE_PROFILES.empathetic
        : proceduralCount >= 5
          ? JUDGE_PROFILES.formalistic
          : JUDGE_PROFILES.measured;
  return profile;
}

// ── Opposing Strategy ────────────────────────────────────────────────────────

/**
 * Derive opposing team strategy from dossier issues and timeline.
 *
 * Heuristics:
 *   - Clear facts favoring the user's position → aggressive opposing strategy
 *     (they must fight hard)
 *   - Weak/unclear facts → conservative opposing strategy (play it safe)
 *   - Procedural complexity → procedural opposing strategy
 *   - Multiple issues → comprehensive opposing strategy
 */
function deriveOpposingStrategy(dossier: Dossier): {
  derived_value: string;
  label: string;
  prompt_fragment: string;
} {
  const text = `${dossier.issues} ${dossier.timeline}`.toLowerCase();

  // Heuristic: count ambiguities and contested points
  const ambiguousTerms = [
    'controversia',
    'disaccordo',
    'contestazione',
    'disputa',
    'incertezza',
    'mancanza',
    'non chiaro',
    'disputato',
    'controverso',
    'incerto',
    'litigio',
    'lite',
  ];
  const ambiguityCount = countMarkers(text, ambiguousTerms);

  // Heuristic: count evidence-related terms
  const evidenceTerms = [
    'prova',
    'documento',
    'testimone',
    'perizia',
    'consulenza',
    'contestazione',
    'ammissibilità',
    'valutazione',
  ];
  const evidenceCount = countMarkers(text, evidenceTerms);

  // Heuristic: timeline complexity (number of date references)
  const dateCount = (text.match(/\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}/g) ?? []).length;

  if (dateCount >= 7 || (dateCount >= 5 && (evidenceCount >= 2 || ambiguityCount >= 2))) {
    return OPPOSING_PROFILES.aggressive;
  }

  if (ambiguityCount >= 3) {
    return OPPOSING_PROFILES.procedural;
  }

  if (ambiguityCount >= 2 || dateCount >= 5) {
    return OPPOSING_PROFILES.strategic;
  }

  // Default: conservative
  return OPPOSING_PROFILES.conservative;
}

// ── Procedural Framing ───────────────────────────────────────────────────────

/**
 * Derive procedural framing from dossier timeline and procedural complexity.
 *
 * Heuristics:
 *   - Complex timeline with many events → strict procedural framing
 *   - Simple timeline with clear facts → flexible framing
 *   - Mixed → standard framing
 */
function deriveProceduralFraming(dossier: Dossier): {
  derived_value: string;
  label: string;
  prompt_fragment: string;
} {
  const text = `${dossier.timeline} ${dossier.issues}`.toLowerCase();

  // Count timeline events (rough heuristic)
  const timelineMarkers = [
    'il',
    'nel',
    'nel corso di',
    'il giorno',
    'in data',
    'il mese',
    "l'anno",
    'successivamente',
    'precedentemente',
  ];
  const eventCount = countMarkers(text, timelineMarkers);

  // Count legal argument density
  const argumentTerms = [
    'ai sensi',
    'ex art.',
    'secondo',
    'in base',
    'ritiene',
    'considerato che',
    'premesso che',
  ];
  const argumentCount = countMarkers(text, argumentTerms);

  if (eventCount >= 5 && argumentCount >= 2) {
    return PROCEDURAL_PROFILES.strict;
  }

  if (eventCount <= 3) {
    return PROCEDURAL_PROFILES.streamlined;
  }

  return PROCEDURAL_PROFILES.standard;
}

// ── Main Derivation Function ─────────────────────────────────────────────────

/**
 * Derive all three axes from the dossier.
 * Returns the three Axis objects ready for use in a run.
 */
export function deriveAxesFromDossier(dossier: Dossier): Axis[] {
  const judge = deriveJudgeTemperament(dossier);
  const opposing = deriveOpposingStrategy(dossier);
  const procedural = deriveProceduralFraming(dossier);

  return [
    {
      kind: 'judge',
      derived_value: judge.derived_value,
      label: judge.label,
      user_override: false,
      effective_value: judge.derived_value,
      prompt_fragment: judge.prompt_fragment,
    },
    {
      kind: 'opposing',
      derived_value: opposing.derived_value,
      label: opposing.label,
      user_override: false,
      effective_value: opposing.derived_value,
      prompt_fragment: opposing.prompt_fragment,
    },
    {
      kind: 'procedural',
      derived_value: procedural.derived_value,
      label: procedural.label,
      user_override: false,
      effective_value: procedural.derived_value,
      prompt_fragment: procedural.prompt_fragment,
    },
  ];
}
