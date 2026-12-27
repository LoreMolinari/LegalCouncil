import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { closeStrictV2Reconciliation } from '../../src/db/strict-v2-reconciliation-barrier.js';
import { claimStrictV2StartupIntent } from '../../src/db/strict-v2-startup-intent.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import type { StrictV2Decision } from '../../src/db/strict-v2-decisions.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, action, termsJson, nonce, ready, start, inside, release] = process.argv.slice(2);
if (!path || !action || !termsJson || !nonce || !ready || !start || !inside || !release)
  throw new Error('Invalid reconciliation race worker arguments');

const approval = JSON.parse(termsJson) as StrictV2Decision['approval'];
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);

function waitFor(pathname: string): void {
  const deadline = Date.now() + 15000;
  while (!existsSync(pathname)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pathname}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

function pauseAdmission(): void {
  db.function('pause_reconciliation_race', () => {
    writeFileSync(inside, 'inside');
    waitFor(release);
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER reconciliation_race_pause
    AFTER INSERT ON main.strict_v2_resume_decisions
    WHEN NEW.decision = 'accepted'
    BEGIN SELECT pause_reconciliation_race(); END`);
}

function admit(): unknown {
  return admitExperimentalStrictV2(
    db,
    approval,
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
      owner: { processIdentity: `race-${process.pid}`, handshakeNonceId: 'race-nonce' },
      operationId: `race-resume-${process.pid}`,
      startupIntentNonce: nonce,
    },
    readStrictV2AdmissionBudget,
  );
}

try {
  if (action === 'admit-paused') pauseAdmission();
  writeFileSync(ready, 'ready');
  waitFor(start);
  if (action === 'reconcile') {
    writeFileSync(inside, 'attempting');
    process.stdout.write(JSON.stringify(closeStrictV2Reconciliation(db, approval)));
  } else if (action === 'admit' || action === 'admit-paused') {
    process.stdout.write(JSON.stringify(admit()));
  } else if (action === 'claim') {
    process.stdout.write(JSON.stringify({ nonce: claimStrictV2StartupIntent(db, approval) }));
  } else {
    throw new Error(`Unknown reconciliation race action: ${action}`);
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
