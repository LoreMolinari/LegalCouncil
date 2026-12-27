/**
 * Legal Council — services API: the surface the CLI and the local API share. The package is private
 * (not published). Nothing else is exported; the CLI is the bin, and the GUI talks HTTP.
 */

export * from './services/workspace.js';
export * from './services/run-coordinator.js';
export * from './services/run-reads.js';
export { LaunchRegistry } from './services/launch-registry.js';
