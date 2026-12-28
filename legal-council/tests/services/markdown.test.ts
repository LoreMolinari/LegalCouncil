import { describe, expect, it } from 'vitest';
import { escapeMarkdown } from '../../src/services/markdown.js';

describe('escapeMarkdown', () => {
  it('escapes a heading marker or underline on its own line only', () => {
    expect(escapeMarkdown('Titolo\n---\r\n  = =\n- voce\n---- testo')).toBe(
      'Titolo\n\\---\r\n  \\= =\n- voce\n---- testo',
    );
  });

  it('stays fast on a long run of dash lines', () => {
    const text = `${'-\n'.repeat(60_000)}x`;
    const started = performance.now();
    escapeMarkdown(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
