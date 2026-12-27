import { describe, expect, it } from 'vitest';
import { toErrorResponse } from '../../src/api/http.js';
import { createApiServer } from '../../src/api/server.js';
import { closeDb, openTestDb } from '../../src/db/connection.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { LegacyIsolationError } from '../../src/types/legacy-isolation-error.js';

const TOKEN = 'a'.repeat(64);

describe('legacy isolation API error', () => {
  it('uses fixed guidance rather than disclosing a mutated lower-layer error', () => {
    const err = new LegacyIsolationError();
    err.message = 'SQLITE failure at /Users/private/db';
    const response = toErrorResponse(err);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('precondition_failed');
    expect(response.body.error.message).toMatch(/preserve the database and WAL/i);
    expect(JSON.stringify(response.body)).not.toMatch(/SQLITE|\/Users\//);
  });

  it.each(['prototype', 'v2'])(
    'returns preservation guidance for a malformed %s schema',
    async (schema) => {
      const db = openTestDb();
      const server = createApiServer({ db, token: TOKEN, logger: () => {} });
      try {
        createCaseRecord(db, {
          id: 'case',
          procedure_type: 'civil',
          role: 'attore',
          proceeding_start_date: '2025-01-01',
        });
        if (schema === 'prototype') {
          db.exec(`CREATE TABLE strict_runs (root_id TEXT, wrong_column TEXT);
            CREATE TABLE strict_attempts (root_id TEXT);
            CREATE TABLE strict_checkpoints (root_id TEXT, child_id TEXT);
            CREATE TABLE strict_calls (call_id TEXT, root_id TEXT, child_id TEXT);
            CREATE TABLE strict_call_receipts (call_id TEXT);
            CREATE TABLE strict_resume_requests (root_id TEXT);
            INSERT INTO strict_runs VALUES ('unrelated', 'preserve')`);
        } else {
          db.exec(`DROP TABLE strict_v2_resume_decisions;
            CREATE TABLE strict_v2_resume_decisions (root_id TEXT, wrong_column TEXT);
            INSERT INTO strict_v2_resume_decisions VALUES ('unrelated', 'preserve')`);
        }
        const address = await server.listen(0, '127.0.0.1');
        const response = await fetch(`${address.url}/api/v1/cases/case`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        });
        expect(response.status).toBe(409);
        const body: unknown = await response.json();
        expect(body).toEqual({
          error: {
            code: 'precondition_failed',
            message: expect.stringMatching(
              /preserve the database and WAL.*do not delete evidence/i,
            ),
          },
        });
        expect(db.prepare('SELECT id FROM cases WHERE id = ?').get('case')).toEqual({ id: 'case' });
        const table = schema === 'prototype' ? 'strict_runs' : 'strict_v2_resume_decisions';
        expect(db.prepare(`SELECT wrong_column FROM ${table}`).all()).toEqual([
          { wrong_column: 'preserve' },
        ]);
      } finally {
        await server.close();
        closeDb();
      }
    },
  );

  it('returns preservation guidance for a partial strict schema and leaves the case and evidence intact', async () => {
    const db = openTestDb();
    const server = createApiServer({ db, token: TOKEN, logger: () => {} });
    try {
      createCaseRecord(db, {
        id: 'case',
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2025-01-01',
      });
      db.exec(
        "CREATE TABLE strict_runs (root_id TEXT); INSERT INTO strict_runs VALUES ('prototype')",
      );
      const address = await server.listen(0, '127.0.0.1');
      const response = await fetch(`${address.url}/api/v1/cases/case`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      });
      expect(response.status).toBe(409);
      const body: unknown = await response.json();
      expect(body).toEqual({
        error: {
          code: 'precondition_failed',
          message: expect.stringMatching(/preserve the database and WAL.*do not delete evidence/i),
        },
      });
      expect(JSON.stringify(body)).not.toMatch(/SQLITE|\/Users\//);
      expect(db.prepare('SELECT id FROM cases WHERE id = ?').get('case')).toEqual({ id: 'case' });
      expect(db.prepare('SELECT root_id FROM strict_runs').all()).toEqual([
        { root_id: 'prototype' },
      ]);
    } finally {
      await server.close();
      closeDb();
    }
  });
});
