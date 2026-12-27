import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import {
  createCase,
  createDossier,
  finalizeDossier,
  hasDossier,
  listFinalizedDossiers,
  resetDb,
  updateDossier,
} from '../../src/db/index.js';
import { freshTestDb } from '../helpers/db-fixtures.js';

afterAll(() => {
  resetDb();
});

describe('dossier', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
  });

  it('creates a dossier', () => {
    const d = createDossier(db, {
      id: 'dossier-1',
      case_id: 'case-1',
      facts: 'Facts here',
      issues: 'Issues here',
      timeline: 'Timeline here',
    });
    expect(d.facts).toBe('Facts here');
    expect(d.finalized).toBe(false);
  });

  it('updates a dossier', () => {
    createDossier(db, {
      id: 'dossier-1',
      case_id: 'case-1',
      facts: 'Original facts',
      issues: '',
      timeline: '',
    });
    const updated = updateDossier(db, 'case-1', { facts: 'Updated facts', issues: 'New issues' });
    expect(updated?.facts).toBe('Updated facts');
    expect(updated?.issues).toBe('New issues');
  });

  it('finalizes a dossier', () => {
    createDossier(db, {
      id: 'dossier-1',
      case_id: 'case-1',
      facts: 'Facts',
      issues: '',
      timeline: '',
    });
    const finalized = finalizeDossier(db, 'case-1');
    expect(finalized?.finalized).toBe(true);
  });

  it('checks if dossier exists and is finalized', () => {
    expect(hasDossier(db, 'case-1')).toBe(false);
    createDossier(db, {
      id: 'dossier-1',
      case_id: 'case-1',
      facts: 'Facts',
      issues: '',
      timeline: '',
    });
    expect(hasDossier(db, 'case-1')).toBe(true);
  });

  it('lists finalized dossiers', () => {
    const empty = listFinalizedDossiers(db);
    expect(empty).toHaveLength(0);

    createDossier(db, { id: 'd1', case_id: 'case-1', facts: 'F', issues: '', timeline: '' });
    finalizeDossier(db, 'case-1');
    expect(listFinalizedDossiers(db)).toHaveLength(1);
  });
});

describe('dossier updates', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = freshTestDb();
    createCase(db, {
      id: 'case-1',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2023-03-15',
    });
    createDossier(db, { id: 'dossier-1', case_id: 'case-1', facts: '', issues: '', timeline: '' });
    db.prepare("UPDATE dossier SET updated_at = '2020-01-01T00:00:00.000Z'").run();
  });

  it('an empty update changes nothing, including updated_at', () => {
    const before = updateDossier(db, 'case-1', {});
    expect(before?.updated_at).toBe('2020-01-01T00:00:00.000Z');
    expect(updateDossier(db, 'case-1', {})?.updated_at).toBe('2020-01-01T00:00:00.000Z');
  });

  it('a real change sets updated_at to now', () => {
    const after = updateDossier(db, 'case-1', { facts: 'fatti' });
    expect(after?.facts).toBe('fatti');
    expect(after?.updated_at).not.toBe('2020-01-01T00:00:00.000Z');
  });
});
