import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, openDb, openTestDb, resetDb } from '../../src/db/index.js';

afterAll(() => {
  resetDb();
});

describe('test database strategy', () => {
  // ── Fix #5: openTestDb refuses an already-open file DB ─────────────────────

  it('throws when a non-memory database is already open', () => {
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-db-'));
    const path = join(directory, 'legal-council.db');
    try {
      // Open a file-based DB
      openDb({ path });
      // Now openTestDb must refuse
      expect(() => openTestDb()).toThrow(
        /openTestDb\(\) refused: a non-memory database is already open/,
      );
    } finally {
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('succeeds when no database is open (memory only)', () => {
    closeDb();
    const db = openTestDb();
    expect(db.memory).toBe(true);
    db.close();
    resetDb();
  });

  it('refuses a file database outside the temp directory, before creating it', () => {
    resetDb();
    const path = join(process.cwd(), `refused-${process.pid}-${Date.now()}.db`);
    expect(() => openDb({ path })).toThrow(/Refusing to open .* from a test/);
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a temp-directory symlink that leads outside the temp directory', () => {
    resetDb();
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-db-'));
    const link = join(directory, 'outside');
    symlinkSync(process.cwd(), link, 'dir');
    const name = `refused-${process.pid}-${Date.now()}.db`;
    try {
      expect(() => openDb({ path: join(link, name) })).toThrow(/Refusing to open .* from a test/);
      expect(existsSync(join(process.cwd(), name))).toBe(false);
      const dangling = join(directory, 'dangling.db');
      symlinkSync(join(process.cwd(), name), dangling);
      expect(() => openDb({ path: dangling })).toThrow(/Refusing to open .* from a test/);
      expect(existsSync(join(process.cwd(), name))).toBe(false);
    } finally {
      closeDb();
      rmSync(join(process.cwd(), name), { force: true });
      rmSync(join(process.cwd(), `${name}-wal`), { force: true });
      rmSync(join(process.cwd(), `${name}-shm`), { force: true });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves no open database behind when a pragma fails, so another path opens', () => {
    resetDb();
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-db-'));
    const broken = join(directory, 'broken.db');
    writeFileSync(broken, 'this is not a database file '.repeat(100));
    try {
      expect(() => openDb({ path: broken })).toThrow();
      const db = openDb({ path: join(directory, 'good.db') });
      expect(db.open).toBe(true);
    } finally {
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a second database at another path while one is open', () => {
    resetDb();
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-db-'));
    try {
      openDb({ path: join(directory, 'a.db') });
      expect(() => openDb({ path: join(directory, 'b.db') })).toThrow(/already open at/);
    } finally {
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns the open database again for the same path', () => {
    resetDb();
    const first = openTestDb();
    expect(openTestDb()).toBe(first);
    expect(openDb({ path: ':memory:' })).toBe(first);
  });
});
