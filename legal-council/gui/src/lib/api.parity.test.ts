// Parity between the GUI's wire types and the server's vocabulary.
//
// The server's constants cannot be imported from here (the GUI is a separate package, and a test
// import across that boundary does not resolve in CI). So each list below is a checked-in copy of
// the server source named in its comment. When the server changes a list, change the copy here in
// the same commit; the assertions then fail until the GUI type follows.
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  CASE_ROLES,
  ROLES_BY_PROCEDURE,
  SIDES_BY_PROCEDURE,
  EXPORT_FORMATS,
  RUN_PROVIDERS,
  RUN_STATUS_VALUES,
  type ExportFormat,
  type Procedure,
  type ProcedureType,
  type Role,
  type RunProvider,
  type RunStatus,
  type Seat,
  type TranscriptEntry,
} from './api';

/** src/types/domain.ts RUN_STATUS_VALUES. */
const SERVER_RUN_STATUSES = [
  'pending',
  'running',
  'completed',
  'stopped_at_cap',
  'stopped',
  'errored',
] as const;

/** src/types/domain.ts EXPORT_FORMATS (services/run-export.ts accepts the same list). */
const SERVER_EXPORT_FORMATS = ['json', 'ndjson', 'md', 'txt', 'pdf'] as const;

/** services/credentials.ts LAUNCH_PROVIDERS. */
const SERVER_LAUNCH_PROVIDERS = ['openai', 'anthropic', 'litellm', 'mock'] as const;

/** src/types/domain.ts CASE_ROLES. */
const SERVER_CASE_ROLES = [
  'attore',
  'attore_civile',
  'resistente',
  'difesa',
  'pubblico_accusato',
  'parte_civile',
] as const;

/** services/cases.ts ROLES_BY_PROCEDURE_TYPE. */
const SERVER_ROLES_BY_PROCEDURE = {
  civil: ['attore', 'attore_civile', 'resistente'],
  penal: ['difesa', 'pubblico_accusato', 'parte_civile'],
};

/** core/extractor/classification.ts SIDES_BY_PROCEDURE. */
const SERVER_SIDES_BY_PROCEDURE = {
  civil: ['attore', 'convenuto', 'sistema'],
  penal: ['difesa', 'pm', 'parte_civile', 'sistema'],
};

/** services/run-reads.ts TranscriptEntry: the keys the server writes for each transcript row. */
const SERVER_TRANSCRIPT_KEYS = [
  'id',
  'run_id',
  'sequence',
  'actor',
  'act_type',
  'content',
  'is_ai_generated',
  'phase_id',
  'turn_act',
  'timestamp',
  'seat',
] as const;

/** types/engine.ts RoleKind, plus the projection's 'unknown'. */
const SERVER_SEAT_KINDS = [
  'party_counsel',
  'judge',
  'prosecutor',
  'party',
  'expert',
  'witness',
  'unknown',
] as const;

/** core/seats.ts Seat: the keys of each entry of RunView.seats. */
const SERVER_SEAT_KEYS = ['id', 'kind', 'optional', 'sub_run_ids'] as const;

/** core/procedures/types.ts ProcedureListEntry: the keys of each GET /procedures entry. */
const SERVER_PROCEDURE_KEYS = [
  'id',
  'type',
  'version',
  'label_it',
  'applies_if',
  'law_basis',
  'roles_count',
  'phases_count',
] as const;

const sorted = (values: readonly string[]) => [...values].sort();

describe('GUI wire unions match the server', () => {
  it('RunStatus lists the server run states', () => {
    expect(sorted(RUN_STATUS_VALUES)).toEqual(sorted(SERVER_RUN_STATUSES));
    expectTypeOf<RunStatus>().toEqualTypeOf<(typeof SERVER_RUN_STATUSES)[number]>();
  });

  it('ExportFormat lists the server export formats', () => {
    expect(sorted(EXPORT_FORMATS)).toEqual(sorted(SERVER_EXPORT_FORMATS));
    expectTypeOf<ExportFormat>().toEqualTypeOf<(typeof SERVER_EXPORT_FORMATS)[number]>();
  });

  it('RUN_PROVIDERS lists the server launch providers', () => {
    expect(sorted(RUN_PROVIDERS)).toEqual(sorted(SERVER_LAUNCH_PROVIDERS));
    expectTypeOf<RunProvider>().toEqualTypeOf<(typeof SERVER_LAUNCH_PROVIDERS)[number]>();
  });

  it('Role lists the roles the server accepts for a case', () => {
    expect(sorted(CASE_ROLES)).toEqual(sorted(SERVER_CASE_ROLES));
    expectTypeOf<Role>().toEqualTypeOf<(typeof SERVER_CASE_ROLES)[number]>();
  });

  it('roles and document sides per procedure type match the server', () => {
    expect(ROLES_BY_PROCEDURE).toEqual(SERVER_ROLES_BY_PROCEDURE);
    expect(SIDES_BY_PROCEDURE).toEqual(SERVER_SIDES_BY_PROCEDURE);
  });

  it('TranscriptEntry has exactly the keys the server writes', () => {
    // A typed literal: a missing or extra key fails tsc, and the runtime keys are compared too.
    const sample: TranscriptEntry = {
      id: 't-1',
      run_id: 'run-1',
      sequence: 1,
      actor: 'attore',
      act_type: 'written',
      content: 'testo',
      is_ai_generated: true,
      phase_id: 'phase-1',
      turn_act: 'written',
      timestamp: '2026-10-02T10:00:00Z',
      seat: 'attore',
    };
    expect(sorted(Object.keys(sample))).toEqual(sorted(SERVER_TRANSCRIPT_KEYS));
    expectTypeOf<keyof TranscriptEntry>().toEqualTypeOf<(typeof SERVER_TRANSCRIPT_KEYS)[number]>();
  });

  it('Seat has exactly the keys and kinds the server projects', () => {
    const sample: Seat = {
      id: 'giudice',
      kind: 'judge',
      optional: false,
      sub_run_ids: ['run-1-1'],
    };
    expect(sorted(Object.keys(sample))).toEqual(sorted(SERVER_SEAT_KEYS));
    expect(SERVER_SEAT_KINDS).toContain(sample.kind);
    expectTypeOf<keyof Seat>().toEqualTypeOf<(typeof SERVER_SEAT_KEYS)[number]>();
    expectTypeOf<Seat['kind']>().toEqualTypeOf<(typeof SERVER_SEAT_KINDS)[number]>();
  });

  it('Procedure has exactly the keys the server lists, with the case procedure type', () => {
    const sample: Required<Procedure> = {
      id: 'penal_dibattimento',
      type: 'penal',
      version: 1,
      label_it: 'Dibattimento',
      applies_if: 'proceeding_start_date >= 2023-02-28',
      law_basis: 'c.p.p.',
      roles_count: 3,
      phases_count: 2,
    };
    expect(sorted(Object.keys(sample))).toEqual(sorted(SERVER_PROCEDURE_KEYS));
    expectTypeOf<keyof Procedure>().toEqualTypeOf<(typeof SERVER_PROCEDURE_KEYS)[number]>();
    expectTypeOf<Procedure['type']>().toEqualTypeOf<ProcedureType | undefined>();
  });
});
