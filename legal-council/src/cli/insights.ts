/**
 * Insights subcommand — view and export aggregated insights.
 *
 * Data comes from the workspace service; rendering lives in `render.ts`.
 */

import type { Command } from 'commander';
import { openDb, closeDb } from '../db/connection.js';
import { generateInsights, getInsightView, type InsightView } from '../services/workspace.js';
import { emitEvent, outputMode, printDocument, printLines } from './output.js';
import { fail } from './fail.js';
import { escapeControl } from './format.js';
import { writePrivateFile } from './private-file.js';
import { insightDocument, insightExportContent, insightShowLines } from './render.js';

export function registerInsightsCommands(program: Command): void {
  const insightsCmd = program.command('insights');
  insightsCmd.description('View and export case insights');

  // ─── insights show ─────────────────────────────────────────────────────

  insightsCmd
    .command('show <case_id>')
    .description('Show aggregated insights for a case')
    .option('--regenerate', 'Re-generate insights from completed runs')
    .option('--json', 'Output as JSON')
    .action((caseId: string, options: { regenerate?: boolean; json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        let view: InsightView | null;
        try {
          if (options.regenerate) {
            printLines(mode, ['Regenerating insights from completed runs…']);
            view = generateInsights(db, caseId);
            printLines(mode, [
              `Insights regenerated for case ${caseId} (${view.run_ids.length} completed runs)`,
            ]);
          } else {
            view = getInsightView(db, caseId);
          }
        } catch (err) {
          fail(mode, err);
        }

        if (!view) {
          printDocument(mode, null);
          printLines(mode, [
            'No insights available. Run simulations first, then use --regenerate.',
          ]);
          return;
        }

        printDocument(mode, insightDocument(caseId, view));
        printLines(mode, insightShowLines(caseId, view));
        emitEvent(mode, 'insights_shown', { case_id: caseId, run_count: view.run_ids.length });
      } finally {
        closeDb();
      }
    });

  // ─── insights export ───────────────────────────────────────────────────

  insightsCmd
    .command('export <case_id> <format>')
    .description('Export insights to a file (json|md|txt)')
    .option('--output <path>', 'Output file path (stdout if omitted)')
    .action((caseId: string, format: string, options: { output?: string }) => {
      const mode = outputMode(program);
      const db = openDb();
      try {
        let view: InsightView | null;
        try {
          view = getInsightView(db, caseId);
        } catch (err) {
          fail(mode, err);
        }
        if (!view) {
          fail(mode, new Error(`No insights found for case ${caseId}.`));
        }
        const content = insightExportContent(format, caseId, view);
        if (content === null) {
          fail(mode, new Error(`Unknown format: "${format}". Use: json, md, txt.`));
        }
        if (mode === 'ndjson' && !options.output) {
          fail(mode, new Error('--ndjson export needs --output: stdout carries events only.'));
        }

        if (options.output) {
          try {
            writePrivateFile(options.output, content);
          } catch (err) {
            fail(mode, err);
          }
          printLines(mode, [`Exported insights to ${options.output}`]);
        } else {
          printLines(mode, [format === 'json' ? content : escapeControl(content)]);
        }

        emitEvent(mode, 'insights_exported', {
          case_id: caseId,
          format,
          output_path: options.output,
        });
      } finally {
        closeDb();
      }
    });
}
