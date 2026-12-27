import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StrictV2PrespawnNotStarted } from '../../src/services/strict-v2-prespawn-not-started.js';
import { superviseStrictV2PrespawnControl } from '../../src/services/strict-v2-prespawn-supervisor.js';

const mocked = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('../../src/services/strict-v2-prespawn-process.js', () => ({
  spawnStrictV2PrespawnProcess: mocked.spawn,
}));

describe('pre-spawn startup classification', () => {
  it('does not classify an exception from spawn as proven no-child startup', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-spawn-classification-'));
    const db = new Database(join(directory, 'history.sqlite'));
    const failure = new Error('uncertain spawn failure');
    mocked.spawn.mockImplementationOnce((_command, _args, release: () => void) => {
      release();
      throw failure;
    });
    try {
      expect(() =>
        superviseStrictV2PrespawnControl(
          db,
          { rootId: 'root', generation: 2 },
          'ab'.repeat(32),
          process.execPath,
          [],
        ),
      ).toThrow(failure);
      expect(failure).not.toBeInstanceOf(StrictV2PrespawnNotStarted);
      expect(() =>
        superviseStrictV2PrespawnControl(
          db,
          { rootId: 'root', generation: 1 },
          'ab'.repeat(32),
          process.execPath,
          [],
        ),
      ).toThrow(StrictV2PrespawnNotStarted);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
