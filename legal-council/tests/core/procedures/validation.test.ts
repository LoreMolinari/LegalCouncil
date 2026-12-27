// ─── Procedure Definition Tests ──────────────────────────────────────────────
// Tests for procedure loading, validation, and application logic.

import { describe, it, expect } from 'vitest';
import {
  loadBundledProcedures,
  loadAllProcedures,
  loadProcedureById,
} from '../../../src/engine/procedure-loader.js';
import { validateProcedure, validateProcedures } from '../../../src/core/procedures/validator.js';
import { toProcedureList, procedureApplies } from '../../../src/core/procedures/types.js';

describe('Procedure Loader', () => {
  it('loads bundled procedures', () => {
    const procedures = loadBundledProcedures();
    expect(procedures.length).toBeGreaterThan(0);

    // Should have at least civil and penal
    const ids = procedures.map((p) => p.id);
    expect(ids).toContain('civil_ordinary');
    expect(ids).toContain('penal_dibattimento');
  });

  it('loads all procedures (bundled + user)', () => {
    const all = loadAllProcedures();
    expect(all.length).toBeGreaterThan(0);
  });

  it('loads procedure by id', () => {
    const civil = loadProcedureById('civil_ordinary');
    expect(civil).toBeDefined();
    expect(civil?.id).toBe('civil_ordinary');

    const penal = loadProcedureById('penal_dibattimento');
    expect(penal).toBeDefined();
    expect(penal?.id).toBe('penal_dibattimento');

    const missing = loadProcedureById('non_existent');
    expect(missing).toBeUndefined();
  });
});

describe('Procedure Validator', () => {
  it('validates civil procedure definition', () => {
    const procedures = loadBundledProcedures();
    const civil = procedures.find((p) => p.id === 'civil_ordinary');
    expect(civil).toBeDefined();

    if (civil) {
      const report = validateProcedure(civil);
      expect(report.valid).toBe(true);
      expect(report.errors.length).toBe(0);
    }
  });

  it('validates penal procedure definition', () => {
    const procedures = loadBundledProcedures();
    const penal = procedures.find((p) => p.id === 'penal_dibattimento');
    expect(penal).toBeDefined();

    if (penal) {
      const report = validateProcedure(penal);
      expect(report.valid).toBe(true);
      expect(report.errors.length).toBe(0);
    }
  });

  it('reports errors for invalid procedure', () => {
    const invalid = {
      id: '',
      version: 1,
      label_it: 'Test',
      roles: [],
      phases: [],
      outcome: { raw: 'Test' },
    };

    const report = validateProcedure(invalid);
    expect(report.valid).toBe(false);
    expect(report.errors.length).toBeGreaterThan(0);
  });

  it('validates multiple procedures', () => {
    const procedures = loadBundledProcedures();
    const result = validateProcedures(procedures);

    expect(result.valid).toBe(true);
    expect(Object.keys(result.reports).length).toBe(procedures.length);
    expect(result.reports['civil_ordinary'].valid).toBe(true);
    expect(result.reports['penal_dibattimento'].valid).toBe(true);
  });
});

describe('Procedure Utilities', () => {
  it('converts to procedure list', () => {
    const procedures = loadBundledProcedures();
    const list = toProcedureList(procedures);

    expect(list.length).toBe(procedures.length);
    expect(list[0].id).toBe(procedures[0].id);
    expect(list[0].roles_count).toBeGreaterThan(0);
    expect(list[0].phases_count).toBeGreaterThan(0);
  });

  it('checks procedure applies based on date', () => {
    const procedures = loadBundledProcedures();
    const civil = procedures.find((p) => p.id === 'civil_ordinary');
    expect(civil).toBeDefined();

    if (civil) {
      // Date after threshold (2023-02-28)
      expect(procedureApplies(civil, '2023-03-01')).toBe(true);

      // Date before threshold
      expect(procedureApplies(civil, '2023-02-01')).toBe(false);
    }

    const penal = procedures.find((p) => p.id === 'penal_dibattimento');
    expect(penal).toBeDefined();

    if (penal) {
      // Date after threshold (2022-12-30)
      expect(procedureApplies(penal, '2023-01-01')).toBe(true);

      // Date before threshold
      expect(procedureApplies(penal, '2022-12-01')).toBe(false);
    }
  });
});
