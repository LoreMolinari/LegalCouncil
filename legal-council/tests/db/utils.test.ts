// The one dynamic UPDATE helper (src/db/utils.ts). The row-level rules it sets are pinned here; each
// table's builder is tested with its table.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createCase, openTestDb, resetDb } from '../../src/db/index.js';
import { updateRow } from '../../src/db/utils.js';

afterAll(() => {
  resetDb();
});

const OLD = '2020-01-01T00:00:00.000Z';

describe('updateRow', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetDb();
    db = openTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    db.prepare("UPDATE cases SET name = 'Old', updated_at = ? WHERE id = 'case-1'").run(OLD);
  });

  const row = () =>
    db.prepare("SELECT name, updated_at FROM cases WHERE id = 'case-1'").get() as {
      name: string | null;
      updated_at: string;
    };

  it('leaves columns whose value is undefined as they are', () => {
    updateRow(db, 'cases', { column: 'id', value: 'case-1' }, { name: undefined }, {});
    expect(row().name).toBe('Old');
  });

  it('writes null as NULL', () => {
    updateRow(db, 'cases', { column: 'id', value: 'case-1' }, { name: null });
    expect(row().name).toBeNull();
  });

  it('writes nothing, and does not touch the timestamp, when no column changes', () => {
    expect(
      updateRow(
        db,
        'cases',
        { column: 'id', value: 'case-1' },
        { name: undefined },
        {
          touch: 'updated_at',
        },
      ),
    ).toBe(0);
    expect(row().updated_at).toBe(OLD);
  });

  it('sets the touch column to now when something changes', () => {
    expect(
      updateRow(
        db,
        'cases',
        { column: 'id', value: 'case-1' },
        { name: 'New' },
        {
          touch: 'updated_at',
        },
      ),
    ).toBe(1);
    expect(row().name).toBe('New');
    expect(row().updated_at).not.toBe(OLD);
  });

  it('does not write a column twice when the caller already sets the touch column', () => {
    updateRow(
      db,
      'cases',
      { column: 'id', value: 'case-1' },
      { updated_at: OLD, name: 'X' },
      {
        touch: 'updated_at',
      },
    );
    expect(row().updated_at).toBe(OLD);
  });
});
