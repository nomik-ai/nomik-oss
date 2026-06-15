/**
 * Design-system guardrails — extends the existing app eslint configs.
 *
 * Lives here (not duplicated in each app) so we have ONE place to evolve
 * the rules. Imported from each app's eslint.config.js as:
 *
 *   import { designSystemRules, designSystemExceptions } from '@nomik/ui/eslint-rules'
 *
 * Two layers of enforcement:
 *
 * 1. THIS FILE — AST-shaped bans on native form elements that ESLint can
 *    catch reliably (esquery's regex support is too limited for className
 *    pattern matching).
 *
 * 2. scripts/design-system-lint.mjs — grep-based gate for className anti-
 *    patterns (Tailwind preset colors, arbitrary `text-[Npx]`, hand-rolled
 *    overlays, raw z-* values). Wired into CI as a separate step.
 *
 * The exceptions block below covers files where the bans are intentionally
 * relaxed (primitives wrap native elements; a few legacy escape hatches).
 */

export const designSystemRules = {
  'no-restricted-syntax': [
    'error',
    {
      selector: "JSXOpeningElement[name.name='select']",
      message:
        'Use SimpleSelect (or full Select) from @nomik/ui — native <select> renders the browser OS panel and ignores design tokens.',
    },
    {
      selector: "JSXOpeningElement[name.name='input']",
      message:
        'Use <Input>, <PasswordInput>, or <SearchInput> from @nomik/ui — native <input> bypasses field styling, autofill override, and focus ring. Exceptions: type="hidden"/type="file" — use /* eslint-disable-next-line no-restricted-syntax */ to opt out.',
    },
    {
      selector: "JSXOpeningElement[name.name='textarea']",
      message:
        'Use <Textarea> from @nomik/ui — native <textarea> bypasses FIELD_CLASS styling and the design-system focus ring.',
    },
  ],
}

/**
 * File-scope exceptions where the rules above are intentionally relaxed.
 * Spread this into your eslint.config.js after the main rules block.
 */
export const designSystemExceptions = [
  {
    // Primitives legitimately wrap native elements (Input wraps <input>,
    // Textarea wraps <textarea>, Select wraps <button>, etc.).
    files: [
      'src/shared/components/ui/**',
      // Also @nomik/ui itself, when linted from the workspace package.
      '../packages/ui/src/components/ui/**',
      '../../packages/ui/src/components/ui/**',
    ],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
  {
    // Known-good escape hatches surfaced by the audit:
    // - CommandPalette has a hand-tuned 16.5px Spotlight-style native input
    //   inside a Dialog (Input primitive's chrome would fight the bordered-
    //   bottom-only layout).
    // - AutonomyDial.TimeInput is an inline-text-flow tight editor at h-5;
    //   Input's h-10 default would break the layout.
    files: [
      'src/features/agents/components/CommandPalette.tsx',
      'src/features/member-context/components/AutonomyDial.tsx',
    ],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
]
