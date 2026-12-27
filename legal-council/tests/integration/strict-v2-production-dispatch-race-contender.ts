import { existsSync, writeFileSync, writeSync } from 'node:fs';
import { closeDb, openDb } from '../../dist/db/index.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { startLaunch } from '../../dist/services/run-coordinator.js';

const [path, runId, ready, start] = process.argv.slice(2);
if (!path || !runId || !ready || !start) throw new Error('Missing contender arguments');

const db = openDb({ path });
try {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 15000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('Contender barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  writeSync(1, 'attempting\n');
  try {
    const handle = await startLaunch(db, runId, { registry: new LaunchRegistry() });
    writeSync(1, 'accepted\n');
    await handle.done;
  } catch (error) {
    writeSync(1, `rejected:${(error as { code?: string }).code}\n`);
  }
} finally {
  closeDb();
}
