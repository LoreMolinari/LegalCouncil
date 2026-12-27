import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { runStrictV2HandshakenMockResumeChild } from '../../src/services/strict-v2-mock-resume-child.js';

const [path, approvalPath, requestedGeneration] = process.argv.slice(2);
const approval = JSON.parse(readFileSync(approvalPath, 'utf8'));
const db = new Database(path);
prepareStrictV2Writer(db);
runStrictV2HandshakenMockResumeChild(db, approval, Number(requestedGeneration ?? 2), 3000)
  .then((outcome) => process.send?.({ result: outcome.status }, () => process.disconnect?.()))
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown error';
    process.send?.({ result: 'refused', message }, () => process.disconnect?.());
  })
  .finally(() => db.close());
