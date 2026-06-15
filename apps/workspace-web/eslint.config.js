import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactCompiler from 'eslint-plugin-react-compiler'
import reactRefresh from 'eslint-plugin-react-refresh'
import { designSystemRules, designSystemExceptions } from '@nomik/ui/eslint-rules'

export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'vite.config.ts', 'eslint.config.js'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-compiler': reactCompiler,
      'react-refresh': reactRefresh,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      // React Compiler 1.0 (D-PERF-1 / B1) auto-memoizes everything; this rule
      // catches Rules-of-React violations early so the Compiler stays effective.
      'react-compiler/react-compiler': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // Pragmatic for this codebase (shadcn primitives + fetch responses):
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'prefer-const': 'warn',
      // Design-system guardrails — sourced from @nomik/ui/eslint-rules so both
      // apps share one canonical rule set. See packages/ui/eslint-rules.js.
      ...designSystemRules,
    },
  },
  {
    // Vendored shadcn/ui primitives commonly export variants/helpers alongside components.
    files: ['src/shared/components/ui/**'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
  // Design-system exceptions: files/dirs where the bans above are intentionally relaxed.
  ...designSystemExceptions,
)
