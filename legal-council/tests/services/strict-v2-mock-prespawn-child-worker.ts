import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { runStrictV2PrespawnMockResumeChild } from '../../src/services/strict-v2-mock-prespawn-child.js';

const db = new Database(process.argv[2], { fileMustExist: true });
prepareStrictV2Writer(db);
process.on('message', () => {});
globalThis.fetch = async () => {
  throw new Error('Network forbidden');
};

void runStrictV2PrespawnMockResumeChild(db, { rootId: 'root', generation: 2 })
  .then((result) => process.send?.({ kind: 'result', result }))
  .catch((error: unknown) =>
    process.send?.({ kind: 'failure', message: error instanceof Error ? error.message : 'failed' }),
  );
