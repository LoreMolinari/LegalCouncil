/**
 * Build the compiled CLI once per vitest run, before any test file starts.
 *
 * `dist/` is what the CLI contract suite and the e2e suite execute. When each
 * suite used to rebuild it inside its own `beforeAll`, two parallel test files
 * could rewrite `dist/cli/index.js` while another spawned it, which showed up
 * as a rare, unexplainable non-zero exit in the contract suite. Building in
 * the (sequential) global setup closes that race and saves one tsc per run.
 *
 * The global setup rebuilds only when `dist/` is missing or older than `src/`.
 * Suites must not rebuild concurrently, even when a source has a future mtime.
 */

import { ensureCompiledCli } from './helpers/cli-contract.js';

export default function setup(): void {
  ensureCompiledCli();
}
