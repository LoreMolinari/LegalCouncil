import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  chmodSync,
  linkSync,
  lstatSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { closeDb, openDb } from '../../src/db/connection.js';
import { createRun, updateRun } from '../../src/db/runs.js';
import { seedCase, seedRun } from '../core/insights/fixtures.js';
import { makeTempHome, runCli } from '../helpers/cli-contract.js';

const CASE = 'export-label-case';
const RUN = 'export-label-run';
const RULING = 'FATTI: prova\nDISPOSITIVO: Accoglie la domanda.';
let home: string;

describe('CLI run export safety labels', () => {
  beforeAll(() => {
    home = makeTempHome('lc-export-label-');
    const db = openDb({ path: join(home, '.legal-council', 'legal-council.db') });
    seedCase(db, CASE);
    createRun(db, {
      id: 'export-pending-run',
      case_id: CASE,
      procedure_id: 'civil_ordinary',
      procedure_version: '2',
      n_runs: 1,
      axes_json: '[]',
    });
    updateRun(db, 'export-pending-run', { status: 'pending' });
    seedRun(db, CASE, {
      id: RUN,
      subRuns: [{ id: `${RUN}-1`, normalized: 'favourable', ruling: RULING }],
    });
    closeDb();
  });

  afterAll(() => {
    closeDb();
    rmSync(home, { recursive: true, force: true });
  });

  it.each(['md', 'markdown', 'txt', 'text'])(
    'labels the simulated ruling and supplies a disclaimer in %s stdout and file',
    async (format) => {
      const path = join(home, `export-${format}`);
      const stdout = await runCli(['runs', 'export', RUN, format], { home });
      const written = await runCli(['runs', 'export', RUN, format, '--output', path], { home });
      expect(stdout.status, stdout.stderr).toBe(0);
      expect(written.status, written.stderr).toBe(0);
      for (const content of [stdout.stdout, readFileSync(path, 'utf8')]) {
        expect(content).toContain('sentenza è simulata');
        expect(content).toContain('generati da IA');
        expect(content).toContain('Non ha valore legale');
        expect(content).toContain('non costituisce consulenza legale');
        expect(content).toContain('sentenza simulata');
        expect(content).toContain(RULING);
        expect(content).not.toContain(home);
      }
    },
  );

  it.each(['md', 'txt'])('keeps the disclaimer on an empty %s export', async (format) => {
    const result = await runCli(['runs', 'export', 'export-pending-run', format], { home });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sentenza è simulata');
    expect(result.stdout).toContain('possono essere generati da IA');
    expect(result.stdout).toContain('Non ha valore legale');
  });

  it('preserves structured export shapes and ruling content', async () => {
    const json = await runCli(['runs', 'export', RUN, 'json'], { home });
    const ndjson = await runCli(['runs', 'export', RUN, 'ndjson'], { home });
    expect(json.status, json.stderr).toBe(0);
    expect(ndjson.status, ndjson.stderr).toBe(0);
    const document = JSON.parse(json.stdout);
    expect(Object.keys(document).sort()).toEqual(
      ['run_id', 'case_id', 'status', 'procedure_id', 'transcript'].sort(),
    );
    expect(document.transcript[0].content).toBe(RULING);
    const lines = ndjson.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines[1].content).toBe(RULING);
    expect(lines[1].is_ai_generated).toBe(true);
    expect(json.stdout).not.toContain(home);
    expect(ndjson.stdout).not.toContain(home);
  });

  it.each(['md', 'pdf'])(
    'writes a %s export readable only by the user, also over an existing file',
    async (format) => {
      const fresh = join(home, `private-${format}`);
      const existing = join(home, `existing-${format}`);
      writeFileSync(existing, 'old');
      chmodSync(existing, 0o644);
      const savedUmask = process.umask(0o022);
      try {
        for (const path of [fresh, existing]) {
          const result = await runCli(['runs', 'export', RUN, format, '--output', path], { home });
          expect(result.status, result.stderr).toBe(0);
          expect(statSync(path).mode & 0o777, path).toBe(0o600);
          expect(readFileSync(path, 'latin1')).not.toBe('old');
        }
      } finally {
        process.umask(savedUmask);
      }
    },
  );

  it.each(['md', 'pdf'])(
    'refuses to export %s through a symlink and leaves its target alone',
    async (format) => {
      const target = join(home, `victim-${format}`);
      const link = join(home, `link-${format}`);
      writeFileSync(target, 'victim content');
      chmodSync(target, 0o644);
      symlinkSync(target, link);
      const result = await runCli(['runs', 'export', RUN, format, '--output', link], { home });
      expect(result.status).not.toBe(0);
      expect(readFileSync(target, 'utf8')).toBe('victim content');
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    },
  );

  it.each(['md', 'pdf'])(
    'refuses to export %s over a hard-linked file and leaves both names alone',
    async (format) => {
      const original = join(home, `hardlink-victim-${format}`);
      const alias = join(home, `hardlink-alias-${format}`);
      writeFileSync(original, 'victim content');
      chmodSync(original, 0o644);
      linkSync(original, alias);
      const result = await runCli(['runs', 'export', RUN, format, '--output', alias], { home });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/hard link/);
      expect(readFileSync(original, 'utf8')).toBe('victim content');
      expect(statSync(original).mode & 0o777).toBe(0o644);
    },
  );

  it('still writes an export to /dev/stdout', async () => {
    const result = await runCli(['runs', 'export', RUN, 'md', '--output', '/dev/stdout'], { home });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(RULING);
  });

  it('refuses a FIFO without blocking, with or without a reader on it', async () => {
    const fifo = join(home, 'export.fifo');
    execFileSync('mkfifo', [fifo]);
    const lonely = await runCli(['runs', 'export', RUN, 'md', '--output', fifo], {
      home,
      timeoutMs: 20_000,
    });
    expect(lonely.status).not.toBe(0);

    const reader = spawn('cat', [fifo]);
    let received = '';
    reader.stdout.on('data', (chunk: Buffer) => (received += chunk.toString()));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const result = await runCli(['runs', 'export', RUN, 'md', '--output', fifo], {
      home,
      timeoutMs: 20_000,
    });
    reader.kill();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/not a regular file/);
    expect(received).toBe('');
  });

  it('refuses a symlink to a FIFO', async () => {
    const fifo = join(home, 'linked.fifo');
    const link = join(home, 'fifo-link');
    execFileSync('mkfifo', [fifo]);
    symlinkSync(fifo, link);
    const result = await runCli(['runs', 'export', RUN, 'md', '--output', link], {
      home,
      timeoutMs: 20_000,
    });
    expect(result.status).not.toBe(0);
  });

  it('still writes an export to /dev/null', async () => {
    const result = await runCli(['runs', 'export', RUN, 'md', '--output', '/dev/null'], { home });
    expect(result.status, result.stderr).toBe(0);
  });
});
