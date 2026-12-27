import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { prepareStrictV2OwnedConfiguredBootstrap } from '../../src/services/strict-v2-owned-configured-bootstrap.js';
import { runStrictV2OwnedConfiguredLifecycle } from '../../src/services/strict-v2-owned-configured-lifecycle.js';

async function main(): Promise<void> {
  const db = new Database(process.argv[2], { fileMustExist: true });
  prepareStrictV2Writer(db);
  const prepared = JSON.parse(readFileSync(process.argv[3], 'utf8')) as Awaited<
    ReturnType<
      typeof import('../../src/services/strict-v2-configured-preparation.js').prepareStrictV2ConfiguredLaunch
    >
  >;
  try {
    const child = await prepareStrictV2OwnedConfiguredBootstrap(db, prepared);
    const controller = new AbortController();
    if (process.argv[4] === 'stop') controller.abort();
    const result = await runStrictV2OwnedConfiguredLifecycle(
      db,
      child,
      prepared.snapshot.run.provider.credentialScope,
      { tokensPerByte: 1, framingTokens: 100 },
      controller.signal,
    );
    process.send?.({ result: result.status });
  } finally {
    db.close();
    process.disconnect?.();
  }
}

void main();
