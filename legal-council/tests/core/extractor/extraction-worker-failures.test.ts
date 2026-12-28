import { describe, expect, it, vi } from 'vitest';
import { join, sep } from 'node:path';
import {
  packagesDirOf,
  runExtractionWorker,
} from '../../../src/core/extractor/extraction-worker.js';

function job(source: string) {
  return {
    source,
    workerData: {},
    data: new Uint8Array([1, 2, 3]),
    timeoutMs: 10_000,
    label: 'TEST',
  };
}

describe('extraction worker failures', () => {
  it('rejects with the error a crashing worker throws', async () => {
    await expect(runExtractionWorker(job("throw new Error('parser crashed')"))).rejects.toThrow(
      'parser crashed',
    );
  });

  it('rejects when the worker exits without a reply', async () => {
    await expect(runExtractionWorker(job('process.exit(3)'))).rejects.toThrow(
      'TEST extraction stopped',
    );
  });

  it('terminates a worker that stays open after a successful reply', async () => {
    const source = `
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', () => {});
      parentPort.postMessage({ ok: true, text: 'fine' });
    `;
    await expect(runExtractionWorker(job(source))).resolves.toEqual({
      text: 'fine',
    });
  });

  it('runs under another PID without inheriting environment credentials or Node options', async () => {
    vi.stubEnv('LC_EXTRACTOR_TEST_SECRET', 'fixture-only');
    vi.stubEnv('NODE_OPTIONS', '--require=./nonexistent-extractor-test-preload.cjs');
    vi.stubEnv('NODE_V8_COVERAGE', 'fixture-only');
    try {
      const result = await runExtractionWorker(
        job(`
        require('node:worker_threads').parentPort.postMessage({
          ok: true,
          text: JSON.stringify({ pid: process.pid, inherited: [
            'LC_EXTRACTOR_TEST_SECRET', 'NODE_OPTIONS', 'NODE_V8_COVERAGE',
          ].filter((key) => key in process.env) }),
        });
      `),
      );
      const observed = JSON.parse(result.text);
      expect(observed.pid).not.toBe(process.pid);
      expect(observed.inherited).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('frees its slot after a failure, so later extractions still run', async () => {
    const failures = [1, 2, 3].map(() => runExtractionWorker(job('process.exit(1)')));
    await Promise.allSettled(failures);
    const ok = "require('node:worker_threads').parentPort.postMessage({ ok: true, text: 'fine' })";
    await expect(runExtractionWorker(job(ok))).resolves.toEqual({ text: 'fine' });
  });
});

describe('packagesDirOf', () => {
  it('returns the node_modules folder that holds a package file', () => {
    const file = join('/opt', 'app', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs');
    expect(packagesDirOf(file)).toBe(join('/opt', 'app', 'node_modules') + sep);
  });

  it('refuses a package file outside any node_modules folder', () => {
    const file = join('/opt', 'app', 'vendor', 'pdf.mjs');
    expect(() => packagesDirOf(file)).toThrow('not inside a node_modules folder');
  });
});
