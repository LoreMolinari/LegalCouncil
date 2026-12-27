/**
 * Should-Fix #4 — API case-role contract parity.
 *
 * Docs/api-v1.md documents the vocabulary the `/cases` API accepts for `role`.
 * `src/types/domain.ts` CASE_ROLES is the source of truth (it is what
 * src/services/cases.ts enforces). This test keeps the two in lock-step so a
 * stale role list in the doc can never drift silently from the enforced set:
 * the doc must list exactly CASE_ROLES and no member may be missing or extra.
 * The per-procedure role lists in the doc must match what case creation accepts.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { openTestDb, resetDb } from '../../src/db/connection.js';
import { createCaseRecord } from '../../src/services/cases.js';
import { CASE_ROLES, PROCEDURE_TYPES } from '../../src/types/domain.js';

const legalCouncilDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const API_DOC = resolve(legalCouncilDir, 'docs', 'api-v1.md');

const sorted = (values: readonly string[]) => [...values].sort();

/** Parse the backtick-delimited role list out of the line in api-v1.md that starts with `prefix`. */
function rolesOnLine(prefix: string): string[] {
  const text = readFileSync(API_DOC, 'utf8');
  const line = text.split('\n').find((l) => l.startsWith(prefix));
  expect(line, `docs/api-v1.md must contain a "${prefix}" line`).toBeDefined();
  const roles = (line as string).match(/`[^`]+`/g) ?? [];
  return roles.map((r) => r.slice(1, -1));
}

const documentedRoles = () => rolesOnLine('Roles:');

const PREFIX = { civil: 'Civil roles:', penal: 'Penal roles:' } as const;

function accepts(procedureType: string, role: string): boolean {
  try {
    createCaseRecord(openTestDb(), {
      procedure_type: procedureType,
      role,
      proceeding_start_date: '2025-01-01',
    });
    return true;
  } catch {
    return false;
  }
}

afterEach(() => resetDb());

describe('docs/api-v1.md case roles match src/types/domain.ts CASE_ROLES', () => {
  it('every documented role is a member of CASE_ROLES', () => {
    const documented = documentedRoles();
    expect(documented.length).toBeGreaterThan(0);
    for (const role of documented) {
      expect(CASE_ROLES, `documented role "${role}"`).toContain(role);
    }
  });

  it('every CASE_ROLES value appears in the doc', () => {
    const documented = sorted(documentedRoles());
    expect(documented).toEqual(sorted(CASE_ROLES));
  });

  it.each(PROCEDURE_TYPES)('a %s case accepts exactly the roles the doc lists for it', (type) => {
    const documented = sorted(rolesOnLine(PREFIX[type]));
    const accepted = CASE_ROLES.filter((role) => accepts(type, role));
    expect(sorted(accepted)).toEqual(documented);
  });
});
