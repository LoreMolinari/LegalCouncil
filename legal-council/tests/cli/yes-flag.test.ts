/** `-y, --yes` skips the disclaimer and the `runs launch` confirmation block. */

import { beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createdRunId,
  makeTempHome,
  ndjsonEvents,
  runCli,
  stderrText,
  stripAnsi,
} from '../helpers/cli-contract.js';

const ATTO = `TRIBUNALE DI MILANO
Atto di citazione. Il convenuto non ha pagato il canone di locazione di gennaio 2024.
Si chiede la condanna al pagamento di euro 1.200 oltre interessi.
`;

let home: string;
let runId: string;

async function lcOk(...args: string[]) {
  const result = await runCli(['--yes', ...args], { home });
  expect(result.status, `lc ${args.join(' ')}\n${result.stderr}`).toBe(0);
  return result;
}

beforeAll(async () => {
  home = makeTempHome('lc-yes-flag-');
  const atto = join(home, 'atto.txt');
  writeFileSync(atto, ATTO, 'utf8');
  await lcOk('db', 'init');
  await lcOk('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', 'yes-case');
  await lcOk('cases', 'upload', 'yes-case', atto, '--side', 'attore', '--classification', 'claim');
  await lcOk('cases', 'draft-dossier', 'yes-case');
  await lcOk('cases', 'finalize-dossier', 'yes-case');
  runId = createdRunId(
    await lcOk('runs', 'create', 'yes-case', 'civil_ordinary', '--n-runs', '1', '--cost-cap', '5'),
  );
}, 180_000);

describe('the global --yes flag', () => {
  it.each([['--yes'], ['-y']])('%s skips the disclaimer on a fresh install', async (flag) => {
    const fresh = makeTempHome('lc-yes-fresh-');
    const result = await runCli([flag, '--ndjson', 'version'], { home: fresh });
    expect(result.status).toBe(0);
    expect(ndjsonEvents(result).some((e) => e.type === 'disclaimer_shown')).toBe(false);
    expect(stderrText(result)).not.toMatch(/disclaimer/i);
  });

  it('without --yes the disclaimer is shown', async () => {
    const fresh = makeTempHome('lc-yes-fresh-');
    const result = await runCli(['--ndjson', 'version'], { home: fresh });
    expect(ndjsonEvents(result).find((e) => e.type === 'disclaimer_shown')?.payload.shown).toBe(
      true,
    );
  });
});

describe('lc runs launch --yes', () => {
  it('prints the cost confirmation without --yes', async () => {
    const result = await runCli(['runs', 'launch', runId], { home });
    expect(stripAnsi(result.stdout)).toContain('WARNING: Estimated cost');
  });

  it.each([
    [['runs', 'launch', '<run>', '--yes']],
    [['runs', 'launch', '<run>', '-y']],
    [['--yes', 'runs', 'launch', '<run>']],
  ])('skips the cost confirmation for lc %j', async (args) => {
    const result = await runCli(
      args.map((a) => (a === '<run>' ? runId : a)),
      { home },
    );
    // No model is configured, so the launch fails after the confirmation step.
    expect(result.status).toBe(1);
    expect(stderrText(result)).toMatch(/No model is selected/);
    expect(stripAnsi(result.stdout)).not.toContain('WARNING: Estimated cost');
  });
});
