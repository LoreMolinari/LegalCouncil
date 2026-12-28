import { describe, it, expect } from 'vitest';
import { homedir } from 'node:os';
import { inspect } from 'node:util';
import { redactError, redactForStorage, redactSecrets } from '../../src/core/redact.js';

describe('redactForStorage', () => {
  it('replaces the home directory and key-shaped strings', () => {
    const text =
      'failed reading /Users/alice/.legal-council/x with key sk-proj-ABCDEFGH12345678 and Bearer abc.def-123';
    const out = redactForStorage(text, '/Users/alice');
    expect(out).not.toContain('/Users/alice');
    expect(out).not.toContain('sk-proj-ABCDEFGH12345678');
    expect(out).not.toContain('abc.def-123');
    expect(out).toContain('~/.legal-council/x');
  });

  it('keeps words that only contain "sk-"', () => {
    expect(redactForStorage('task-runner-timeout reached; risk-assessment_failed')).toBe(
      'task-runner-timeout reached; risk-assessment_failed',
    );
    expect(redactForStorage('key=sk-ABCDEFGH12345678 (sk-ant-ABCDEFGH1234)')).toBe(
      'key=[redacted] ([redacted])',
    );
  });

  it('never returns SQL or storage details', () => {
    expect(redactForStorage('SQLITE_CONSTRAINT: FOREIGN KEY constraint failed')).toMatch(
      /internal storage error/,
    );
    expect(redactForStorage('no such table: runs')).toMatch(/internal storage error/);
  });

  it('bounds the length', () => {
    expect(redactForStorage('x'.repeat(1000)).length).toBeLessThanOrEqual(300);
  });
});

describe('redactForStorage: more key shapes and the home fallback', () => {
  it('removes credentials embedded in a URL, keeping the host', () => {
    const out = redactForStorage('connect to https://admin:s3cret-pass@proxy.example/v1 failed');
    expect(out).not.toContain('s3cret-pass');
    expect(out).not.toContain('admin:');
    expect(out).toContain('proxy.example/v1');
  });

  it('removes Gemini and Mistral key shapes', () => {
    const gemini = `AIza${'A1b2C3d4E5'.repeat(3)}xyzQW`;
    const mistral = 'sk.ml-ABCDEFGH12345678';
    const out = redactForStorage(`gemini ${gemini} mistral ${mistral}`);
    expect(out).not.toContain(gemini);
    expect(out).not.toContain(mistral);
  });

  it('keeps legal prose and plain URLs', () => {
    const prose =
      "Ai sensi dell'art. 2043 c.c., vedi https://www.normattiva.it/uri-res/N2Ls: il convenuto risponde.";
    expect(redactForStorage(prose)).toBe(prose);
  });

  it('falls back to the OS home directory when HOME is unset', () => {
    const saved = process.env.HOME;
    delete process.env.HOME;
    try {
      const home = homedir();
      expect(redactForStorage(`cannot open ${home}/secret.txt`)).toBe('cannot open ~/secret.txt');
    } finally {
      process.env.HOME = saved;
    }
  });
});

describe('redactSecrets on long inputs', () => {
  it.each([
    ['letters', 'a'.repeat(64 * 1024)],
    ['scheme-like text', 'a:'.repeat(32 * 1024)],
    ['URL prefixes without credentials', 'a://'.repeat(16 * 1024)],
    ['key prefixes', 'sk-'.repeat(21 * 1024)],
    ['Gemini prefixes', 'AIza'.repeat(16 * 1024)],
    ['Mistral prefixes', 'sk.ml-'.repeat(10 * 1024)],
    ['bearer prefixes', 'Bearer '.repeat(9 * 1024)],
  ])('stays fast on 64 KiB of %s', (_, text) => {
    const started = performance.now();
    redactSecrets(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('redactSecrets on bearer keys', () => {
  it('replaces the whole key, whatever printable characters it holds', () => {
    const out = redactSecrets('refused: Authorization: Bearer proxy!SecretTail12345 (401)');
    expect(out).toBe('refused: Authorization: [redacted] (401)');
  });
});

describe('redactError', () => {
  const secret = 'plain-proxy-key-1';

  it('removes a known secret and key shapes from the whole cause chain, and keeps the rest', () => {
    const root = Object.assign(new TypeError(`rejected ${secret}`), {
      code: 'NoStorageAccess',
      detail: `value=${secret}`,
      request: { password: secret },
    });
    const middle = new Error('refused sk-proj-SecretTail12345', { cause: root });
    const outer = new Error(`write of ${secret} failed`, { cause: middle });

    const safe = redactError(outer, secret);

    const shown = inspect(safe, { depth: null, showHidden: true });
    expect(shown).not.toContain(secret);
    expect(shown).not.toContain('SecretTail');
    expect(safe.message).toBe('write of [redacted] failed');
    expect(safe.stack).toContain('redact.test.ts');
    const safeRoot = (safe.cause as Error).cause as Error;
    expect(safeRoot).toBeInstanceOf(TypeError);
    expect(safeRoot).toMatchObject({
      name: 'TypeError',
      message: 'rejected [redacted]',
      code: 'NoStorageAccess',
      detail: 'value=[redacted]',
    });
    expect(safeRoot).not.toHaveProperty('request');
    expect(outer.message).toContain(secret);
  });

  it('accepts a thrown value that is not an error, and a cause that is one', () => {
    expect(redactError(`failed for ${secret}`, secret).message).toBe('failed for [redacted]');
    const safe = redactError(new Error('outer', { cause: `inner ${secret}` }), secret);
    expect((safe.cause as Error).message).toBe('inner [redacted]');
  });

  it('ends on a cause chain that loops', () => {
    const loop = new Error(`loop ${secret}`);
    loop.cause = loop;
    expect(inspect(redactError(loop, secret), { depth: null })).not.toContain(secret);
  });

  it('copies an error whose name and message are getters', () => {
    const safe = redactError(new DOMException(`stopped ${secret}`, 'AbortError'), secret);
    expect(safe).toMatchObject({ name: 'AbortError', message: 'stopped [redacted]' });
  });
});
