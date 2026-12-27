import { existsSync, readFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import {
  previewExperimentalMockResume,
  startExperimentalMockResume,
} from '../../dist/services/strict-v2-resume-integration.js';
import { writeReadyFile } from '../helpers/ready-file.js';

const [path, readyPath, startPath, approvalPath] = process.argv.slice(2);
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);

try {
  const preview = previewExperimentalMockResume(db, 'root');
  if (!preview.eligible || preview.generation !== 2 || !preview.previewToken)
    throw new Error('Expected an eligible generation-two preview');
  writeReadyFile(readyPath, JSON.stringify({ pid: process.pid, token: preview.previewToken }));
  const deadline = Date.now() + 15000;
  while (!existsSync(startPath)) {
    if (Date.now() > deadline) throw new Error('Start barrier timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
  if (approval.previewToken !== preview.previewToken) throw new Error('Preview token changed');
  try {
    const result = await startExperimentalMockResume(db, 'root', approval, new LaunchRegistry());
    if (result.status === 'started') {
      writeSync(1, `${JSON.stringify({ status: result.status, generation: result.generation })}\n`);
      writeSync(1, `${JSON.stringify({ done: await result.done })}\n`);
    } else if (result.status === 'outcome_unknown') {
      writeSync(1, `${JSON.stringify({ status: result.status })}\n`);
      writeSync(1, `${JSON.stringify({ done: await result.done })}\n`);
    } else {
      writeSync(1, `${JSON.stringify({ status: result.status, decision: result.decision })}\n`);
    }
  } catch (error) {
    writeSync(
      1,
      `${JSON.stringify({
        status: 'refused',
        code: typeof error === 'object' && error && 'code' in error ? error.code : null,
        message: error instanceof Error ? error.message : String(error),
      })}\n`,
    );
  }
} finally {
  db.close();
}
