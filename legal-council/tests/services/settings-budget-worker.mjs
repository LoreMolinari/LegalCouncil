import { existsSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { setConfigValue, resetConfigValue, readConfig } from '../../src/services/settings.ts';

const [path, action, ready, start] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
try {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 10000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (action === 'lower') setConfigValue(db, 'global_budget_usd', '50');
  else if (action === 'reset') resetConfigValue(db);
  else {
    db.transaction(() => {
      const budget = Number(readConfig(db).global_budget_usd.value);
      if (60 > budget) throw new Error('budget exceeded');
      db.prepare("UPDATE runs SET status = 'running', cost_cap_usd = 60 WHERE id = 'root'").run();
    }).immediate();
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
