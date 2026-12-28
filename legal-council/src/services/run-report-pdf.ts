import type Database from 'better-sqlite3';
import PDFDocument from 'pdfkit';
import type { Transcript } from '../db/types.js';
import { NORMALIZED_OUTCOMES, type NormalizedOutcome } from '../types/domain.js';
import type { LaunchRegistry } from './launch-registry.js';
import { getInsightView, type InsightView } from './insights.js';
import { getRunResults, transcriptRowsForRun, type RunResults } from './run-reads.js';

export const REPORT_LANGUAGES = ['it', 'en'] as const;
export type ReportLanguage = (typeof REPORT_LANGUAGES)[number];

export function isReportLanguage(value: string): value is ReportLanguage {
  return (REPORT_LANGUAGES as readonly string[]).includes(value);
}

const REPORT_COPY = {
  it: {
    title: 'Rapporto di simulazione',
    simulated:
      'SIMULAZIONE GENERATA DA IA. NON HA VALORE LEGALE E NON COSTITUISCE CONSULENZA LEGALE.',
    summary: 'Riepilogo',
    status: 'Stato',
    caseId: 'Caso',
    procedure: 'Procedura',
    simulationCount: 'Simulazioni previste',
    totalSpend: 'Spesa registrata (USD, stima)',
    estimate: 'Costo stimato (USD)',
    outcomeDistribution: 'Distribuzione degli esiti',
    noOutcomes: 'Nessun esito simulato disponibile.',
    outcomes: 'Esiti simulati generati',
    outcome: 'Esito normalizzato',
    facts: 'Fatti',
    law: 'Diritto',
    reasoning: 'Motivazione',
    disposition: 'Dispositivo',
    penalPart: 'Parte penale',
    strengthsWeaknesses: 'Punti di forza e debolezza',
    genericInsights:
      'Gli insight disponibili riguardano il caso nel suo complesso e non attribuiscono valutazioni a una parte specifica.',
    strengths: 'Punti di forza generali del caso',
    weaknesses: 'Punti di debolezza generali del caso',
    noMatchingInsights: 'Non sono disponibili insight che includano questa esecuzione.',
    noInsights: 'Non sono disponibili insight per il caso.',
    transcriptActors: 'Valori attore nella trascrizione',
    actorCaveat:
      'Questi valori sono riportati come registrati nella trascrizione. Non verificano l’identità di persone reali né confermano professioni o incarichi.',
    transcript: 'Trascrizione completa',
    noTranscript: 'Nessuna voce di trascrizione disponibile.',
    empty: 'Nessun contenuto generato.',
    generatedAt: 'Rapporto generato',
  },
  en: {
    title: 'Simulation report',
    simulated: 'AI-GENERATED SIMULATION. NO LEGAL EFFECT. NOT LEGAL ADVICE.',
    summary: 'Summary',
    status: 'Status',
    caseId: 'Case',
    procedure: 'Procedure',
    simulationCount: 'Simulations planned',
    totalSpend: 'Recorded spend (USD, estimate)',
    estimate: 'Estimated cost (USD)',
    outcomeDistribution: 'Outcome distribution',
    noOutcomes: 'No simulated outcomes are available.',
    outcomes: 'Generated simulated outcomes',
    outcome: 'Normalized outcome',
    facts: 'Facts',
    law: 'Law',
    reasoning: 'Reasoning',
    disposition: 'Disposition',
    penalPart: 'Criminal part',
    strengthsWeaknesses: 'Strengths and weaknesses',
    genericInsights:
      'Available insights describe the case as a whole and do not attribute findings to a specific side.',
    strengths: 'General case strengths',
    weaknesses: 'General case weaknesses',
    noMatchingInsights: 'No stored insights include this run.',
    noInsights: 'No insights are available for this case.',
    transcriptActors: 'Transcript actor values',
    actorCaveat:
      'These values are reproduced as recorded in the transcript. They do not verify real people or confirm professions or appointments.',
    transcript: 'Complete transcript',
    noTranscript: 'No transcript entries are available.',
    empty: 'No generated content.',
    generatedAt: 'Report generated',
  },
} as const;

const PDF_PUNCTUATION = new Set([0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x20ac]);

const OUTCOME_LABELS: Record<ReportLanguage, Record<NormalizedOutcome, string>> = {
  it: {
    favourable: 'Favorevole',
    partial: 'Parziale',
    unfavourable: 'Sfavorevole',
    not_applicable: 'Non applicabile',
  },
  en: {
    favourable: 'Favourable',
    partial: 'Partial',
    unfavourable: 'Unfavourable',
    not_applicable: 'Not applicable',
  },
};

type ReportCopy = (typeof REPORT_COPY)[ReportLanguage];
type PdfDocumentInstance = InstanceType<typeof PDFDocument>;

interface ReportContext {
  doc: PdfDocumentInstance;
  language: ReportLanguage;
  copy: ReportCopy;
  results: RunResults;
  transcript: Transcript[];
  insights: InsightView | null;
  matchingInsights: InsightView | null;
  counts: Record<NormalizedOutcome, number>;
}

function supportedText(text: string): string {
  return [...text]
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (code >= 0x20 && code <= 0x7e) ||
        (code >= 0xa0 && code <= 0xff) ||
        code === 0x0a ||
        PDF_PUNCTUATION.has(code)
        ? character
        : '?';
    })
    .join('');
}

function printableJson(value: unknown, empty: string): string {
  if (value === null || value === undefined) return empty;
  if (typeof value === 'string') return value || empty;
  if (Array.isArray(value) && value.length === 0) return empty;
  return JSON.stringify(value, null, 2) ?? empty;
}

function reportParagraph(
  context: ReportContext,
  text: string,
  options: { bold?: boolean; gap?: number } = {},
): void {
  context.doc
    .font(options.bold ? 'Helvetica-Bold' : 'Helvetica')
    .fontSize(10)
    .text(supportedText(text), { paragraphGap: options.gap ?? 4, lineGap: 2 });
}

function reportHeading(context: ReportContext, text: string, size = 14): void {
  context.doc
    .moveDown(0.6)
    .font('Helvetica-Bold')
    .fontSize(size)
    .text(supportedText(text), { paragraphGap: 5 });
  context.doc.moveDown(0.2);
}

function reportField(context: ReportContext, label: string, value: string | number): void {
  context.doc.font('Helvetica-Bold').fontSize(10).text(`${label}: `, { continued: true });
  context.doc.font('Helvetica').text(supportedText(String(value)));
}

function reportContent(context: ReportContext, label: string, value: string): void {
  context.doc.font('Helvetica-Bold').fontSize(10).text(supportedText(label));
  reportParagraph(context, value || context.copy.empty);
}

function outcomeCounts(results: RunResults): Record<NormalizedOutcome, number> {
  const counts: Record<NormalizedOutcome, number> = {
    favourable: 0,
    partial: 0,
    unfavourable: 0,
    not_applicable: 0,
  };
  for (const outcome of results.outcomes) {
    const normalized = NORMALIZED_OUTCOMES.find((value) => value === outcome.normalized_outcome);
    if (outcome.labelled_simulata && normalized) counts[normalized] += 1;
  }
  return counts;
}

function writeReportHeader(context: ReportContext): void {
  const { doc, copy, language, results } = context;
  doc.font('Helvetica-Bold').fontSize(20).text(supportedText(copy.title), { paragraphGap: 8 });
  reportParagraph(context, copy.simulated, { bold: true, gap: 8 });
  reportField(
    context,
    copy.generatedAt,
    new Intl.DateTimeFormat(language === 'it' ? 'it-IT' : 'en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date()),
  );
  reportHeading(context, copy.summary);
  reportField(context, copy.status, results.run.status);
  reportField(context, copy.caseId, results.run.case_id);
  reportField(context, copy.procedure, results.run.procedure_id);
  reportField(context, copy.simulationCount, results.run.n_runs);
  reportField(context, copy.totalSpend, results.total_spend_usd);
  reportField(context, copy.estimate, results.run.cost_estimate_usd);
  reportField(
    context,
    copy.outcomeDistribution,
    NORMALIZED_OUTCOMES.map(
      (key) => `${OUTCOME_LABELS[language][key]}: ${context.counts[key]}`,
    ).join(', '),
  );
}

function writeReportOutcomes(context: ReportContext): void {
  const { copy, language, results, doc } = context;
  const outcomes = results.outcomes.filter((outcome) => outcome.labelled_simulata);
  reportHeading(context, copy.outcomes);
  if (outcomes.length === 0) reportParagraph(context, copy.noOutcomes);
  outcomes.forEach((outcome, index) => {
    const label =
      OUTCOME_LABELS[language][outcome.normalized_outcome as NormalizedOutcome] ??
      outcome.normalized_outcome;
    reportHeading(context, `${label} - ${outcome.id}`, 12);
    reportField(context, copy.outcome, label);
    reportContent(context, copy.facts, outcome.fatti);
    reportContent(context, copy.law, outcome.diritto);
    reportContent(context, copy.reasoning, outcome.motivazione);
    reportContent(context, copy.disposition, outcome.dispositivo);
    if (outcome.penal_part !== null && outcome.penal_part !== undefined) {
      reportContent(context, copy.penalPart, printableJson(outcome.penal_part, copy.empty));
    }
    if (index < outcomes.length - 1) doc.moveDown(0.5);
  });
}

function writeReportCaseAnalysis(context: ReportContext): void {
  const { copy, transcript, matchingInsights, insights } = context;
  const actors = [...new Set(transcript.map((entry) => entry.actor))];
  reportHeading(context, copy.transcriptActors);
  reportParagraph(context, actors.length > 0 ? actors.join(', ') : copy.empty);
  reportParagraph(context, copy.actorCaveat);
  reportHeading(context, copy.strengthsWeaknesses);
  reportParagraph(context, copy.genericInsights);
  if (!matchingInsights) {
    reportParagraph(context, insights ? copy.noMatchingInsights : copy.noInsights);
    return;
  }
  reportContent(context, copy.strengths, printableJson(matchingInsights.strengths, copy.empty));
  reportContent(context, copy.weaknesses, printableJson(matchingInsights.weaknesses, copy.empty));
}

/**
 * The transcript is the long part of a report. It yields to the event loop after each entry, so
 * the server keeps answering (including a stop request) while a large report is written. It
 * writes the rows read before the report started, so the report stays consistent.
 */
async function writeReportTranscript(context: ReportContext): Promise<void> {
  const { copy, transcript } = context;
  reportHeading(context, `${copy.transcript} (${transcript.length})`);
  if (transcript.length === 0) reportParagraph(context, copy.noTranscript);
  for (const entry of transcript) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    reportHeading(
      context,
      `${entry.sequence_number}. ${entry.actor} - ${entry.act_type} (${entry.timestamp})`,
      10,
    );
    reportParagraph(context, entry.content || copy.empty, { gap: 6 });
  }
}

export async function createPdfReport(
  db: Database.Database,
  runId: string,
  registry: LaunchRegistry,
  language: ReportLanguage,
): Promise<Buffer> {
  const results = getRunResults(db, runId, registry);
  const transcript = transcriptRowsForRun(db, runId);
  const insights = getInsightView(db, results.run.case_id);
  const copy = REPORT_COPY[language];
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: 54, bottom: 54, left: 56, right: 56 },
    info: { Title: `${copy.title} - ${runId}`, Subject: copy.simulated },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (chunk: Buffer) => chunks.push(chunk));
  const completed = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  // A document error while the transcript yields is reported by the returned promise.
  completed.catch(() => {});
  const context: ReportContext = {
    doc,
    language,
    copy,
    results,
    transcript,
    insights,
    matchingInsights: insights?.run_ids.includes(runId) ? insights : null,
    counts: outcomeCounts(results),
  };
  writeReportHeader(context);
  writeReportOutcomes(context);
  writeReportCaseAnalysis(context);
  await writeReportTranscript(context);
  doc.end();
  return completed;
}
