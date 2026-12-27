import type { Command } from 'commander';
import { closeDb, openDb } from '../db/connection.js';
import { seedDemo } from '../services/demo.js';
import { fail } from './fail.js';
import { emitEvent, outputMode, printLines } from './output.js';

export function registerDemoCommands(program: Command): void {
  program
    .command('demo')
    .description('Create local demo cases')
    .command('seed')
    .description('Seed demo cases, documents, dossiers, corpus and run configurations')
    .option('--case <case>', 'Case to seed: civil|penal|all', 'all')
    .action(async (options: { case: 'civil' | 'penal' | 'all' }) => {
      const mode = outputMode(program);
      const db = openDb();
      try {
        const cases = await seedDemo(db, options.case);
        for (const result of cases) {
          printLines(mode, [
            `${result.case_type}: case ${result.case_id}, run ${result.run_id}${result.reused ? ' (reused)' : ''}`,
            `  Launch: lc runs launch ${result.run_id} --yes`,
          ]);
          emitEvent(mode, 'demo_seeded', result);
        }
      } catch (error) {
        fail(mode, error);
      } finally {
        closeDb();
      }
    });
}
