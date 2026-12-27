import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { startLaunch } from '../../dist/services/run-launch.js';
import {
  bridgeStrictV2ConfiguredPrespawn,
  bridgeStrictV2MockPrespawn,
} from '../../dist/services/strict-v2-prespawn-bridge.js';
import { writeReadyFile } from '../helpers/ready-file.js';

const [path, action, token, ready, release, requestId = 'production-mixed-budget'] =
  process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
const registry = new LaunchRegistry();

async function waitForRelease() {
  const deadline = Date.now() + 20000;
  while (!existsSync(release)) {
    if (Date.now() > deadline) throw new Error('Release barrier timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

try {
  if (action === 'race-launch' || action === 'race-resume') {
    writeReadyFile(ready, JSON.stringify({ status: 'waiting', pid: process.pid }));
    await waitForRelease();
    if (action === 'race-launch') {
      try {
        const handle = await startLaunch(db, 'other', { registry });
        process.stdout.write(JSON.stringify({ decision: 'accepted' }) + '\n');
        await handle.done;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'budget_exceeded')
          throw error;
        process.stdout.write(JSON.stringify({ decision: 'rejected', code: error.code }) + '\n');
      }
    } else {
      const result = bridgeStrictV2MockPrespawn(db, registry, {
        version: 2,
        rootId: 'root',
        requestId,
        previewToken: token,
        approvedCapUsd: 2,
        confirmCost: true,
        acknowledgeUncertainCharges: true,
      });
      process.stdout.write(
        JSON.stringify({ decision: result.receipt.decision, code: result.receipt.code }) + '\n',
      );
      await registry.get('root')?.done;
    }
  } else if (action === 'launch') {
    const handle = await startLaunch(db, 'other', { registry });
    writeReadyFile(ready, JSON.stringify({ status: 'started', pid: process.pid }));
    const result = await handle.done;
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (action === 'resume' || action === 'resume-hold' || action === 'configured-resume') {
    const approval = {
      version: 2,
      rootId: 'root',
      requestId,
      previewToken: token,
      approvedCapUsd: 2,
      confirmCost: true,
      acknowledgeUncertainCharges: true,
    } as const;
    const result =
      action === 'configured-resume'
        ? bridgeStrictV2ConfiguredPrespawn(db, registry, approval, release, {
            tokensPerByte: 1,
            framingTokens: 100,
          })
        : bridgeStrictV2MockPrespawn(db, registry, approval);
    writeReadyFile(ready, JSON.stringify({ result, pid: process.pid }));
    if (action === 'resume-hold') {
      const deadline = Date.now() + 20000;
      while (!existsSync(release)) {
        if (Date.now() > deadline) throw new Error('Release barrier timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    await registry.get('root')?.done;
    process.stdout.write(JSON.stringify({ result }) + '\n');
  } else if (action === 'launch-refused') {
    try {
      await startLaunch(db, 'other', { registry });
      throw new Error('Launch unexpectedly accepted');
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'budget_exceeded')
        throw error;
      writeReadyFile(ready, JSON.stringify({ code: error.code, pid: process.pid }));
    }
    await waitForRelease();
  } else {
    throw new Error('Unknown worker action');
  }
} finally {
  await registry.stopAll();
  db.close();
}
