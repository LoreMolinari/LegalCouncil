import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { updateRun } from '../../src/db/runs.js';

// Test process: synthetic v2 rows exercise serialization only, not a real launch or lease.
const [mode, path, ready, release] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);
try {
  if (mode === 'claim') {
    strictV2Write(db, () => {
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
      db.prepare(
        `INSERT INTO strict_v2_roots VALUES
        ('root', 2, 'synthetic', 'strict_initial_launch', ?, ?, 10, 0, 1)`,
      ).run(Buffer.from('{}'), canonicalJsonSha256({}));
      db.prepare(
        `INSERT INTO strict_v2_attempts VALUES
        ('root', 1, ?, 'synthetic', 'synthetic', 'active', 'now', NULL)`,
      ).run(process.pid);
      writeFileSync(ready, 'locked');
      const deadline = Date.now() + 8000;
      while (!existsSync(release)) {
        if (Date.now() > deadline) throw new Error('barrier timed out');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    });
    writeFileSync(`${ready}.committed`, 'committed');
    // Keep the exact child process alive for the recovery check.
    const deadline = Date.now() + 8000;
    while (!existsSync(`${release}.exit`)) {
      if (Date.now() > deadline) throw new Error('exit barrier timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  } else if (mode === 'legacy') {
    writeFileSync(ready, 'started');
    updateRun(db, 'root', { heartbeat_at: 'legacy-write' });
  } else throw new Error('Unknown mode');
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
