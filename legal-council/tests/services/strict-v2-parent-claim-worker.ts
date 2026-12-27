import Database from 'better-sqlite3';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';

const db = new Database(process.argv[2]);
try {
  const claim = claimStrictV2Parent(db, process.argv[3]);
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
