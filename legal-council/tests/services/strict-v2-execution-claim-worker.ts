import Database from 'better-sqlite3';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';

const db = new Database(process.argv[2]);
try {
  const claim = claimStrictV2Execution(db, process.argv[3]);
  process.send?.({ status: 'acquired' });
  process.on('message', (message: unknown) => {
    if (message === 'release') {
      claim.release();
      db.close();
      process.disconnect?.();
    }
  });
} catch {
  db.close();
  process.send?.({ status: 'unavailable' }, () => process.disconnect?.());
}
