import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertStrictWritePragmas } from '../../src/db/strict-integrity.js';

describe('strict writer connection settings', () => {
  it('checks FULL and foreign keys on each real WAL connection, including after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-strict-pragma-'));
    const path = join(dir, 'strict.db');
    const first = new Database(path);
    let second: Database.Database | undefined;
    let reopened: Database.Database | undefined;
    try {
      expect(first.pragma('journal_mode = WAL', { simple: true })).toBe('wal');
      first.pragma('foreign_keys = ON');
      first.pragma('synchronous = FULL');
      expect(() => assertStrictWritePragmas(first)).not.toThrow();

      second = new Database(path);
      second.pragma('foreign_keys = ON');
      second.pragma('synchronous = NORMAL');
      expect(() => assertStrictWritePragmas(second!)).toThrow(/synchronous FULL/);
      expect(() => assertStrictWritePragmas(first)).not.toThrow();
      second.pragma('synchronous = FULL');
      expect(() => assertStrictWritePragmas(second!)).not.toThrow();
      second.pragma('foreign_keys = OFF');
      expect(() => assertStrictWritePragmas(second!)).toThrow(/foreign_keys/);
      expect(() => assertStrictWritePragmas(first)).not.toThrow();
      second.close();
      second = undefined;

      reopened = new Database(path);
      // Configuration is connection-local: callers must set and check it after every reopen.
      reopened.pragma('foreign_keys = OFF');
      reopened.pragma('synchronous = NORMAL');
      expect(() => assertStrictWritePragmas(reopened!)).toThrow();
      reopened.pragma('foreign_keys = ON');
      reopened.pragma('synchronous = FULL');
      expect(() => assertStrictWritePragmas(reopened!)).not.toThrow();
    } finally {
      reopened?.close();
      second?.close();
      first.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
