import { createRequire } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';

if (process.argv[1]?.endsWith('/strict-v2-supervised-child.js')) {
  const require = createRequire(import.meta.url);
  const Database = require('better-sqlite3');
  const originalPragma = Database.prototype.pragma;
  const installed = new WeakSet();

  Database.prototype.pragma = function (source, options) {
    const result = originalPragma.call(this, source, options);
    if (source === 'synchronous = FULL' && !installed.has(this)) {
      installed.add(this);
      this.function('test_production_dispatch_barrier', () => {
        writeFileSync(process.env.LC_TEST_DISPATCH_READY, String(process.pid));
        while (!existsSync(process.env.LC_TEST_DISPATCH_RELEASE)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        return 0;
      });
      this.exec(`CREATE TEMP TRIGGER test_production_dispatch_barrier
        AFTER INSERT ON main.strict_v2_call_receipts WHEN NEW.phase = 'dispatch'
        BEGIN SELECT test_production_dispatch_barrier(); END`);
    }
    return result;
  };
}
