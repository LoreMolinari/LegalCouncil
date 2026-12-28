/** Cost caps and run counts typed on the command line are read strictly, never by prefix. */

import { beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setupFrom } from '../../src/cli/runs/create-report.js';
import { createdRunId, makeTempHome, runCli, stderrText } from '../helpers/cli-contract.js';

describe('runs create flags', () => {
  it.each(['3.9', '5abc', '1e1', '0x2', ' 3', ''])('refuses --n-runs %j', (value) => {
    expect(() => setupFrom('civil_ordinary', { nRuns: value })).toThrow(/--n-runs/);
  });

  it.each(['1,50', '1.000,50', '5abc', '1e3', '-1', ''])('refuses --cost-cap %j', (value) => {
    expect(() => setupFrom('civil_ordinary', { costCap: value })).toThrow(/--cost-cap/);
  });

  it('reads plain numbers and keeps the defaults', () => {
    expect(setupFrom('civil_ordinary', { nRuns: '2', costCap: '1.50' })).toMatchObject({
      nRuns: 2,
      capUsd: 1.5,
    });
    expect(setupFrom('civil_ordinary', {})).toMatchObject({ nRuns: 3, capUsd: undefined });
  });
});

describe('runs launch --cap', () => {
  let home: string;
  let runId: string;

  beforeAll(async () => {
    home = makeTempHome('lc-numeric-flags-');
    const atto = join(home, 'atto.txt');
    writeFileSync(atto, 'Atto di citazione. Il convenuto non ha pagato il canone.\n', 'utf8');
    const steps = [
      ['db', 'init'],
      ['cases', 'create', 'civil', 'attore', '2024-01-15', '--id', 'flags-case'],
      ['cases', 'upload', 'flags-case', atto, '--side', 'attore', '--classification', 'claim'],
      ['cases', 'draft-dossier', 'flags-case'],
      ['cases', 'finalize-dossier', 'flags-case'],
    ];
    for (const step of steps) {
      const result = await runCli(['--yes', ...step], { home });
      expect(result.status, result.stderr).toBe(0);
    }
    const created = await runCli(
      ['--yes', 'runs', 'create', 'flags-case', 'civil_ordinary', '--n-runs', '1'],
      { home },
    );
    runId = createdRunId(created);
  }, 180_000);

  it.each(['1,50', '5abc', ''])('refuses %j before anything starts', async (value) => {
    const result = await runCli(['runs', 'launch', runId, '--cap', value, '--yes'], { home });
    expect(result.status).toBe(1);
    expect(stderrText(result)).toMatch(/--cap must be a plain decimal/);
    expect(stderrText(result)).not.toMatch(/No model is selected/);
  });
});
