import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, openTestDb } from '../../src/db/connection.js';
import { seedDemo } from '../../src/services/demo.js';
import { listDocumentViews } from '../../src/services/documents.js';

const root = resolve(__dirname, '../..');

afterEach(() => {
  closeDb();
});

describe('demo document mapping', () => {
  it('documents every seeded file with its actual side and classification', async () => {
    const db = openTestDb();
    const readme = readFileSync(join(root, 'demo-docs/README.md'), 'utf8');
    const documented = Array.from(
      readme.matchAll(/^\| \d+\s+\| `([^`]+)`\s+\| `([^`]+)`\s+\| `([^`]+)`\s+\|/gm),
      ([, filename, side, classification]) => ({ filename, side, classification }),
    );
    const cases = await seedDemo(db);
    const seeded = cases.flatMap(({ case_id }) =>
      listDocumentViews(db, case_id).map(({ filename, side, classification }) => ({
        filename,
        side,
        classification,
      })),
    );
    expect(documented).toHaveLength(9);
    expect(documented).toEqual(expect.arrayContaining(seeded));
    expect(seeded).toEqual(expect.arrayContaining(documented));
  });
});

describe('demo content', () => {
  it('uses only invented street addresses', () => {
    const files = [
      ...readdirSync(join(root, 'demo-docs')).map((name) => join(root, 'demo-docs', name)),
      ...readdirSync(join(root, 'data/corpus')).map((name) => join(root, 'data/corpus', name)),
    ];
    const addresses = files.flatMap((file) =>
      Array.from(
        readFileSync(file, 'utf8').matchAll(
          /\b(?:Via|Viale|Corso|Piazza|Largo|Vicolo)\s+[A-Z][\p{L}' ]*?\s+\d+/gu,
        ),
        ([address]) => address,
      ),
    );
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.filter((address) => !/^Via Esempio \d+$/.test(address))).toEqual([]);
  });
});
