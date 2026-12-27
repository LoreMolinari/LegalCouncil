// ─── Procedure Definition Validator ──────────────────────────────────────────
// Validates procedure definition YAML/JSON against the schema defined in
// the spec (Section 4). Checks structure, required fields, and business rules.

import { type ProcedureDefinition, type RoleDef, type TurnDef } from '../../types/engine.js';

export type ValidationError = {
  path: string;
  message: string;
  severity: 'error' | 'warning';
};

export type ValidationReport = {
  valid: boolean;
  errors: ValidationError[];
  warnings: ValidationError[];
};

/**
 * Validate a complete procedure definition.
 * Returns a report with errors and warnings.
 */
export function validateProcedure(definition: ProcedureDefinition): ValidationReport {
  const errors: ValidationError[] = [];
  const warnings: ValidationError[] = [];
  validateTopLevel(definition, errors, warnings);
  const roles = validateRoles(definition.roles, errors);
  validatePhases(definition.phases, roles.roleIds, errors);
  validateOutcome(definition.outcome, errors, warnings);
  validateBusinessRules(roles, errors, warnings);

  return { valid: errors.length === 0, errors, warnings };
}

function validateTopLevel(
  definition: ProcedureDefinition,
  errors: ValidationError[],
  warnings: ValidationError[],
): void {
  if (!definition.id) {
    errors.push({ path: 'id', message: 'Procedure id is required', severity: 'error' });
  }
  if (!definition.version) {
    errors.push({ path: 'version', message: 'Procedure version is required', severity: 'error' });
  }
  if (!definition.label_it) {
    warnings.push({ path: 'label_it', message: 'Italian label recommended', severity: 'warning' });
  }
  if (!definition.roles || definition.roles.length === 0) {
    errors.push({ path: 'roles', message: 'At least one role is required', severity: 'error' });
  }
  if (!definition.phases || definition.phases.length === 0) {
    errors.push({ path: 'phases', message: 'At least one phase is required', severity: 'error' });
  }
  if (!definition.outcome) {
    errors.push({ path: 'outcome', message: 'Outcome block is required', severity: 'error' });
  }
}

function validateRoles(
  roles: RoleDef[] | undefined,
  errors: ValidationError[],
): { roleIds: Set<string>; selectableCount: number; judgeCount: number } {
  const roleIds = new Set<string>();
  let selectableCount = 0;
  let judgeCount = 0;
  if (roles) {
    for (let i = 0; i < roles.length; i++) {
      const role = roles[i];
      const path = `roles[${i}]`;

      if (!role.id) {
        errors.push({ path: `${path}.id`, message: 'Role id is required', severity: 'error' });
      } else if (roleIds.has(role.id)) {
        errors.push({
          path: `${path}.id`,
          message: `Duplicate role id: ${role.id}`,
          severity: 'error',
        });
      } else {
        roleIds.add(role.id);
      }

      if (role.kind === 'judge') judgeCount += 1;
      if (role.selectable) selectableCount += 1;
    }
  }
  return { roleIds, selectableCount, judgeCount };
}

function validatePhases(
  phases: ProcedureDefinition['phases'] | undefined,
  roleIds: Set<string>,
  errors: ValidationError[],
): void {
  const phaseIds = new Set<string>();
  if (phases) {
    for (let i = 0; i < phases.length; i++) {
      const phase = phases[i];
      const path = `phases[${i}]`;

      if (!phase.id) {
        errors.push({ path: `${path}.id`, message: 'Phase id is required', severity: 'error' });
      } else if (phaseIds.has(phase.id)) {
        errors.push({
          path: `${path}.id`,
          message: `Duplicate phase id: ${phase.id}`,
          severity: 'error',
        });
      } else {
        phaseIds.add(phase.id);
      }

      if (!phase.medium) {
        errors.push({
          path: `${path}.medium`,
          message: 'Phase medium (written/oral/ruling) is required',
          severity: 'error',
        });
      }

      if (phase.turns) {
        validateTurns(phase.turns, path, roleIds, errors);
      }

      // Simultaneous rounds validation
      if (phase.simultaneous && phase.rounds) {
        for (let r = 0; r < phase.rounds.length; r++) {
          const round = phase.rounds[r];
          if (!round.t_minus_days) {
            errors.push({
              path: `${path}.rounds[${r}].t_minus_days`,
              message: 'T-minus days required for simultaneous rounds',
              severity: 'error',
            });
          }
        }
      }
    }
  }
}

function validateOutcome(
  outcome: ProcedureDefinition['outcome'] | undefined,
  errors: ValidationError[],
  warnings: ValidationError[],
): void {
  if (outcome) {
    if (!outcome.raw) {
      errors.push({
        path: 'outcome.raw',
        message: 'Outcome raw schema is required',
        severity: 'error',
      });
    }
    if (!outcome.normalized) {
      warnings.push({
        path: 'outcome.normalized',
        message: 'Normalized outcome recommended for cross-run comparison',
        severity: 'warning',
      });
    }
  }
}

function validateBusinessRules(
  roles: { judgeCount: number; selectableCount: number },
  errors: ValidationError[],
  warnings: ValidationError[],
): void {
  if (roles.judgeCount === 0) {
    errors.push({
      path: 'roles',
      message: 'At least one judge role is required',
      severity: 'error',
    });
  }

  // Business rule: at least one selectable role for user
  if (roles.selectableCount === 0) {
    warnings.push({
      path: 'roles',
      message: 'No selectable roles found — user cannot pick a side',
      severity: 'warning',
    });
  }
}

/**
 * Validate turns within a phase.
 */
function validateTurns(
  turns: TurnDef[],
  path: string,
  roleIds: Set<string>,
  errors: ValidationError[],
): void {
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const turnPath = `${path}.turns[${i}]`;

    if (!turn.actor) {
      errors.push({
        path: `${turnPath}.actor`,
        message: 'Turn actor is required',
        severity: 'error',
      });
    } else {
      const actors = Array.isArray(turn.actor) ? turn.actor : [turn.actor];
      for (const actor of actors) {
        if (!roleIds.has(actor)) {
          errors.push({
            path: `${turnPath}.actor`,
            message: `Unknown actor: ${actor}`,
            severity: 'error',
          });
        }
      }
    }

    if (!turn.act) {
      errors.push({
        path: `${turnPath}.act`,
        message: 'Turn act name is required',
        severity: 'error',
      });
    }
  }
}

/**
 * Validate multiple procedure definitions.
 */
export function validateProcedures(defs: ProcedureDefinition[]): {
  valid: boolean;
  reports: Record<string, ValidationReport>;
} {
  const reports: Record<string, ValidationReport> = {};

  for (const def of defs) {
    const report = validateProcedure(def);
    reports[def.id] = report;
  }

  return {
    valid: Object.values(reports).every((r) => r.valid),
    reports,
  };
}
