import Database from 'better-sqlite3';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';

const path = process.argv[2];
const ownerPid = Number(process.argv[3]);
const db = new Database(path, { readonly: true });
try {
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: 'test-process',
    handshakeNonceId: 'test-nonce',
  });
  try {
    writes.verifyLease(
      { pid: ownerPid, processIdentity: 'test-process', handshakeId: 'test-nonce' },
      { rootId: 'root', epoch: 1 },
    );
    process.stdout.write('accepted');
  } catch (error) {
    process.stdout.write(error instanceof Error ? error.message : 'unknown error');
  }
} finally {
  db.close();
}
