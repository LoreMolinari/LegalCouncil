import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  createCase,
  createDossier,
  deleteCase,
  finalizeDossier,
  getCaseById,
  listCases,
  resetDb,
  updateCase,
} from '../../src/db/index.js';
import { freshTestDb } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('cases', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
  });

  it('creates a case', () => {
    const c = createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    expect(c.id).toBe('case-1');
    expect(c.procedure_type).toBe('civil');
    expect(c.dossier_finalized).toBe(false);
  });

  it('gets a case by id', () => {
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    const c = getCaseById(db, 'case-1');
    expect(c).toBeDefined();
    expect(c?.role).toBe('attore');
  });

  it('lists cases', () => {
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    createCase(db, {
      id: 'case-2',
      procedure_type: 'penal',
      role: 'difesa',
      proceeding_start_date: '2023-01-01',
    });
    const all = listCases(db);
    expect(all).toHaveLength(2);
    const civil = listCases(db, { procedure_type: 'civil' });
    expect(civil).toHaveLength(1);
  });

  it('updates a case', () => {
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    const updated = updateCase(db, 'case-1', { role: 'resistente' });
    expect(updated?.role).toBe('resistente');
  });

  it('derives dossier_finalized from the dossier row, the only place the fact is stored', () => {
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    expect(getCaseById(db, 'case-1')?.dossier_finalized).toBe(false);
    createDossier(db, {
      id: 'dossier-1',
      case_id: 'case-1',
      facts: 'fatti',
      issues: '',
      timeline: '',
    });
    expect(getCaseById(db, 'case-1')?.dossier_finalized).toBe(false);
    finalizeDossier(db, 'case-1');
    expect(getCaseById(db, 'case-1')?.dossier_finalized).toBe(true);
    expect(listCases(db)[0].dossier_finalized).toBe(true);
    expect(db.pragma('table_info(cases)')).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'dossier_finalized' })]),
    );
  });

  it('deletes a case', () => {
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    expect(deleteCase(db, 'case-1')).toBe(true);
    expect(getCaseById(db, 'case-1')).toBeUndefined();
  });

  it('rejects deletion of non-existent case', () => {
    expect(deleteCase(db, 'nonexistent')).toBe(false);
  });
});
