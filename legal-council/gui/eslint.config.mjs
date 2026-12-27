// ESLint 9 flat config for the GUI package (src/, including the tests under src/).
//
// The shared TypeScript rule choices mirror the core config at
// ../eslint.config.mjs (source of truth): unused names are errors with a `^_`
// escape hatch, `no-explicit-any` is an error, and `no-empty-function` and
// `no-require-imports` are off. The core config is mirrored rather than imported because the
// core and GUI packages install their own dependencies in CI, so a cross-package
// import would not resolve there.

import js from '@eslint/js';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', '**/*.d.ts'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      react,
      'react-hooks': reactHooks,
    },
    settings: {
      react: {
        version: 'detect',
      },
    },
    rules: {
      ...react.configs.flat.recommended.rules,
      // React 17+ JSX transform: components do not need to import React.
      ...react.configs.flat['jsx-runtime'].rules,
      // TypeScript checks props; prop-types is dead weight here.
      'react/prop-types': 'off',
      // The two long-standing hooks rules. eslint-plugin-react-hooks v7's
      // `recommended` preset also enables the React Compiler diagnostics
      // (set-state-in-effect, immutability, static-components, ...), which flag
      // long-standing patterns in this app; adopting those is a React Compiler
      // migration of its own and deliberately out of scope here.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      // --- Mirrored from ../eslint.config.mjs (keep in sync) ---
      // TypeScript checks identifiers itself; no-undef gives false positives.
      'no-undef': 'off',
      // Unused names are errors for the whole GUI: the tsconfig already runs
      // noUnusedLocals/noUnusedParameters; the same severity keeps one rule
      // instead of two. Prefix a deliberately unused binding with `_`.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'no-unused-vars': 'off',
      eqeqeq: ['warn', 'always', { null: 'ignore' }],
      'prefer-const': 'warn',
      'no-var': 'error',
      'no-fallthrough': 'error',
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: 'Use the shared API client in src/lib/api.ts for network requests.',
        },
      ],
    },
  },
  {
    files: ['src/lib/api.ts'],
    rules: { 'no-restricted-globals': 'off' },
  },
  {
    // The dev-token bootstrap is a separate same-origin endpoint, outside /api/v1.
    files: ['src/lib/token.ts'],
    rules: { 'no-restricted-globals': 'off' },
  },
  {
    // Unit tests stub global fetch directly when testing the API client and token flow.
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: { 'no-restricted-globals': 'off' },
  },
);
