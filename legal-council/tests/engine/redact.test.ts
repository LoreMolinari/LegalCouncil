import { describe, it, expect } from 'vitest';
import { redactForStorage } from '../../src/core/redact.js';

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
