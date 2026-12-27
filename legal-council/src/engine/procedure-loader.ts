import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import type { ProcedureDefinition, SimulationProfile } from '../types/engine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Procedure Definition Loader ─────────────────────────────────────────────
// Loads the procedure definitions shipped with the app from YAML/JSON files.
// Each file contains one procedure definition (YAML `---` separator or JSON).

const BUNDLED_DIR = path.join(__dirname, '../../data/procedures');

/**
 * Load all bundled procedure definitions.
 */
export function loadBundledProcedures(): ProcedureDefinition[] {
  if (!fs.existsSync(BUNDLED_DIR)) return [];

  const defs: ProcedureDefinition[] = [];
  const entries = fs.readdirSync(BUNDLED_DIR);

  for (const entry of entries) {
    const ext = path.extname(entry).toLowerCase();
    if (ext !== '.yaml' && ext !== '.yml' && ext !== '.json') continue;

    const filePath = path.join(BUNDLED_DIR, entry);
    const raw = fs.readFileSync(filePath, 'utf-8');

    if (ext === '.json') {
      const parsed = JSON.parse(raw) as ProcedureDefinition;
      defs.push(parsed);
    } else {
      const parsed = parseYAML(raw);
      if (Array.isArray(parsed)) {
        defs.push(...parsed);
      } else {
        defs.push(parsed);
      }
    }
  }

  return defs;
}

/**
 * Load a single bundled procedure definition by id.
 */
export function loadProcedureById(id: string): ProcedureDefinition | undefined {
  return loadBundledProcedures().find((d) => d.id === id);
}

/**
 * Load all bundled procedure definitions.
 */
export function loadAllProcedures(): ProcedureDefinition[] {
  return loadBundledProcedures();
}

export function procedureForProfile(
  procedure: ProcedureDefinition,
  profile: SimulationProfile,
): ProcedureDefinition {
  if (profile.fidelity !== 'compressed') return procedure;
  return {
    ...procedure,
    phases: procedure.phases.map((phase) => {
      const rounds = phase.rounds;
      if (phase.compressed !== 'one combined round' || !rounds || rounds.length < 2) return phase;
      return {
        ...phase,
        rounds: [
          {
            t_minus_days: rounds.at(-1)!.t_minus_days,
            content: `Turno unico simulato: ${rounds.map((round) => round.content).join('; ')}`,
          },
        ],
      };
    }),
  };
}

/**
 * Parse YAML text into procedure definitions.
 * Uses js-yaml for robust parsing.
 */
function parseYAML(text: string): ProcedureDefinition | ProcedureDefinition[] {
  // js-yaml handles multi-document YAML (--- separators)
  const docs = yaml.loadAll(text) as unknown[];

  // Each YAML doc might have a wrapper "procedure:" key
  return docs.flatMap((doc) => {
    if (doc && typeof doc === 'object' && !Array.isArray(doc) && 'procedure' in doc) {
      const procedures = doc.procedure;
      return Array.isArray(procedures) ? procedures : [procedures];
    }
    return [doc];
  }) as ProcedureDefinition[];
}
