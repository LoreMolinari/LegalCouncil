import { existsSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../dist/services/strict-v2-prespawn-bridge.js';
import { prepareStrictV2MockResumePreview } from '../../dist/services/strict-v2-resume-preview.js';
import { writeReadyFile } from '../helpers/ready-file.js';

const [path, startPath, readyPath, requestId] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
const registry = new LaunchRegistry();
try {
  const preview = prepareStrictV2MockResumePreview(db, 'root');
  if (!preview.cleanBoundary) throw new Error('Preview is not eligible');
  writeReadyFile(readyPath, JSON.stringify({ pid: process.pid, token: preview.previewToken }));
  const deadline = Date.now() + 15000;
  while (!existsSync(startPath)) {
    if (Date.now() > deadline) throw new Error('Admission barrier timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const approval = {
    version: 2,
    rootId: 'root',
    requestId,
    previewToken: preview.previewToken,
    approvedCapUsd: 2,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  } as const;
  let result: ReturnType<typeof bridgeStrictV2MockPrespawn>;
  while (true) {
    try {
      result = bridgeStrictV2MockPrespawn(db, registry, approval);
      break;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== 'Resume admission is in progress; retry the same approval' ||
        Date.now() > deadline
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  process.stdout.write(JSON.stringify({ result }) + '\n');
  await registry.get('root')?.done;
  process.stdout.write(JSON.stringify({ completed: true }) + '\n');
} finally {
  await registry.stopAll();
  db.close();
}
