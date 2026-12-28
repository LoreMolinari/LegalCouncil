import type Database from 'better-sqlite3';
import { EXPORT_FORMATS, type ExportFormat } from '../types/domain.js';
import { ServiceError } from './errors.js';
import { escapeMarkdown } from './markdown.js';
import type { LaunchRegistry } from './launch-registry.js';
import { createPdfReport, type ReportLanguage } from './run-report-pdf.js';
import { getRunResults, listRunTranscript } from './run-reads.js';

export { isReportLanguage, REPORT_LANGUAGES } from './run-report-pdf.js';
export type { ReportLanguage } from './run-report-pdf.js';

type PdfRunExportArtifact = {
  format: 'pdf';
  content: Buffer;
  contentType: 'application/pdf';
};
type TextRunExportArtifact = {
  format: Exclude<ExportFormat, 'pdf'>;
  content: string;
  contentType: string;
};
type RunExportArtifact = PdfRunExportArtifact | TextRunExportArtifact;

function assertExportFormat(format: string): asserts format is ExportFormat {
  if (!EXPORT_FORMATS.includes(format as ExportFormat)) {
    throw new ServiceError(
      'validation',
      `Unsupported export format "${format}". Use one of: ${EXPORT_FORMATS.join(', ')}`,
    );
  }
}

function exportStructuredRun(
  db: Database.Database,
  runId: string,
  format: 'json' | 'ndjson',
  registry: LaunchRegistry,
): TextRunExportArtifact {
  const results = getRunResults(db, runId, registry);
  const transcript = listRunTranscript(db, runId, 100000, 0);
  if (format === 'json') {
    return {
      format,
      content: JSON.stringify({ ...results, transcript }, null, 2),
      contentType: 'application/json',
    };
  }
  const lines = [
    JSON.stringify({ type: 'run', ...results.run }),
    ...results.outcomes.map((outcome) => JSON.stringify({ type: 'outcome', ...outcome })),
    ...transcript.map((entry) => JSON.stringify({ type: 'transcript', ...entry })),
  ];
  return { format, content: lines.join('\n') + '\n', contentType: 'application/x-ndjson' };
}

function exportProseRun(
  db: Database.Database,
  runId: string,
  format: 'md' | 'txt',
  registry: LaunchRegistry,
): TextRunExportArtifact {
  const results = getRunResults(db, runId, registry);
  const transcript = listRunTranscript(db, runId, 100000, 0);
  const title = `Run ${runId} (${results.run.status})`;
  const lines: string[] = [];
  if (format === 'md') {
    const md = escapeMarkdown;
    lines.push(
      `# Run ${md(runId)} (${md(results.run.status)})`,
      '',
      '> Simulazione generata da IA. Non ha valore legale.',
      '',
    );
    for (const outcome of results.outcomes) {
      lines.push(
        `## Sentenza ${md(outcome.id)}`,
        '',
        `**Esito normalizzato:** ${md(outcome.normalized_outcome)}`,
        '',
        '### Fatti',
        md(outcome.fatti),
        '',
        '### Diritto',
        md(outcome.diritto),
        '',
        '### Motivazione',
        md(outcome.motivazione),
        '',
        '### Dispositivo',
        md(outcome.dispositivo),
        '',
      );
    }
    lines.push('## Trascrizione', '');
    for (const entry of transcript) {
      lines.push(
        `**${entry.sequence}. ${md(entry.actor)}** (${md(entry.act_type)}): ${md(entry.content)}`,
        '',
      );
    }
    return { format, content: lines.join('\n'), contentType: 'text/markdown' };
  }
  lines.push(title, '', 'Simulazione generata da IA. Non ha valore legale.', '');
  for (const outcome of results.outcomes) {
    lines.push(`Sentenza ${outcome.id}: ${outcome.normalized_outcome}`, outcome.dispositivo, '');
  }
  for (const entry of transcript) {
    lines.push(`${entry.sequence}. ${entry.actor} (${entry.act_type}): ${entry.content}`);
  }
  return { format, content: lines.join('\n'), contentType: 'text/plain' };
}

export function exportRun(
  db: Database.Database,
  runId: string,
  format: 'pdf',
  registry: LaunchRegistry,
  language?: ReportLanguage,
): Promise<PdfRunExportArtifact>;
export function exportRun(
  db: Database.Database,
  runId: string,
  format: Exclude<ExportFormat, 'pdf'>,
  registry: LaunchRegistry,
): Promise<TextRunExportArtifact>;
export function exportRun(
  db: Database.Database,
  runId: string,
  format: ExportFormat,
  registry: LaunchRegistry,
  language?: ReportLanguage,
): Promise<RunExportArtifact>;
export async function exportRun(
  db: Database.Database,
  runId: string,
  format: ExportFormat,
  registry: LaunchRegistry,
  language: ReportLanguage = 'it',
): Promise<RunExportArtifact> {
  assertExportFormat(format);
  if (format === 'pdf') {
    return {
      format,
      content: await createPdfReport(db, runId, registry, language),
      contentType: 'application/pdf',
    };
  }
  if (format === 'json' || format === 'ndjson') {
    return exportStructuredRun(db, runId, format, registry);
  }
  return exportProseRun(db, runId, format, registry);
}
