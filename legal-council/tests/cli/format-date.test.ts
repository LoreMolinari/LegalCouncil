// SQLite datetime('now') stored UTC without a zone; the CLI must not read those rows as local time.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatDate } from '../../src/cli/utils.js';

let savedTz: string | undefined;

beforeEach(() => {
  savedTz = process.env.TZ;
  process.env.TZ = 'Europe/Rome';
});

afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe('formatDate', () => {
  it('reads a zone-less SQLite timestamp as UTC', () => {
    expect(formatDate('2025-01-15 10:30:00')).toBe('15/01/2025 11:30');
  });

  it('shows an ISO UTC timestamp in local time', () => {
    expect(formatDate('2025-07-15T10:30:00.000Z')).toBe('15/07/2025 12:30');
  });
});
