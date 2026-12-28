/**
 * CLI renderer.
 *
 * The one place that turns runs, transcripts, insights and dossiers into output: machine
 * documents (`--json`), human line sets, and markdown/text exports. Command modules fetch
 * data through services, call these functions, and print the result; they format nothing
 * themselves. Functions here are pure: they return values or strings and never print.
 */

import type { Run, Transcript } from '../db/types.js';
import { EXPORT_FORMATS } from '../types/domain.js';
import { escapeMarkdown } from '../services/markdown.js';
import type { InsightView } from '../services/workspace.js';
import { formatDate, shortenId } from './utils.js';
import { escapeControl, formatTranscript, toJson } from './format.js';

// ─── Shared text helpers ─────────────────────────────────────────────────────

/** Indent every non-blank line of `text` by `spaces` columns. */
function indent(text: string, spaces: number): string {
  const prefix = ' '.repeat(spaces);
  return text
    .split('\n')
    .map((line) => (line.trim() ? prefix + line : ''))
    .join('\n');
}

/** Render a structured insights column (strengths, weaknesses) as plain text. */
export function renderStoredItems(value: unknown): string {
  if (!Array.isArray(value)) return typeof value === 'string' ? value : JSON.stringify(value);
  return value
    .map((item: unknown) => {
      const it = item as { title?: unknown; description?: unknown } | null;
      return typeof it?.title === 'string'
        ? `${it.title}\n${String(it.description ?? '')}`
        : String(item);
    })
    .join('\n\n');
}

/** Whether a structured column was stored with a value (an empty list still prints its heading). */
function isPresent(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}

/** Titles of the actionable points, in order. */
function actionableTitles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((p: unknown) => {
    const point = p as { title?: unknown } | null;
    return typeof point?.title === 'string' ? point.title : String(p);
  });
}

// ─── Runs ────────────────────────────────────────────────────────────────────

type TranscriptRow = Transcript;

/** The `runs status --json` document: the raw run row. */
export function runStatusDocument(run: Run): Run {
  return run;
}

/** Human lines of `runs status`. */
export function runStatusLines(runId: string, run: Run): string[] {
  return [
    `┌ Run Status — ${runId} ────────────────────`,
    `\n  ID:            ${run.id}`,
    `  Case:          ${run.case_id}`,
    `  Procedure:     ${run.procedure_id} v${run.procedure_version}`,
    `  N runs:        ${run.n_runs}`,
    `  Status:        ${run.status}`,
    `  Started:       ${formatDate(run.started_at)}`,
    `  Completed:     ${formatDate(run.completed_at)}`,
    `  Created:       ${formatDate(run.created_at)}`,
    '\n└────────────────────────────────────────────────────────────────',
  ];
}

/** The `runs results --json` document. */
export function runResultsDocument(runId: string, run: Run, transcripts: TranscriptRow[]) {
  return {
    run_id: runId,
    status: run.status,
    case_id: run.case_id,
    procedure_id: run.procedure_id,
    transcript_count: transcripts.length,
    transcript: transcripts.map((t) => ({
      sequence: t.sequence_number,
      actor: t.actor,
      act_type: t.act_type,
      content: t.content.slice(0, 500),
      is_ai_generated: t.is_ai_generated,
    })),
  };
}

/** Human lines of `runs results`; `transcriptOnly` prints the transcript block alone. */
export function runResultsLines(
  runId: string,
  run: Run,
  transcripts: TranscriptRow[],
  transcriptOnly: boolean,
): string[] {
  const body = formatTranscript(transcripts);
  if (transcriptOnly) return [body];
  return [
    `┌ Run Results — ${runId} (${run.status}) ─────────────`,
    '',
    body,
    '\n└────────────────────────────────────────────────────────────────',
  ];
}

export const RUN_EXPORT_FORMATS: readonly string[] = [...EXPORT_FORMATS, 'markdown', 'text'];

const RUN_EXPORT_DISCLAIMER =
  'Simulazione: ogni sentenza è simulata. I contenuti possono essere generati da IA. Non ha valore legale e non costituisce consulenza legale.';

/** The content `runs export <format>` writes, or null when the format is unknown. */
export function runExportContent(
  format: string,
  runId: string,
  run: Run,
  transcripts: TranscriptRow[],
): string | null {
  if (format === 'ndjson') {
    const lines = [
      toJson({
        run_id: runId,
        case_id: run.case_id,
        status: run.status,
        procedure_id: run.procedure_id,
        transcript_count: transcripts.length,
      }),
      ...transcripts.map((t) =>
        toJson({
          sequence: t.sequence_number,
          actor: t.actor,
          act_type: t.act_type,
          content: t.content,
          is_ai_generated: t.is_ai_generated,
        }),
      ),
    ];
    return lines.join('\n') + '\n';
  }
  if (format === 'json') {
    return toJson(
      {
        run_id: runId,
        case_id: run.case_id,
        status: run.status,
        procedure_id: run.procedure_id,
        transcript: transcripts,
      },
      2,
    );
  }
  if (format === 'md' || format === 'markdown') {
    const md = escapeMarkdown;
    let content = `# Run ${md(runId)}\n\n> ${RUN_EXPORT_DISCLAIMER}\n\n**Case:** ${md(run.case_id)}\n**Procedure:** ${md(run.procedure_id)}\n**Status:** ${md(run.status)}\n\n## Transcript\n\n`;
    for (const entry of transcripts) {
      const label = entry.act_type === 'ruling' ? ' — sentenza simulata' : '';
      content += `### ${md(entry.actor)} [${md(entry.act_type)}]${label}\n\n${md(entry.content)}\n\n`;
    }
    return content;
  }
  if (format === 'txt' || format === 'text') {
    const entries = transcripts.map((t) => {
      const label = t.act_type === 'ruling' ? ' — sentenza simulata' : '';
      return `[${t.act_type}] ${t.actor}${label}: ${t.content}`;
    });
    return [RUN_EXPORT_DISCLAIMER, ...entries].join('\n\n');
  }
  return null;
}

/** One side of `runs compare --json`. */
function compareSide(runId: string, run: Run, transcripts: TranscriptRow[]) {
  return {
    id: runId,
    status: run.status,
    procedure_id: run.procedure_id,
    transcript_count: transcripts.length,
  };
}

/** The `runs compare --json` document. */
export function compareDocument(
  runId1: string,
  run1: Run,
  t1: TranscriptRow[],
  runId2: string,
  run2: Run,
  t2: TranscriptRow[],
) {
  return {
    run1: compareSide(runId1, run1, t1),
    run2: compareSide(runId2, run2, t2),
  };
}

function compareEntry(entry: TranscriptRow): string {
  const preview = entry.content.slice(0, 60) + (entry.content.length > 60 ? '…' : '');
  return escapeControl(`[${entry.act_type}] ${entry.actor}: ${preview}`);
}

/** Human lines of `runs compare`: both headers, then the entries side by side. */
export function compareLines(
  runId1: string,
  run1: Run,
  t1: TranscriptRow[],
  runId2: string,
  run2: Run,
  t2: TranscriptRow[],
): string[] {
  const lines = [
    '┌ Comparing Runs ─────────────────────────────────',
    `\n  Run 1: ${runId1}  [${run1.status}]  (${t1.length} entries)`,
    `  Run 2: ${runId2}  [${run2.status}]  (${t2.length} entries)`,
    '',
  ];
  const maxLen = Math.max(t1.length, t2.length);
  for (let i = 0; i < maxLen; i++) {
    const e1 = t1[i] ? compareEntry(t1[i]) : '(none)';
    lines.push(`  ${String(i + 1).padStart(3)}: ${e1}`);
    lines.push(t2[i] ? `       ${compareEntry(t2[i])}` : '       (none)');
  }
  lines.push('\n└───────────────────────────────────────────────────');
  return lines;
}

// ─── Insights ────────────────────────────────────────────────────────────────

/** The insight document `insights show --json` and `insights export json` print. */
export function insightDocument(caseId: string, view: InsightView) {
  return {
    case_id: caseId,
    run_ids: view.run_ids,
    strengths: view.strengths,
    weaknesses: view.weaknesses,
    actionable_points: view.actionable_points,
    generated_at: view.generated_at,
  };
}

/** Human lines of `insights show`. */
export function insightShowLines(caseId: string, view: InsightView): string[] {
  const lines = [
    `┌ Insights — Case ${caseId} ──────────────────────`,
    `\n  Generated: ${formatDate(view.generated_at)}`,
    `  Runs:      ${view.run_ids.length}`,
  ];
  if (isPresent(view.strengths)) {
    lines.push('\n  STRENGTHS:', indent(escapeControl(renderStoredItems(view.strengths)), 2), '');
  }
  if (isPresent(view.weaknesses)) {
    lines.push('  WEAKNESSES:', indent(escapeControl(renderStoredItems(view.weaknesses)), 2), '');
  }
  const titles = actionableTitles(view.actionable_points);
  if (titles.length > 0) {
    lines.push('  ACTIONABLE POINTS:');
    titles.forEach((title, i) => lines.push(`    ${i + 1}. ${escapeControl(title)}`));
  }
  lines.push('└─────────────────────────────────────────────────────────────────');
  return lines;
}

/** The content `insights export <format>` writes, or null when the format is unknown. */
export function insightExportContent(
  format: string,
  caseId: string,
  view: InsightView,
): string | null {
  if (format === 'json') return toJson(insightDocument(caseId, view), 2);
  if (format === 'md' || format === 'markdown') {
    const md = escapeMarkdown;
    let content = `# Insights — Case ${md(caseId)}\n\n**Generated:** ${md(view.generated_at)}\n**Runs:** ${view.run_ids.length}\n\n`;
    if (isPresent(view.strengths))
      content += `## Strengths\n\n${md(renderStoredItems(view.strengths))}\n\n`;
    if (isPresent(view.weaknesses))
      content += `## Weaknesses\n\n${md(renderStoredItems(view.weaknesses))}\n\n`;
    return content;
  }
  if (format === 'txt' || format === 'text') {
    return `Insights for Case ${caseId}\nGenerated: ${view.generated_at}\n\nStrengths:\n${renderStoredItems(view.strengths)}\n\nWeaknesses:\n${renderStoredItems(view.weaknesses)}`;
  }
  return null;
}

// ─── Cases and dossiers ──────────────────────────────────────────────────────

/** The text sections of a dossier, as the CLI prints them. */
interface DossierText {
  facts: string;
  issues: string;
  timeline: string;
  finalized: boolean;
  updated_at: string;
}

/** The `cases review-dossier --json` document. */
export function dossierDocument(caseId: string, dossier: DossierText) {
  return {
    case_id: caseId,
    facts: dossier.facts,
    issues: dossier.issues,
    timeline: dossier.timeline,
    finalized: dossier.finalized,
    updated_at: dossier.updated_at,
  };
}

/** Human lines of `cases review-dossier`. */
export function dossierLines(caseId: string, dossier: DossierText): string[] {
  const lines = [
    `┌ Dossier — Case ${caseId} ────────────────────`,
    `\n  Status: ${dossier.finalized ? '✓ Finalized' : 'Draft'}`,
    `  Updated: ${formatDate(dossier.updated_at)}`,
  ];
  if (dossier.facts) lines.push('\n  FACTS:', indent(escapeControl(dossier.facts), 2), '');
  if (dossier.issues) lines.push('  ISSUES:', indent(escapeControl(dossier.issues), 2), '');
  if (dossier.timeline) lines.push('  TIMELINE:', indent(escapeControl(dossier.timeline), 2));
  lines.push('└───────────────────────────────────────────────────────────────');
  return lines;
}

/** Human lines of `cases draft-dossier` (the draft is shown after it is generated). */
export function dossierDraftLines(dossier: DossierText): string[] {
  const lines = ['\nDossier draft:'];
  if (dossier.facts) lines.push(`\n  Facts:\n${indent(escapeControl(dossier.facts), 2)}`);
  if (dossier.issues) lines.push(`\n  Issues:\n${indent(escapeControl(dossier.issues), 2)}`);
  if (dossier.timeline) lines.push(`\n  Timeline:\n${indent(escapeControl(dossier.timeline), 2)}`);
  return lines;
}

/** Human lines of `cases list`. */
export function caseListLines(
  cases: ReadonlyArray<{
    id: string;
    dossier_finalized: boolean;
    procedure_type: string;
    role: string;
    proceeding_start_date: string;
    created_at: string;
  }>,
): string[] {
  const lines = ['┌ Cases ───────────────────────────────────────────────────────', ''];
  for (const c of cases) {
    const finalized = c.dossier_finalized ? '✓' : ' ';
    lines.push(
      `  ${finalized}  ${shortenId(c.id)}  ${c.procedure_type.padEnd(8)} ${c.role.padEnd(16)} ${c.proceeding_start_date}  ${formatDate(c.created_at)}`,
    );
  }
  lines.push(`\nTotal: ${cases.length} case(s)`);
  lines.push('└───────────────────────────────────────────────────────────────');
  return lines;
}

// ─── Keys ────────────────────────────────────────────────────────────────────

/** Human lines of `keys list` (the rows come from the key service). */
export function keyListLines(
  keys: ReadonlyArray<{ provider: string; label?: string | null; created_at: string }>,
): string[] {
  const lines = ['┌ Configured API Keys ───────────────────────────────────', ''];
  for (const key of keys) {
    lines.push(
      `  ${key.provider.padEnd(12)} ${escapeControl(key.label || '(no label)').padEnd(20)} ${key.created_at}`,
    );
  }
  lines.push(`\nTotal: ${keys.length} provider(s)`);
  lines.push('└─────────────────────────────────────────────────────────────');
  return lines;
}
