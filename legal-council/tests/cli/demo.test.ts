import { afterAll, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { makeTempHome, productEvents, runCli } from '../helpers/cli-contract.js';

const home = makeTempHome('lc-demo-');

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('lc demo seed', () => {
  it('seeds in a fresh HOME and returns stable IDs in NDJSON on repeat', async () => {
    const first = await runCli(['--ndjson', 'demo', 'seed', '--case', 'civil'], { home });
    expect(first.status, first.stderr).toBe(0);
    const events = productEvents(first);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'demo_seeded',
      payload: { case_type: 'civil', reused: false },
    });
    const second = await runCli(['--ndjson', 'demo', 'seed', '--case', 'civil'], { home });
    expect(second.status, second.stderr).toBe(0);
    expect(productEvents(second)[0]).toMatchObject({
      type: 'demo_seeded',
      payload: { ...events[0].payload, reused: true },
    });
  });

  it('rejects an invalid case selection', async () => {
    const result = await runCli(['demo', 'seed', '--case', 'other'], { home });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('case must be civil, penal, or all');
  });
});
