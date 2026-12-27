import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  decideStrictV2Admission,
  decideStrictV2DiagnosticAdmission,
  admitExperimentalStrictV2,
} from '../../src/db/strict-v2-admission.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, start, ready, requestId, cap, previewToken, experimental] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
try {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 8000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('test barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  const approval = {
    version: 2,
    rootId: 'root',
    requestId,
    previewToken: previewToken ?? 'token',
    approvedCapUsd: Number(cap),
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  } as const;
  const compatibility = {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope: 'account:1',
  } as const;
  const result =
    experimental === 'experimental'
      ? admitExperimentalStrictV2(
          db,
          approval,
          {
            compatibility,
            validate: validateStrictV2History,
            generations: {
              replay: replayStrictV2Generations,
              verify: verifyStrictV2GenerationHistory,
            },
            owner: { processIdentity: 'race-owner', handshakeNonceId: 'race-nonce' },
            operationId: `resume-${requestId}`,
          },
          readStrictV2AdmissionBudget,
        )
      : previewToken === undefined
        ? decideStrictV2Admission(db, approval)
        : decideStrictV2DiagnosticAdmission(
            db,
            approval,
            compatibility,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
          );
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
