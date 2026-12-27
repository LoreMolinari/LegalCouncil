import { existsSync, readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import {
  previewExperimentalMockResume,
  startExperimentalMockResume,
} from '../../dist/services/strict-v2-resume-integration.js';
import { writeReadyFile } from '../helpers/ready-file.js';

const [path, startPath, readyPath, tokenPath, requestId] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
try {
  const preview = previewExperimentalMockResume(db, 'root');
  if (!preview.eligible || preview.generation !== 2 || !preview.previewToken)
    throw new Error('Contender did not observe an eligible generation-two preview');
  writeReadyFile(readyPath, JSON.stringify({ pid: process.pid, token: preview.previewToken }));
  const deadline = Date.now() + 15000;
  while (!existsSync(startPath)) {
    if (Date.now() > deadline) throw new Error('Admission start barrier timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const token = readFileSync(tokenPath, 'utf8');
  if (token !== preview.previewToken) throw new Error('Contenders did not share the preview');
  const approval = {
    requestId,
    previewToken: token,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  try {
    const result = await startExperimentalMockResume(db, 'root', approval, new LaunchRegistry());
    if (result.status === 'started') {
      process.stdout.write(
        JSON.stringify({ requestId, status: result.status, generation: result.generation }),
      );
      process.stdout.write('\n');
      process.stdout.write(JSON.stringify({ requestId, done: await result.done }) + '\n');
    } else if (result.status === 'outcome_unknown') {
      process.stdout.write(JSON.stringify({ requestId, status: result.status }) + '\n');
      process.stdout.write(JSON.stringify({ requestId, done: await result.done }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ requestId, status: result.status }) + '\n');
    }
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        requestId,
        status: 'refused',
        code: typeof error === 'object' && error && 'code' in error ? error.code : null,
        message: error instanceof Error ? error.message : String(error),
      }) + '\n',
    );
  }
} finally {
  db.close();
}
