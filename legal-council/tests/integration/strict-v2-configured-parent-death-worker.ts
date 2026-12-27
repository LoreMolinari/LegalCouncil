import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../dist/db/strict-v2-connection.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { bridgeStrictV2ConfiguredPrespawn } from '../../dist/services/strict-v2-prespawn-bridge.js';
import { prepareStrictV2ResumePreview } from '../../dist/services/strict-v2-resume-preview.js';

const [path, scope] = process.argv.slice(2);
if (!path || !scope) throw new Error('Missing parent-death arguments');
const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);
const registry = new LaunchRegistry();
try {
  const preview = prepareStrictV2ResumePreview(db, 'root', {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope: scope,
  });
  const result = bridgeStrictV2ConfiguredPrespawn(
    db,
    registry,
    {
      version: 2,
      rootId: 'root',
      requestId: 'parent-death',
      previewToken: preview.previewToken,
      approvedCapUsd: 2,
      confirmCost: true,
      acknowledgeUncertainCharges: true,
    },
    scope,
    { tokensPerByte: 1, framingTokens: 100 },
  );
  if (result.replayed || result.receipt.decision !== 'accepted')
    throw new Error('Parent-death admission failed');
  await registry.get('root')?.done;
} finally {
  await registry.stopAll();
  db.close();
}
