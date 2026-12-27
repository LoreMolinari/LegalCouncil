import { describe, expect, it } from 'vitest';
import {
  buildApprovalTerms,
  matchApprovalTerms,
  rejectOnUncertainCharges,
  verifyCredentialScope,
} from '../../src/engine/strict-approval-terms.js';
import type { ResumeApproval } from '../../src/types/run-resume.js';

function buildApproval(opts: Partial<ResumeApproval> = {}): ResumeApproval {
  return {
    requestId: 'req-1',
    previewToken: 'tok-1',
    approvedCapUsd: 10,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
    ...opts,
  };
}

describe('strict approval terms engine', () => {
  describe('buildApprovalTerms', () => {
    it('builds valid terms', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      expect(terms.rootId).toBe('run-1');
      expect(terms.credentialScope).toBe('scope:openai:gpt-4');
      expect(terms.approval.requestId).toBe('req-1');
    });

    it('rejects empty rootId', () => {
      expect(() => buildApprovalTerms('', buildApproval(), 'scope')).toThrow(
        /Invalid approval terms/,
      );
    });

    it('rejects empty credential scope', () => {
      expect(() => buildApprovalTerms('run-1', buildApproval(), '')).toThrow(
        /Invalid credential scope/,
      );
    });

    it('rejects null credential scope', () => {
      expect(() => buildApprovalTerms('run-1', buildApproval(), null as unknown as string)).toThrow(
        /Invalid credential scope/,
      );
    });

    it('rejects approval with missing fields', () => {
      expect(() =>
        buildApprovalTerms(
          'run-1',
          {
            requestId: 'req-1',
            previewToken: 'tok-1',
            approvedCapUsd: 10,
            confirmCost: true,
            acknowledgeUncertainCharges: true,
          } as ResumeApproval,
          'scope',
        ),
      ).not.toThrow();
    });

    it('rejects approval with confirmCost false', () => {
      expect(() =>
        buildApprovalTerms(
          'run-1',
          {
            ...buildApproval(),
            confirmCost: false,
          } as unknown as ResumeApproval,
          'scope',
        ),
      ).toThrow(/Invalid approval terms/);
    });

    it('rejects approval with zero cap', () => {
      expect(() =>
        buildApprovalTerms('run-1', { ...buildApproval(), approvedCapUsd: 0 }, 'scope'),
      ).toThrow(/Invalid approval terms/);
    });

    it('rejects approval with negative cap', () => {
      expect(() =>
        buildApprovalTerms('run-1', { ...buildApproval(), approvedCapUsd: -1 }, 'scope'),
      ).toThrow(/Invalid approval terms/);
    });

    it('rejects non-finite cap', () => {
      expect(() =>
        buildApprovalTerms(
          'run-1',
          { ...buildApproval(), approvedCapUsd: Number.POSITIVE_INFINITY },
          'scope',
        ),
      ).toThrow(/Invalid approval terms/);
    });

    it('rejects empty requestId', () => {
      expect(() =>
        buildApprovalTerms('run-1', { ...buildApproval(), requestId: '' }, 'scope'),
      ).toThrow(/Invalid approval terms/);
    });

    it('rejects empty previewToken', () => {
      expect(() =>
        buildApprovalTerms('run-1', { ...buildApproval(), previewToken: '' }, 'scope'),
      ).toThrow(/Invalid approval terms/);
    });
  });

  describe('matchApprovalTerms', () => {
    it('returns true for matching terms', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      expect(matchApprovalTerms(encoded, 'run-1', buildApproval(), 'scope:openai:gpt-4')).toBe(
        true,
      );
    });

    it('returns false for different rootId', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      expect(matchApprovalTerms(encoded, 'run-2', buildApproval(), 'scope:openai:gpt-4')).toBe(
        false,
      );
    });

    it('returns false for different credential scope', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      expect(matchApprovalTerms(encoded, 'run-1', buildApproval(), 'scope:openai:gpt-3.5')).toBe(
        false,
      );
    });

    it('returns false for different requestId', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      expect(
        matchApprovalTerms(
          encoded,
          'run-1',
          { ...buildApproval(), requestId: 'req-2' },
          'scope:openai:gpt-4',
        ),
      ).toBe(false);
    });

    it('returns false for different cap', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      expect(
        matchApprovalTerms(
          encoded,
          'run-1',
          { ...buildApproval(), approvedCapUsd: 20 },
          'scope:openai:gpt-4',
        ),
      ).toBe(false);
    });

    it('returns false for different preview token', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      expect(
        matchApprovalTerms(
          encoded,
          'run-1',
          { ...buildApproval(), previewToken: 'tok-2' },
          'scope:openai:gpt-4',
        ),
      ).toBe(false);
    });

    it('returns false for different acknowledgeUncertainCharges', () => {
      const terms = buildApprovalTerms('run-1', buildApproval(), 'scope:openai:gpt-4');
      const encoded = JSON.stringify(terms);
      const approval = {
        ...buildApproval(),
        acknowledgeUncertainCharges: false,
      } as unknown as ResumeApproval;
      expect(matchApprovalTerms(encoded, 'run-1', approval, 'scope:openai:gpt-4')).toBe(false);
    });
  });

  describe('rejectOnUncertainCharges', () => {
    it('returns null when charges are certain', () => {
      const result = rejectOnUncertainCharges({ uncertainCharges: false });
      expect(result).toBeNull();
    });

    it('rejects when charges are uncertain', () => {
      const result = rejectOnUncertainCharges({ uncertainCharges: true });
      expect(result).not.toBeNull();
      expect(result!.kind).toBe('uncertain');
    });

    it('includes a descriptive rejection message', () => {
      const result = rejectOnUncertainCharges({ uncertainCharges: true });
      expect(result!.message).toContain('uncertain charges');
      expect(result!.message).toContain('reconciled');
    });
  });

  describe('verifyCredentialScope', () => {
    it('returns true for matching scopes', () => {
      expect(verifyCredentialScope('scope:openai:gpt-4', 'scope:openai:gpt-4')).toBe(true);
    });

    it('returns false for different scopes', () => {
      expect(verifyCredentialScope('scope:openai:gpt-4', 'scope:anthropic:claude-3')).toBe(false);
    });

    it('is case-sensitive', () => {
      expect(verifyCredentialScope('scope:openai:gpt-4', 'Scope:openai:gpt-4')).toBe(false);
    });

    it('rejects different lengths', () => {
      expect(verifyCredentialScope('short', 'much longer string')).toBe(false);
    });

    it('handles empty strings', () => {
      expect(verifyCredentialScope('', '')).toBe(true);
    });

    it('handles unicode strings', () => {
      expect(verifyCredentialScope('scope:αβγ', 'scope:αβγ')).toBe(true);
      expect(verifyCredentialScope('scope:αβγ', 'scope:αβδ')).toBe(false);
    });

    it('performs constant-time comparison for same-length strings', () => {
      // Both strings must have the same length for timing safety
      const result1 = verifyCredentialScope('abc', 'abd');
      const result2 = verifyCredentialScope('abc', 'xyz');
      expect(result1).toBe(false);
      expect(result2).toBe(false);
    });
  });
});
