import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import astro from 'eslint-plugin-astro';
import globals from 'globals';
import ts from 'typescript-eslint';

export default defineConfig(
  {
    ignores: ['dist/', '.astro/', '.wrangler/', 'public/vendor/', 'test-results/', 'playwright-report/', 'etl/', '.claude/'],
  },
  js.configs.recommended,
  ts.configs.recommended,
  astro.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['*.{js,mjs,ts}', 'scripts/**', 'tests/**', 'e2e/**'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['public/**/*.js'],
    languageOptions: { globals: globals.browser, sourceType: 'script' },
  },
  {
    files: ['src/**'],
    languageOptions: { globals: { ...globals.browser, ...globals.serviceworker } },
    rules: {
      // Bindings, vars and secrets come from src/lib/env.ts and nowhere else.
      'no-restricted-imports': [
        'error',
        { paths: [{ name: 'cloudflare:workers', importNames: ['env'], message: 'Import env from src/lib/env.ts.' }] },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.type='MetaProperty'][property.name='env']",
          message: 'Import env from src/lib/env.ts.',
        },
        {
          selector: "ImportExpression[source.value='cloudflare:workers']",
          message: 'Import env from src/lib/env.ts.',
        },
        {
          selector: "VariableDeclarator[init.type='MetaProperty']",
          message: 'Import env from src/lib/env.ts.',
        },
        {
          selector: "MemberExpression[property.name='runtime']:matches([object.name='locals'], [object.property.name='locals'])",
          message: 'Import env from src/lib/env.ts.',
        },
      ],
      'no-restricted-globals': ['error', { name: 'process', message: 'Import env from src/lib/env.ts.' }],
    },
  },
  {
    files: ['src/lib/env.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
);
