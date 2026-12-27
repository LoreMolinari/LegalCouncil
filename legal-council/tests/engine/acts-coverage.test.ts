// ─── Procedure act coverage ──────────────────────────────────────────────────
// Every act name referenced in bundled procedures must exist in the acts table,
// so that procedure-data drift cannot silently pass a missing act entry.

import { describe, it, expect } from 'vitest';
import { loadBundledProcedures } from '../../src/engine/index.js';
import { ACT_NAMES, getActSchema, getActTokenBudget } from '../../src/core/acts.js';

describe('Procedure act coverage (T2.7)', () => {
  it('every act in bundled procedures exists in the acts table', () => {
    const procedures = loadBundledProcedures();
    const actsInProcedures = new Set<string>();

    for (const proc of procedures) {
      for (const phase of proc.phases) {
        for (const turn of phase.turns) {
          actsInProcedures.add(turn.act);
        }
      }
    }

    const missing = [...actsInProcedures].filter((act) => !ACT_NAMES.includes(act));

    if (missing.length > 0) {
      console.warn(`Acts in procedures but missing from the acts table: ${missing.join(', ')}`);
    }

    expect(
      missing,
      `These acts are used in procedures but not in the acts table: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('every act in the table is referenced by at least one bundled procedure', () => {
    const procedures = loadBundledProcedures();
    const actsInProcedures = new Set<string>();

    for (const proc of procedures) {
      for (const phase of proc.phases) {
        for (const turn of phase.turns) {
          actsInProcedures.add(turn.act);
        }
      }
    }

    const orphaned = ACT_NAMES.filter((act) => !actsInProcedures.has(act));

    if (orphaned.length > 0) {
      console.warn(
        `Acts in the table but not used by any bundled procedure: ${orphaned.join(', ')}`,
      );
    }

    // Orphaned acts are allowed (they may be used by user procedures),
    // but we log them for visibility.
    expect(orphaned).toEqual([]);
  });

  it('getActSchema returns a string or null for every act in the table', () => {
    for (const name of ACT_NAMES) {
      const schema = getActSchema(name);
      expect(typeof schema === 'string' || schema === null).toBe(true);
    }
  });

  it('getActTokenBudget returns positive numbers for every act', () => {
    for (const name of ACT_NAMES) {
      const budget = getActTokenBudget(name);
      expect(budget.input).toBeGreaterThan(0);
      expect(budget.output).toBeGreaterThan(0);
    }
  });

  it('sentenza acts return null from getActSchema (procedure outcome raw is used)', () => {
    expect(getActSchema('sentenza')).toBeNull();
  });
});
