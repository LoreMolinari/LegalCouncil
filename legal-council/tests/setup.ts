/**
 * Runs before every test file. Points HOME at a throwaway directory so the
 * suite never reads or writes the user's default database
 * (~/.legal-council/legal-council.db) or their user-defined procedures, and
 * forbids the OS keychain (inherited by spawned CLIs) so no test can touch the
 * user's stored provider keys.
 */

import { afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const testHome = mkdtempSync(join(tmpdir(), 'legal-council-test-home-'));
process.env.HOME = testHome;
process.env.LC_TEST_FORBID_OS_KEYCHAIN = '1';

afterAll(() => {
  rmSync(testHome, { recursive: true, force: true });
});
