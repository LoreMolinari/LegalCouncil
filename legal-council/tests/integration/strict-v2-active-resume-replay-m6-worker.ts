import { readFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { startExperimentalMockResume } from '../../dist/services/strict-v2-resume-integration.js';

const [path, approvalPath, mode] = process.argv.slice(2);
if (!path || !approvalPath || !['owner', 'replay', 'conflict'].includes(mode))
  throw new Error('Invalid worker arguments');

const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
if (mode === 'conflict') approval.approvedCapUsd += 1;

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
    })}\n`,
  );
} finally {
  db.close();
}
