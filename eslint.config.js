// Flat ESLint config for the backend (Node.js, TypeScript). Shared schemas live in src/shared and are checked here too.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import security from 'eslint-plugin-security';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    plugins: { security },
    rules: {
      ...security.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'warn',
      // Only config.ts may read process.env.
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: 'Read settings from src/config.ts only.' },
      ],
    },
  },
  {
    files: ['src/config.ts', 'vitest.config.ts', 'tests/**/*.ts'],
    rules: { 'no-restricted-properties': 'off' },
  },
  prettier,
);
