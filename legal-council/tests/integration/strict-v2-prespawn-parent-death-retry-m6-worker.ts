import { readFileSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import type { StrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';

const [path, approvalPath, mode, readyPath] = process.argv.slice(2);
if (!path || !approvalPath || !['owner', 'retry', 'conflict'].includes(mode))
  throw new Error('Invalid parent-death retry arguments');

const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);
const registry = new LaunchRegistry();
const approval = JSON.parse(readFileSync(approvalPath, 'utf8')) as StrictV2Decision['approval'];

try {
  if (mode === 'owner') {
    if (!readyPath) throw new Error('Missing child barrier');
    process.env.NODE_OPTIONS = `--require=${JSON.stringify(
      fileURLToPath(
        new URL('./strict-v2-prespawn-parent-death-retry-m6-gate.cjs', import.meta.url),
      ),
    )}`;
    process.env.LC_PRESPAWN_TEST_READY = readyPath;
  }
  try {
    const result = bridgeStrictV2MockPrespawn(
      db,
      registry,
      mode === 'conflict' ? { ...approval, approvedCapUsd: 1 } : approval,
    );
    writeSync(1, `${JSON.stringify({ result, registered: registry.has('root') })}\n`);
    if (mode === 'owner') {
      if (result.replayed || result.receipt.decision !== 'accepted' || !registry.has('root'))
        throw new Error('Owner did not start an accepted admission');
      await registry.get('root')?.done;
    }
  } catch (error) {
    if (mode !== 'conflict') throw error;
    writeSync(
      1,
      `${JSON.stringify({
        error: error instanceof Error ? error.message : 'unknown',
        registered: registry.has('root'),
      })}\n`,
    );
  }
} finally {
  await registry.stopAll();
  db.close();
}
