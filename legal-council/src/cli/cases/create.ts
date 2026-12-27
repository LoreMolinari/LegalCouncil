/** `lc cases create <procedure_type> <role> <start_date>` — create a case. */

import type { Command } from 'commander';
import * as workspace from '../../services/workspace.js';
import { ServiceError } from '../../services/errors.js';
import { openDb, closeDb } from '../../db/connection.js';
import {
  CASE_ROLES,
  type CaseRole,
  PROCEDURE_TYPES,
  type ProcedureType,
} from '../../types/domain.js';
import { formatDate } from '../utils.js';
import { emitEvent, outputMode, printLines } from '../output.js';
import { fail } from '../fail.js';

export function registerCaseCreate(cases: Command, program: Command): void {
  cases
    .command('create <procedure_type> <role> <start_date>')
    .description('Create a new legal case')
    .option('--id <id>', 'Custom case ID (auto-generated if omitted)')
    .action((procedureType: string, role: string, startDate: string, options: { id?: string }) => {
      const mode = outputMode(program);
      const db = openDb();
      try {
        if (!PROCEDURE_TYPES.includes(procedureType as ProcedureType)) {
          throw new ServiceError(
            'validation',
            `Invalid procedure type "${procedureType}". Valid: ${PROCEDURE_TYPES.join(', ')}`,
          );
        }
        if (!CASE_ROLES.includes(role as CaseRole)) {
          throw new ServiceError(
            'validation',
            `Invalid role "${role}". Valid: ${CASE_ROLES.join(', ')}`,
          );
        }
        const case_ = workspace.createCaseRecord(db, {
          id: options.id,
          procedure_type: procedureType as ProcedureType,
          role: role as CaseRole,
          proceeding_start_date: startDate,
        });
        printLines(mode, [
          'Case created:',
          `  ID:         ${case_.id}`,
          `  Procedure:  ${case_.procedure_type}`,
          `  Role:       ${case_.role}`,
          `  Start date: ${case_.proceeding_start_date}`,
          `  Created:    ${formatDate(case_.created_at)}`,
        ]);
        emitEvent(mode, 'case_created', {
          case_id: case_.id,
          procedure_type: case_.procedure_type,
          role: case_.role,
          start_date: case_.proceeding_start_date,
          created_at: case_.created_at,
        });
      } catch (err) {
        fail(mode, err);
      } finally {
        closeDb();
      }
    });
}
