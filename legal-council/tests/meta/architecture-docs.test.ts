import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../src/db/migrations.js';

const legalCouncilDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const projectRoot = resolve(legalCouncilDir, '..');

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : [];
  });
}

const architecture = resolve(legalCouncilDir, 'ARCHITECTURE.md');

const documents = [
  resolve(projectRoot, 'README.md'),
  resolve(projectRoot, 'AGENTS.md'),
  resolve(projectRoot, 'GLOSSARY.md'),
  resolve(legalCouncilDir, 'ARCHITECTURE.md'),
  resolve(legalCouncilDir, 'README.md'),
  resolve(legalCouncilDir, 'CONTRIBUTING.md'),
  resolve(legalCouncilDir, 'INTEGRATION.md'),
  ...markdownFiles(resolve(legalCouncilDir, 'docs')),
  ...markdownFiles(resolve(legalCouncilDir, 'src')),
  ...markdownFiles(resolve(projectRoot, 'docs/agents')),
];

describe('current project documentation', () => {
  it('reports the schema version implemented by the migration runner', () => {
    expect(readFileSync(architecture, 'utf8')).toContain(`version ${SCHEMA_VERSION}`);
  });

  it('links only to existing local files', () => {
    for (const path of documents) {
      const content = readFileSync(path, 'utf8');
      const links = content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g);
      for (const [, href] of links) {
        if (!href || /^(?:https?:|mailto:|#)/.test(href)) continue;
        const target = href.split('#', 1)[0];
        expect(existsSync(resolve(dirname(path), target)), `${path}: ${href}`).toBe(true);
      }
    }
  });
});
