import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, mode, previewToken] = process.argv.slice(2);
if (!path || !previewToken || !['provenance', 'committed'].includes(mode))
  throw new Error('Invalid crash worker arguments');

const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (mode === 'provenance') {
  db.function('admission_provenance_crash', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER admission_provenance_crash
    AFTER INSERT ON main.strict_v2_accepted_provenance
    WHEN NEW.root_id = 'root' AND NEW.request_id = 'request'
    BEGIN SELECT admission_provenance_crash(); END`);
}

const result = admitExperimentalStrictV2(
  db,
  {
    version: 2,
    rootId: 'root',
    requestId: 'request',
    previewToken,
    approvedCapUsd: 2,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  },
  {
    compatibility: {
      engineRevision: 'strict-worker-v1',
      pricingVersion: 'token-v1',
      credentialScope: 'account:1',
    },
    validate: validateStrictV2History,
    generations: {
      replay: replayStrictV2Generations,
      verify: verifyStrictV2GenerationHistory,
    },
    owner: { processIdentity: 'provenance-owner', handshakeNonceId: 'provenance-nonce' },
    operationId: 'provenance-resume',
  },
  readStrictV2AdmissionBudget,
);
if (mode !== 'committed' || result.replayed || result.receipt.decision !== 'accepted')
  throw new Error(`Admission did not reach the requested boundary: ${JSON.stringify(result)}`);
block();
