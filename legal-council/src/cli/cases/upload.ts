/** `lc cases upload <case_id> <file>` — store a document on a case. */

import type { Command } from 'commander';
import * as workspace from '../../services/workspace.js';
import { openDb, closeDb } from '../../db/connection.js';
import { formatFileSize } from '../utils.js';
import { emitEvent, outputMode, printLines } from '../output.js';
import { fail } from '../fail.js';

export function registerCaseUpload(cases: Command, program: Command): void {
  cases
    .command('upload <case_id> <file>')
    .description('Upload a document to a case (a managed copy is stored)')
    .requiredOption(
      '--side <side>',
      'Document side (civil: attore|convenuto|sistema; penal: difesa|pm|parte_civile|sistema)',
    )
    .requiredOption(
      '--classification <type>',
      'Classification (claim|defense|evidence|submission|testimony|other)',
    )
    .action(
      async (
        caseId: string,
        filePath: string,
        options: { side: string; classification: string },
      ) => {
        const mode = outputMode(program);
        const db = openDb();
        try {
          const fs = await import('node:fs');
          const { basename, resolve } = await import('node:path');
          const resolvedPath = resolve(filePath);
          if (!fs.existsSync(resolvedPath))
            fail(mode, new Error(`File not found: ${resolvedPath}`));
          const size = fs.statSync(resolvedPath).size;
          if (size > workspace.MAX_DOCUMENT_BYTES)
            fail(mode, new Error(`File too large: ${formatFileSize(size)} (max 50 MB)`));

          // The text check (no extractable text is refused) lives in the async path the API uses.
          const doc = await workspace.uploadDocumentWithText(db, caseId, {
            filename: basename(resolvedPath),
            data: fs.readFileSync(resolvedPath),
            side: options.side,
            classification: options.classification,
          });

          printLines(mode, [
            `Document uploaded: ${doc.filename} (${formatFileSize(doc.size_bytes)}) [${doc.side} / ${doc.classification}]`,
          ]);
          emitEvent(mode, 'document_uploaded', {
            case_id: caseId,
            document_id: doc.id,
            filename: doc.filename,
            file_path: resolvedPath,
            side: doc.side,
            classification: doc.classification,
            size_bytes: doc.size_bytes,
          });
        } catch (err) {
          fail(mode, err);
        } finally {
          closeDb();
        }
      },
    );
}
