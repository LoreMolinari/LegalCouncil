/**
 * Application version — read from the package manifest at runtime.
 *
 * The CLI, its disclaimer, and the API health endpoint all use this
 * single source instead of hard-coded copies.
 */

import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as {
  version: string;
};

export const VERSION = pkg.version;
