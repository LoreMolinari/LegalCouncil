import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { ServiceError } from '../../src/services/errors.js';
import { prepareStrictV2OwnedMockBootstrap } from '../../src/services/strict-v2-owned-mock-bootstrap.js';

async function main(): Promise<void> {
  const db = new Database(process.argv[2], { fileMustExist: true });
  prepareStrictV2Writer(db);
  const prepared = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  try {
    const child = await prepareStrictV2OwnedMockBootstrap(db, prepared);
    child.reserve();
    process.send?.({ result: 'committed' });
  } catch (error) {
    process.send?.({
      result: 'refused',
      code: error instanceof ServiceError ? error.code : null,
      message: error instanceof Error ? error.message : 'unknown',
    });
  } finally {
    db.close();
    process.disconnect?.();
  }
}

void main();
