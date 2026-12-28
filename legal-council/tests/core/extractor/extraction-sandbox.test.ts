// What code running inside the parser process can reach if a hostile document exploits a parser.

import { afterAll, beforeAll, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  packagesDirOf,
  runExtractionWorker,
} from '../../../src/core/extractor/extraction-worker.js';

let directory: string;
let secret: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'lc-parser-sandbox-'));
  secret = join(directory, 'secret.txt');
  writeFileSync(secret, 'client secret');
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** Runs `body` where the parser runs; `attempt(name, fn)` records what `fn` gave or its error. */
async function insideParser(body: string, packagesDir?: string): Promise<Record<string, string>> {
  const { text } = await runExtractionWorker({
    source: `
      const { parentPort, workerData } = require('node:worker_threads');
      const results = {};
      const attempt = async (name, fn) => {
        try { results[name] = 'allowed: ' + (await fn()); }
        catch (err) { results[name] = err.code || err.name; }
      };
      (async () => { ${body} })().then(() =>
        parentPort.postMessage({ ok: true, text: JSON.stringify(results) }));`,
    workerData: { secret, serverFile: join(process.cwd(), 'package.json') },
    packagesDir,
    data: new Uint8Array([1]),
    timeoutMs: 20_000,
    label: 'TEST',
  });
  return JSON.parse(text) as Record<string, string>;
}

it('denies files and programs to code in the parser', async () => {
  const results = await insideParser(`
    const fs = require('node:fs');
    await attempt('read', () => fs.readFileSync(workerData.secret, 'utf8'));
    await attempt('write', () => fs.writeFileSync(workerData.secret + '.out', 'x'));
    await attempt('exec', () => require('node:child_process').execFileSync(process.execPath, ['-v']));
  `);
  expect(results).toEqual({
    read: 'ERR_ACCESS_DENIED',
    write: 'ERR_ACCESS_DENIED',
    exec: 'ERR_ACCESS_DENIED',
  });
  expect(existsSync(`${secret}.out`)).toBe(false);
});

it('does not let the parser start a nested worker that grants itself file access', async () => {
  const results = await insideParser(`
    const escape = (Worker) => new Promise((resolve, reject) => {
      const code = "const w = require('node:worker_threads');" +
        "w.parentPort.postMessage(require('node:fs').readFileSync(w.workerData, 'utf8'))";
      const options = { eval: true, workerData: workerData.secret, execArgv: ['--allow-fs-read=*'] };
      new Worker(code, options).once('message', resolve).once('error', reject);
    });
    await attempt('require', () => escape(require('node:worker_threads').Worker));
    await attempt('import', async () => escape((await import('node:worker_threads')).Worker));
    await attempt('builtin', () => escape(process.getBuiltinModule('worker_threads').Worker));
  `);
  expect(results).toEqual({ require: 'TypeError', import: 'TypeError', builtin: 'TypeError' });
});

it('does not give the parser thread permission to start workers', async () => {
  const results = await insideParser(
    `await attempt('worker', () => process.permission.has('worker'));`,
  );
  expect(results).toEqual({ worker: 'allowed: false' });
});

it('keeps files under the server working directory unreadable', async () => {
  const packagesDir = packagesDirOf(createRequire(import.meta.url).resolve('xml2js'));
  const body = `
    const fs = require('node:fs');
    await attempt('server', () => fs.readFileSync(workerData.serverFile, 'utf8').length);
    await attempt('relative', () => fs.readFileSync('package.json', 'utf8').length);
  `;
  for (const folder of [undefined, packagesDir]) {
    const results = await insideParser(body, folder);
    expect(results.server).toBe('ERR_ACCESS_DENIED');
    expect(results.relative).toMatch(/^(ERR_ACCESS_DENIED|ENOENT)$/);
  }
});
