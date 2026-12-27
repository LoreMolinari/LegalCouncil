// docs/api-v1.md lists the document sides each procedure type accepts; they must match the sides
// the upload and edit routes enforce (SIDES_BY_PROCEDURE).

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SIDES_BY_PROCEDURE } from '../../src/core/extractor/classification.js';
import { PROCEDURE_TYPES } from '../../src/types/domain.js';

const API_DOC = resolve(dirname(fileURLToPath(import.meta.url)), '../../docs/api-v1.md');

function documentedSides(procedureType: string): string[] {
  const line = readFileSync(API_DOC, 'utf8')
    .split('\n')
    .find((l) => l.startsWith("- `side` must match the case's procedure type:"));
  expect(line, 'docs/api-v1.md must contain the document side line').toBeDefined();
  const clause = (line as string)
    .split(/[;.]/)
    .find((part) => part.includes(`a \`${procedureType}\` case takes`));
  expect(clause, `side clause for ${procedureType}`).toBeDefined();
  const values = (clause as string).split('takes')[1]!.match(/`[^`]+`/g) ?? [];
  return values.map((v) => v.slice(1, -1));
}

describe('docs/api-v1.md document sides match SIDES_BY_PROCEDURE', () => {
  it.each(PROCEDURE_TYPES)('lists exactly the sides a %s case accepts', (type) => {
    expect([...documentedSides(type)].sort()).toEqual([...SIDES_BY_PROCEDURE[type]].sort());
  });
});
