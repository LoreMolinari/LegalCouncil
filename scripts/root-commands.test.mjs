import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
const projectScripts = JSON.parse(
  readFileSync(join(root, 'legal-council/package.json'), 'utf8'),
).scripts;

for (const command of ['setup:all', 'start', 'demo']) {
  test(`root ${command} delegates to the Legal Council script`, () => {
    assert.equal(typeof projectScripts[command], 'string');
    const temporary = mkdtempSync(join(tmpdir(), 'lc-root-command-'));
    const log = join(temporary, 'arguments');
    try {
      writeFileSync(
        join(temporary, 'npm'),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$COMMAND_LOG"\nexit "${COMMAND_EXIT:-0}"\n',
        { mode: 0o755 },
      );
      const result = spawnSync('sh', ['-c', scripts[command]], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${temporary}:${process.env.PATH}`, COMMAND_LOG: log },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
        '--prefix',
        'legal-council',
        'run',
        command,
      ]);
      const failure = spawnSync('sh', ['-c', scripts[command]], {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${temporary}:${process.env.PATH}`,
          COMMAND_LOG: log,
          COMMAND_EXIT: '17',
        },
      });
      assert.equal(failure.status, 17);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}
