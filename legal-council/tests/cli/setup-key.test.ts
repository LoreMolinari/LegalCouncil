/**
 * `setup --key` and `keys set` take a key reference, never the key itself: the help text does not
 * offer one, and resolveSetupKey never returns its input as the key.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSetupKey } from '../../src/cli/keys.js';
import { makeTempHome, runCli } from '../helpers/cli-contract.js';

const home = makeTempHome('lc-setup-key-');

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('setup key input', () => {
  it('does not offer a raw key in the help text', async () => {
    const setup = await runCli(['setup', '--help'], { home });
    expect(setup.stdout).toContain('env:VAR_NAME');
    expect(setup.stdout).not.toMatch(/--key <[^>]+>\s+API key/);
    const keys = await runCli(['keys', 'set', '--help'], { home });
    expect(keys.stdout).not.toMatch(/\[key\]/);
    expect(keys.stdout).toContain('env:VAR_NAME');
  });

  it('refuses an input that is not env:, keychain: or an existing file, instead of returning it', async () => {
    const missing = join(home, 'no-such-key-file');
    await expect(resolveSetupKey(missing)).rejects.toThrow(/key file/);
    await expect(resolveSetupKey('sk-literal-key-12345678')).rejects.not.toThrow(/sk-literal-key/);
  });
});
