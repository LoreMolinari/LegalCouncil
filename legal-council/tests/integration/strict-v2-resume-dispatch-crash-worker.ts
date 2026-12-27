import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, mode] = process.argv.slice(2);
if (!path || !['inside', 'after'].includes(mode)) throw new Error('Invalid worker arguments');
const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;
const owner = { pid: process.pid, processIdentity: 'resume-owner', handshakeId: 'resume-nonce' };
const preview = previewStrictV2(
  db,
  'root',
  compatibility,
  validateStrictV2History,
  readStrictV2AdmissionBudget,
);
const admission = admitExperimentalStrictV2(
  db,
  {
    version: 2,
    rootId: 'root',
    requestId: 'resume-request',
    previewToken: preview.previewToken,
    approvedCapUsd: 2,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  },
  {
    compatibility,
    validate: validateStrictV2History,
    generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
    owner: { processIdentity: owner.processIdentity, handshakeNonceId: owner.handshakeId },
    operationId: 'resume-operation',
  },
  readStrictV2AdmissionBudget,
);
if (admission.replayed || admission.receipt.decision !== 'accepted')
  throw new Error(`Resume was not accepted: ${JSON.stringify(admission)}`);

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

if (mode === 'inside') {
  db.function('resume_dispatch_crash', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER resume_dispatch_crash
    AFTER INSERT ON main.strict_v2_call_receipts
    WHEN NEW.generation = 2 AND NEW.phase = 'dispatch'
    BEGIN SELECT resume_dispatch_crash(); END`);
}
const { store, writes } = createStrictV2WorkerStore(
  {
    db,
    generation: 2,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  },
  compatibility,
  owner,
);
await runStrictWorker({
  owner,
  lease: { rootId: 'root', epoch: 2 },
  store,
  writes,
  trusted: {
    validate: () => true,
    bind: () => ({
      callOnce: async () => {
        if (mode !== 'after') throw new Error('Provider reached before dispatch committed');
        block();
        throw new Error('Provider unexpectedly unblocked');
      },
      drain: async () => {},
    }),
  },
});
throw new Error('Worker returned before crash boundary');
