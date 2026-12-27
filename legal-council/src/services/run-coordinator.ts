/**
 * Façade over the run modules, kept for one release so call sites stay stable. New code imports
 * the module it needs:
 *   run-estimate.ts   estimate a setup and create a pending run
 *   run-launch.ts     validate, reserve and spawn a launch; stop; stop-all
 *   run-finish.ts     persist a launch's outcomes and final status
 *   run-recovery.ts   mark crashed or abandoned runs as errored
 *   run-providers.ts  the one provider factory (model built from settings)
 *   launch-registry.ts the in-process registry each owner creates and passes in
 */

export * from './run-estimate.js';
export * from './run-launch.js';
export { providerFromSettings } from './run-providers.js';
export { recoverOrphanedRuns } from './run-recovery.js';
export { LaunchRegistry } from './launch-registry.js';
