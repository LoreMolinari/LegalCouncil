// ─── Document Extraction Tests ───────────────────────────────────────────────
// Tests document parsing, classification, side attribution, and dossier structure.

import { describe, it, expect, beforeAll } from 'vitest';

// ─── Classification Tests ────────────────────────────────────────────────────
// ─── Side Attribution Tests ──────────────────────────────────────────────────

describe('Side Attribution', () => {
  let computeSideAttribution: any;
  let validateSideAttribution: any;

  beforeAll(async () => {
    const mod = await import('../../../src/core/extractor/classification.js');
    computeSideAttribution = mod.computeSideAttribution;
    validateSideAttribution = mod.validateSideAttribution;
  });
  describe('computeSideAttribution', () => {
    it('counts attore-side documents', () => {
      const sources: any[] = [{ side: 'attore' }, { side: 'attore' }, { side: 'convenuto' }];
      expect(computeSideAttribution(sources)).toEqual({ attore: 2, convenuto: 1, other: 0 });
    });

    it('defaults other count to zero', () => {
      const sources: any[] = [{ side: 'attore' }];
      expect(computeSideAttribution(sources)).toEqual({ attore: 1, convenuto: 0, other: 0 });
    });
  });

  describe('validateSideAttribution', () => {
    it('accepts valid civil sides', () => {
      const sources: any[] = [{ side: 'attore' }, { side: 'convenuto' }];
      expect(validateSideAttribution(sources, 'civil').valid).toBe(true);
    });

    it('rejects penal sides in civil procedure', () => {
      const sources: any[] = [{ side: 'pm' }];
      const result = validateSideAttribution(sources, 'civil');
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('accepts valid penal sides', () => {
      const sources: any[] = [{ side: 'difesa' }, { side: 'pm' }];
      expect(validateSideAttribution(sources, 'penal').valid).toBe(true);
    });
  });
});

// ─── Text Parsing Tests ──────────────────────────────────────────────────────

describe('TextParser', () => {
  let TextParser: any;

  beforeAll(async () => {
    const mod = await import('../../../src/core/extractor/text.js');
    TextParser = mod.TextParser;
  });

  it('creates a parser with text format', () => {
    const parser = new TextParser();
    expect(parser).toBeDefined();
    expect(parser.format).toBe('text');
  });

  it('has extract method', () => {
    const parser = new TextParser();
    expect(typeof parser.extract).toBe('function');
  });
});

// ─── Dossier Structure Tests ─────────────────────────────────────────────────
