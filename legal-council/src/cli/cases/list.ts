/** `lc cases list` — every case, optionally filtered by procedure type. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import { listCaseRecords } from '../../services/cases.js';
import { emitEvent, outputMode, printDocument, printLines } from '../output.js';
import { caseListLines } from '../render.js';
import type { ProcedureType } from '../../types/domain.js';

export function registerCaseList(cases: Command, program: Command): void {
  cases
    .command('list')
    .description('List all cases')
    .option('--procedure-type <type>', 'Filter by procedure type (civil|penal)')
    .option('--json', 'Output as JSON')
    .action((options: { procedureType?: string; json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        const cases = listCaseRecords(
          db,
          options.procedureType ? { procedure_type: options.procedureType as ProcedureType } : {},
        );
        printDocument(mode, cases);
        printLines(mode, cases.length === 0 ? ['No cases found.'] : caseListLines(cases));
        emitEvent(mode, 'cases_listed', { count: cases.length });
      } finally {
        closeDb();
      }
    });
}
