// ESLint 10 flat config for the core package (src/ and tests/).
// The GUI has its own ESLint config in gui/eslint.config.mjs.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'gui/**', '**/*.d.ts', '**/*.js', '**/*.js.map'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // TypeScript checks identifiers itself; no-undef gives false positives for Node globals.
      'no-undef': 'off',
      // Unused names are errors for the whole core package (src/ and tests/):
      // tsconfig.tests.json already enforces noUnusedLocals/noUnusedParameters
      // on both trees, and the same severity keeps one rule instead of two.
      // Prefix a deliberately unused binding with `_`.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-unused-vars': 'off',
      eqeqeq: ['warn', 'always', { null: 'ignore' }],
      'prefer-const': 'warn',
      'no-var': 'error',
      'no-fallthrough': 'error',
    },
  },
  {
    // Production code keeps dynamic boundaries typed; legacy test fixtures may use `any`.
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    // SQL lives in src/db/. The engine and application layers have no SQL.
    files: ['src/**/*.ts'],
    ignores: ['src/db/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='prepare']",
          message: 'SQL belongs in src/db/. Add a db/ function and call it from here.',
        },
      ],
    },
  },
  {
    files: ['src/db/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['**/services/**'], message: 'The DB layer must not depend on services.' },
            { group: ['**/engine/**'], message: 'The DB layer must not depend on the engine.' },
            { group: ['**/cli/**'], message: 'The DB layer must not depend on the CLI.' },
            { group: ['**/api/**'], message: 'The DB layer must not depend on the API.' },
          ],
        },
      ],
    },
  },
  {
    files: ['src/engine/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/db/**'],
              message: 'The engine must depend on RunStore contracts, not DB.',
            },
            { group: ['**/services/**'], message: 'The engine must not depend on services.' },
            {
              group: ['**/cli/**', '**/api/**'],
              message: 'The engine must not depend on delivery layers.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/db/**'],
              message:
                'Core modules receive data through their interfaces; they must not read the DB.',
            },
            {
              group: ['**/services/**'],
              message: 'Core modules must not depend on application services.',
            },
            {
              group: ['**/engine/**'],
              message: 'Core modules must not depend on engine implementations.',
            },
            {
              group: ['**/cli/**', '**/api/**'],
              message: 'Core modules must not depend on delivery layers.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/cli/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/db/api_keys*',
                '**/db/cases*',
                '**/db/documents*',
                '**/db/dossier*',
                '**/db/insights*',
                '**/db/law_articles*',
                '**/db/runs*',
                '**/db/transcripts*',
              ],
              message: 'CLI commands use service functions for domain data access.',
            },
            {
              group: ['**/services/run-coordinator*'],
              message:
                'Import the specific run service module; the coordinator is a compatibility façade.',
            },
            {
              group: ['**/engine/**'],
              message: 'CLI commands depend on services, not engine implementations.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/api/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/db/api_keys*',
                '**/db/cases*',
                '**/db/documents*',
                '**/db/dossier*',
                '**/db/insights*',
                '**/db/law_articles*',
                '**/db/runs*',
                '**/db/transcripts*',
              ],
              message: 'API handlers use application services for domain data access.',
            },
            {
              group: ['**/services/run-coordinator*'],
              message:
                'Import the specific run service module; the coordinator is a compatibility façade.',
            },
            {
              group: ['**/engine/**', '**/cli/**'],
              message: 'API handlers depend on services, not other delivery or engine layers.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/types/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/db/**'],
              message: 'Shared contracts must not depend on persistence implementations.',
            },
            {
              group: ['**/services/**'],
              message: 'Shared contracts must not depend on application services.',
            },
            {
              group: ['**/engine/**'],
              message: 'Shared contracts must not depend on engine implementations.',
            },
            {
              group: ['**/cli/**', '**/api/**'],
              message: 'Shared contracts must not depend on delivery layers.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/services/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/engine/index', '**/engine/providers/index'],
              message: 'Services import the specific engine modules they use, not engine barrels.',
            },
            {
              group: ['**/cli/**', '**/api/**'],
              message: 'Application services must not depend on delivery layers.',
            },
          ],
        },
      ],
    },
  },
);
