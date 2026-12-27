// SQLite datetime('now') stored UTC without a zone; the GUI must not read those rows as local time.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatDate, formatDateTime } from './format';

let savedTz: string | undefined;

beforeEach(() => {
  savedTz = process.env.TZ;
  process.env.TZ = 'Europe/Rome';
});

afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe('formatDateTime', () => {
  it('shows a zone-less SQLite timestamp as the same instant as its UTC form', () => {
    expect(formatDateTime('2025-01-15 10:30:00', 'en-GB')).toBe(
      formatDateTime('2025-01-15T10:30:00Z', 'en-GB'),
    );
    expect(formatDateTime('2025-01-15 10:30:00', 'en-GB')).toContain('11:30');
  });

  it('keeps a timestamp that carries its zone', () => {
    expect(formatDateTime('2025-07-15T10:30:00.000Z', 'en-GB')).toContain('12:30');
  });
});

describe('formatDate', () => {
  it('dates a zone-less SQLite timestamp by its UTC instant', () => {
    expect(formatDate('2025-01-15 23:30:00', 'en-GB')).toBe('16 Jan 2025');
  });

  it('keeps a plain calendar date on its own day', () => {
    expect(formatDate('2025-01-15', 'en-GB')).toBe('15 Jan 2025');
  });
});
