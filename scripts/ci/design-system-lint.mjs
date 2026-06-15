#!/usr/bin/env node
/**
 * Design-system className lint — catches anti-patterns that esquery can't
 * express in eslint's no-restricted-syntax (its regex support is too limited
 * for the alternations we need).
 *
 * Companion to packages/ui/eslint-rules.js (which handles AST-shaped bans
 * on native form elements). This script handles class-string anti-patterns:
 *
 *   • Tailwind preset colors  →  use design-system tokens
 *   • Arbitrary text-[Npx]    →  use named text-* tokens
 *   • Hardcoded color literals →  add a token instead
 *   • Hand-rolled overlays    →  use Dialog / Popover / DropdownMenu
 *   • Raw z-* values          →  use z-modal / z-tooltip / etc.
 *
 * Exit codes:
 *   0 = clean
 *   1 = violations found (printed with file:line + offending snippet)
 *
 * Run: pnpm exec node scripts/design-system-lint.mjs
 * Wired into CI as a separate gate (.github/workflows/ci.yml).
 */

import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..')

// ─── Scan scope ─────────────────────────────────────────────────────────
const SCAN_DIRS = [
  'apps/workspace-web/src',
  'packages/ui/src',
]

// Dep-free primitive packages (no @nomik/ui access) get the token-VOCABULARY
// rules only. The primitive-bypass rules (use <Callout>/<Tag>/<Dot>/<Dialog>/
// <Card>/<Spinner>/<TooltipHint>) and the canonical-tint / elevation / z-index
// rules don't apply: @nomik/widgets is a standalone block-renderer layer that
// implements the soft-tint / status-dot / confirm-modal idioms INLINE by design
// (its only deps are clsx + react). This still closes the regression that bit
// us — raw `emerald-500`/`blue-500` instead of `--success`/`--info` slipping in
// because the package wasn't scanned at all. (2026-06-14)
const TOKEN_ONLY_DIRS = ['packages/widgets/src']
const TOKEN_ONLY_RULE_IDS = new Set([
  'preset-color',
  'arbitrary-color-literal',
  'undefined-token',
  'arbitrary-text-size',
])

// ─── Exception files where the bans are intentionally relaxed ───────────
const EXCEPTIONS = new Set([
  // Primitive files wrap native elements + define canonical class strings.
  // The eslint exception list mirrors this; keep them in sync.
  'apps/workspace-web/src/shared/components/ui',
  'packages/ui/src/components/ui',
  'packages/ui/src/patterns',
  // Specific files surfaced by the audit:
  'apps/workspace-web/src/features/agents/components/CommandPalette.tsx',
  'apps/workspace-web/src/features/member-context/components/AutonomyDial.tsx',
  // Terminal palette fallbacks ship in the bundle intentionally.
  'apps/workspace-web/src/features/terminal/hooks/useXterm.ts',
  // Terminal's fullscreen mode passes `fixed inset-0 z-modal` through to
  // AppShell via the className prop — intentional escape hatch for the
  // single surface that needs to commandeer the viewport.
  'apps/workspace-web/src/features/terminal/components/TerminalLayout.tsx',
  // WorkspaceShell's `className` prop docstring references "fixed inset-0"
  // in a comment as an example for fullscreen surfaces; not real code.
  'apps/workspace-web/src/features/workspaces/components/WorkspaceShell.tsx',
  // The DAG editor's full-bleed top-of-pane error band uses `border-b`
  // (no rounded corners, no padding scale match) — genuinely different
  // from the rounded soft-callout idiom Callout encodes. One-off.
  'apps/workspace-web/src/features/workflows/components/WorkflowDagEditor/WorkflowDagEditor.tsx',
  // Inline chip + <pre> patterns that share the `bg-card` token but
  // aren't block-level Card surfaces. Wrapping them in <Card> would
  // either break the inline layout (FileCard chips) or insert a div
  // around a <pre> (EventRow / ToolDetail / ChatMarkdown / MarkdownPreview
  // code blocks). The token use is intentional; the primitive doesn't fit.
  'apps/workspace-web/src/features/workspace/components/FileCard.tsx',
  'apps/workspace-web/src/features/workspace/components/MarkdownPreview.tsx',
  'apps/workspace-web/src/features/agents/components/ChatMarkdown.tsx',
  'apps/workspace-web/src/features/agents/components/EventRow.tsx',
  'apps/workspace-web/src/features/agents/components/ToolDetail.tsx',
  // Persona color resolver lives in JS for accent computation.
  'apps/workspace-web/src/shared/lib/identity.ts',
  // /__preview is the design-system catalog. By definition it demonstrates
  // every primitive + recipe AT THE EXACT SPEC PIXEL VALUES (text-[13px],
  // text-[10px], bg-card+border-border combos, etc.). The whole point is to
  // SHOW the system; exempting it from lint avoids paying noise for the
  // surface that's gated to dev-only anyway.
  'apps/workspace-web/src/features/preview',
  // The design-system audit doc itself + this lint script.
  'docs/design',
  'scripts/design-system-lint.mjs',
])

function isException(relPath) {
  return Array.from(EXCEPTIONS).some(
    (e) => relPath === e || relPath.startsWith(e + '/'),
  )
}

// ─── Anti-pattern rules ─────────────────────────────────────────────────
const RULES = [
  {
    id: 'preset-color',
    // bg-blue-500, text-red-600, border-emerald-500, etc.
    pattern:
      /\b(bg|text|border|ring|from|to|via|fill|stroke|placeholder|caret|decoration|outline|divide|shadow|accent)-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
    message:
      'Tailwind preset color used. Use design-system tokens (bg-primary, text-positive, bg-warning, …). See packages/ui/src/tokens.css.',
  },
  {
    id: 'arbitrary-text-size',
    // text-[10px], text-[1rem], etc. — decimal stops (text-[10.5px]) are NOT
    // matched; those are intentional micro-adjustments (e.g. Spotlight UI).
    pattern: /\btext-\[\d+(px|rem)\]/,
    message:
      'Arbitrary text size used. Use named typography tokens (text-xs/sm/base/lg/xl/2xl/3xl/label-xs/code-xs). See packages/ui/src/tokens.css §typography.',
  },
  {
    id: 'arbitrary-color-literal',
    // bg-[#hex], text-[oklch(...)], border-[hsl(...)], etc.
    pattern: /\b(bg|text|border|ring|fill|stroke|from|to|via)-\[(#|rgb|hsl|oklch)/,
    message:
      'Hardcoded color literal in className. Add a token to packages/ui/src/tokens.css first, then reference it semantically.',
  },
  {
    id: 'fixed-inset-overlay',
    // `fixed inset-0` is the hand-rolled modal pattern.
    pattern: /\bfixed inset-0\b/,
    message:
      'Hand-rolled fixed-inset overlay. Use <Dialog>/<AlertDialog>/<Popover>/<DropdownMenu> from @nomik/ui, or <AppShell> for full-bleed app layouts.',
  },
  {
    id: 'raw-z-index',
    // z-10/20/30/40/50/60/70 → use the named z-* hierarchy. Also catches
    // z-[N] arbitrary values.
    pattern: /\bz-([1-7]0|\[\d+\])\b/,
    message:
      'Raw z-index value. Use named tokens: z-sticky / z-dropdown / z-modal-backdrop / z-modal / z-popover / z-tooltip. See packages/ui/src/tokens.css §z-index.',
  },
  {
    id: 'arbitrary-shadow',
    // A hardcoded box-shadow (`shadow-[0_1px_2px_...]`) bypasses the --shadow-*
    // elevation scale — which now carries the inner-highlight bevel that keeps
    // dark surfaces from reading flat. Off-scale shadows lose the bevel and
    // drift from the calibrated dark-surface penumbra. Use shadow-sm/-md/-lg/
    // -xl/-2xl, or shadow-glow / shadow-[var(--signature-glow)] for the brand
    // halo. `shadow-[var(--…)]` (token reference) is allowed.
    pattern: /\bshadow-\[(?!var\()/,
    message:
      'Hardcoded box-shadow bypasses the elevation scale (which carries the inner-highlight bevel). Use shadow-sm/-md/-lg/-xl/-2xl from the --shadow-* scale, or shadow-[var(--signature-glow)] for the brand halo. See packages/ui/src/tokens.css §Shadow scale.',
  },
  {
    id: 'standalone-loader2',
    // Bare `<Loader2 className="h-N w-N animate-spin" />` with no other
    // classes/attributes — the standalone spinner pattern that should be
    // <Spinner>. In-button loaders (with mr-2 + aria-hidden) are NOT matched
    // because they're correct as-is (the Button is the announcement).
    pattern: /<Loader2\s+className="h-[0-9.]+ w-[0-9.]+ animate-spin"\s*\/>/,
    message:
      'Standalone <Loader2 animate-spin /> bypasses the design-system Spinner (no role="status", no aria-label). Use <Spinner size="xs|sm|md|lg" /> from @nomik/ui. In-button loaders with mr-2 + aria-hidden are exempt — keep those as bare Loader2.',
  },
  {
    id: 'status-opacity-blend',
    // bg-success/15, bg-warning/10, bg-destructive/20 etc. — these reinvent
    // the canonical tint tokens (bg-success-tint, bg-warning-tint, …) that
    // ship with tokens.css at 14% opacity. Same color, named opacity, swappable
    // from a single edit.
    //
    // Only catches the common 10/15/20 reinventions. `/5` (very-faint wash)
    // and `/70+` (strong fill) are different semantic intents — keep those
    // as-is.
    pattern: /\bbg-(success|positive|warning|destructive|negative|info)\/(10|15|20)\b/,
    message:
      'Ad-hoc status-color tint. Use the canonical -tint tokens: bg-success-tint, bg-positive-tint, bg-warning-tint, bg-destructive-tint, bg-negative-tint, bg-info-tint (~14% opacity). See packages/ui/src/tokens.css.',
  },
  {
    id: 'legacy-loading-spinner',
    // `LoadingSpinner` was a console-web-local border-spin component that
    // duplicated @nomik/ui's <Spinner> (which is Loader2 + animate-spin
    // via the Icon wrapper). Deleted 2026-05-25 to lock the canonical
    // loading indicator. This rule prevents anyone from re-importing or
    // re-creating it (eg. via copy-paste from an old branch).
    pattern: /\bLoadingSpinner\b/,
    message:
      'LoadingSpinner was removed — use <Spinner size="xs|sm|md|lg|xl"> from @nomik/ui. For in-button loading state pair it with disabled and the same className you used for the icon (mr-2 etc.).',
  },
  {
    id: 'tooltip-bypass',
    // A static `title="…"` attribute renders the NATIVE browser tooltip:
    // mouse-hover only (no keyboard focus), unstyled, long fixed delay. The
    // <TooltipHint> wrapper from @nomik/ui gives consistent styling + keyboard
    // focus + Radix timing, and pairs with aria-label for AT.
    //
    // Matched on the elements that actually surface a native tooltip: the
    // <Button>/<Badge>/<Icon> primitives (which forward title= to a DOM node)
    // and the native HTML tags below. NOT matched: `title` as a *structured
    // prop* on layout components like <PageHeader title="…">, <EmptyState>,
    // <SectionHeader>, <StatCard> — those render the string as a heading, not
    // a DOM title attribute, so they're outside the alternation by design.
    // Dynamic `title={…}` is also not matched (can't tell intent from a regex).
    pattern: /<(Button|Badge|Icon|button|span|div|a|p|li|td|th|code|pre|img|svg)\b[^>]*\btitle="[^"]+"/,
    message:
      'Native title= renders the unstyled, mouse-only browser tooltip. Wrap the element in <TooltipHint label="…"> from @nomik/ui — keyboard-focusable, styled, and pair with aria-label on the control for AT. TooltipProvider is already at each app root (workspace-web App.tsx).',
  },
  {
    id: 'card-bypass',
    // `<div className="...rounded-(lg|md) border border-border bg-card...">`
    // is the canonical Card surface, hand-rolled. The <Card> primitive
    // ships with padding variants (none/compact/default/spacious),
    // forwardRef, and a stable className so every surface stays the same
    // height and color across the apps.
    //
    // Excludes opacity-muted `bg-card/N` and `border-border/N` because
    // those are the intentional "nested item" treatment (subtler tile
    // inside a parent Card surface — see AgentDashboard, EventRow).
    pattern: /\b(rounded-(?:lg|md))\b[^"]*\bborder-border\b(?!\/)[^"]*\bbg-card\b(?!\/)|\bbg-card\b(?!\/)[^"]*\bborder-border\b(?!\/)[^"]*\b(rounded-(?:lg|md))\b/,
    message:
      'Hand-rolled Card surface (rounded + border-border + bg-card). Use <Card padding="none|compact|default|spacious"> from @nomik/ui — handles the padding scale, shadow, and forwarded ref consistently.',
  },
  {
    id: 'soft-callout-bypass',
    // The `bg-(status)/5` very-faint wash is ONLY canonical when paired
    // with a status-color border in the soft-callout idiom. Inside the
    // <Callout> primitive both classes ship together; outside of it
    // they're a hand-rolled callout that misses the primitive's role=
    // alert/status logic + standard padding scale.
    //
    // Matches `bg-(status)/5` — if you see this in app code that isn't
    // already inside a <Callout>, that's a primitive bypass.
    pattern: /\bbg-(success|positive|warning|destructive|negative|info)\/5\b/,
    message:
      'Hand-rolled soft callout. Use <Callout variant="positive|destructive|warning|info|negative" size="sm|md|lg"> from @nomik/ui — it bundles the wash + border + role="alert|status" automatically.',
  },
  {
    id: 'status-opacity-non-canonical',
    // bg-status/25, bg-status/30, …/65 — the "in-between" reinventions that
    // sit between the tint token (~14%) and a strong fill (/70+). If the
    // intent is a tint, use the -tint token; if the intent is emphasis, use
    // the full color. The middle range is almost always drift.
    //
    // /5 (very-faint wash) and /70+ (strong fill) are intentional and exempt.
    // /10/15/20 are already covered by `status-opacity-blend`.
    pattern: /\bbg-(success|positive|warning|destructive|negative|info)\/(25|30|35|40|45|50|55|60|65)\b/,
    message:
      'Non-canonical status-color opacity. The tint range (10/15/20) collapses to the -tint token; the fill range (≥70) is the full color. Stops between those are drift — pick a side.',
  },
  {
    id: 'border-status-opacity',
    // Same idea on borders, narrowed.
    //
    // The "soft callout" pattern (border-X/30, border-X/40, border-X/60 +
    // bg-X/5 wash) is an established idiom across the codebase — keep
    // those stops as intentional emphasis levels (subtle / standard /
    // strong). Only flag the truly-drift middle values that don't map to
    // any of those tiers.
    pattern: /\bborder-(success|positive|warning|destructive|negative|info)\/(25|35|45|50|55|65)\b/,
    message:
      'Non-canonical status-color border opacity. The established emphasis tiers are /30 (subtle), /40 (standard), /60 (strong) — pick one rather than inventing a between-tier value. Or escalate to <Alert variant="…"> for inline messaging.',
  },
  {
    id: 'tag-bypass',
    // A hand-rolled squared soft-tint chip: a <span>/<div> with a status (or
    // brand) tint background AND a chip-scale text size (label-xs / code-xs).
    // That's the <Tag> primitive from @nomik/ui — squared, soft, with tone
    // variants (neutral/brand/success/warning/danger/info/signature) + a mono
    // flag for identifier-like values (skills, tools, event kinds).
    //
    // Scoped to the chip text scale so it does NOT flag block surfaces: a
    // `bg-destructive-tint p-3 text-sm` error panel is a <Callout>/<Card>, not
    // a Tag, and stays out because its text is text-sm, not label-xs/code-xs.
    // Both className orderings (bg-before-text and text-before-bg) are matched.
    pattern:
      /<(?:span|div)\b[^>]*\bbg-(?:(?:success|warning|info|destructive|positive|negative|signature|brand|primary)-tint|(?:brand|primary)\/(?:10|15|20))\b[^>]*\btext-(?:label-xs|code-xs)\b|<(?:span|div)\b[^>]*\btext-(?:label-xs|code-xs)\b[^>]*\bbg-(?:(?:success|warning|info|destructive|positive|negative|signature|brand|primary)-tint|(?:brand|primary)\/(?:10|15|20))\b/,
    message:
      'Hand-rolled soft tag-chip (tint bg + label-xs/code-xs text). Use <Tag tone="neutral|brand|success|warning|danger|info|signature" mono?> from @nomik/ui — squared soft chip, distinct from the rounded-full solid <Badge>.',
  },
  {
    id: 'dot-bypass',
    // A hand-rolled status/indicator dot: a tiny <span>/<div> sized
    // h-1.5 w-1.5 (6px) or h-2 w-2 (8px) with rounded-full. These were
    // copy-pasted ~16 times with ad-hoc shrink-0 / animate-pulse. Use the
    // <Dot size="sm|md" pulse?> primitive from @nomik/ui — the color stays a
    // caller concern via className (the STATUS_DOT/STAGE_DOT maps live in app
    // code), but the shape + pulse are owned by the primitive.
    //
    // Scoped to the two dot sizes only, so it can't catch count-bubbles
    // (h-4 min-w-4 rounded-full) or avatar circles (h-9 w-9). Both class
    // orderings matched.
    pattern:
      /<(?:span|div)\b[^>]*\b(?:h-1\.5 w-1\.5|h-2 w-2)\b[^>]*\brounded-full\b|<(?:span|div)\b[^>]*\brounded-full\b[^>]*\b(?:h-1\.5 w-1\.5|h-2 w-2)\b/,
    message:
      'Hand-rolled status dot (h-1.5/h-2 + rounded-full). Use <Dot size="sm|md" pulse?> from @nomik/ui — pass the color class via className (e.g. className={STATUS_DOT[status]}).',
  },
  {
    id: 'undefined-token',
    // `text-fg` / `text-fg-muted` / `bg-fg` — pre-Atelier names with NO matching
    // `--color-fg*` in @theme inline (tokens.css), so Tailwind v4 emits no utility
    // and they silently render nothing. Catch them before they ship.
    //
    // NOTE (2026-06-05): `ink-N` / `surface-N` / `fill-N` are NOT undefined — they
    // are sanctioned Tier-2 semantic tokens (DESIGN_SYSTEM.md §"Tier 2 semantic",
    // defined as --color-ink-*/--color-surface-*/--color-fill-* in @theme inline,
    // tokens.css ~L584-599) and the @nomik/ui primitives themselves read them
    // (ApprovalCard, RolePill, theme-toggle). The earlier rule flagged them on a
    // stale premise ("never landed in @theme inline"); narrowed to `fg` only.
    pattern: /\b(text|bg|border)-fg(-\w+)?\b/,
    message:
      'Undefined Tailwind utility: text-fg/bg-fg/border-fg have no --color-fg* token in @theme inline and render nothing. Use the canonical semantic tokens: text-foreground / text-muted-foreground / bg-card / bg-muted / bg-background / border-border. See packages/ui/src/tokens.css.',
  },
]

// ─── Import-aware check: bare lucide icons ──────────────────────────────
// A grep rule can't tell `<Check className="h-4 w-4" />` (a lucide icon that
// should be `<Icon icon={Check} size="sm" />`) from `<Avatar className="h-4
// w-4" />` (not an icon) — both are PascalCase tags with a size pair. So this
// check first reads each file's `lucide-react` import to learn which tag names
// ARE icons, then flags only those when used with a bare, token-mappable size.
//
// Exempt by design (mirrors the codemod that migrated the existing sites):
//   • animate-spin  → the loader regime (Spinner / in-button Loader2), governed
//     by the `standalone-loader2` + `legacy-loading-spinner` rules.
//   • non-token micro-sizes (h-3.5 w-3.5) → intentional fine adjustments with
//     no Icon size token, like the `text-[10.5px]` decimal exemption.
const ICON_SIZE_TOKENS = new Set([
  'h-3 w-3',     // xs
  'h-4 w-4',     // sm
  'h-5 w-5',     // md
  'h-6 w-6',     // lg
  'h-8 w-8',     // xl
  'h-10 w-10',   // 2xl
  'h-16 w-16',   // 3xl
])

function lucideIconNames(text) {
  const names = new Set()
  const re = /import\s*\{([^}]*)\}\s*from\s*['"]lucide-react['"]/gs
  let m
  while ((m = re.exec(text))) {
    for (let part of m[1].split(',')) {
      part = part.trim()
      if (!part) continue
      const alias = part.split(/\s+as\s+/)
      names.add((alias[1] || alias[0]).trim())
    }
  }
  return names
}

const BARE_ICON_MESSAGE =
  'Bare lucide icon with a hardcoded size. Use <Icon icon={Name} size="xs|sm|md|lg|xl|2xl|3xl"> from @nomik/ui — standardizes the size scale and sets aria-hidden. (h-3.5 micro-sizes and animate-spin loaders are exempt.)'

function checkBareLucideIcons(text, lines, rel) {
  const names = lucideIconNames(text)
  if (!names.size) return []
  const found = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const n of names) {
      const re = new RegExp(`<${n}\\b[^>]*?\\sclassName="([^"]*)"`)
      const m = line.match(re)
      if (!m) continue
      const cls = m[1]
      if (/\banimate-spin\b/.test(cls)) continue
      const size = cls.match(/\bh-[0-9.]+ w-[0-9.]+\b/)
      if (!size || !ICON_SIZE_TOKENS.has(size[0])) continue
      found.push({
        rule: 'bare-lucide-icon',
        file: rel,
        line: i + 1,
        snippet: line.trim(),
        match: `<${n} className="…${size[0]}…">`,
        message: BARE_ICON_MESSAGE,
      })
      break // one report per line is enough
    }
  }
  return found
}

// ─── File walker ────────────────────────────────────────────────────────
async function* walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') continue
      yield* walk(full)
    } else if (entry.isFile() && /\.(tsx|ts|jsx|js)$/.test(entry.name)) {
      yield full
    }
  }
}

// ─── Scan ───────────────────────────────────────────────────────────────
async function scanDirs(dirs, rules, { lucide }) {
  const violations = []

  for (const dir of dirs) {
    const abs = join(REPO_ROOT, dir)
    for await (const file of walk(abs)) {
      const rel = relative(REPO_ROOT, file)
      if (isException(rel)) continue

      const text = await readFile(file, 'utf8')
      const lines = text.split('\n')

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        for (const rule of rules) {
          const match = line.match(rule.pattern)
          if (match) {
            violations.push({
              rule: rule.id,
              file: rel,
              line: i + 1,
              snippet: line.trim(),
              match: match[0],
              message: rule.message,
            })
          }
        }
      }

      // Import-aware check (needs the whole file, not a single line).
      if (lucide) violations.push(...checkBareLucideIcons(text, lines, rel))
    }
  }

  return violations
}

async function scan() {
  const tokenRules = RULES.filter((r) => TOKEN_ONLY_RULE_IDS.has(r.id))
  return [
    ...(await scanDirs(SCAN_DIRS, RULES, { lucide: true })),
    ...(await scanDirs(TOKEN_ONLY_DIRS, tokenRules, { lucide: false })),
  ]
}

// ─── Report ─────────────────────────────────────────────────────────────
const violations = await scan()

if (violations.length === 0) {
  console.log('✓ design-system-lint: clean (no className anti-patterns found)')
  process.exit(0)
}

// Group by rule for a tidy report.
const byRule = new Map()
for (const v of violations) {
  if (!byRule.has(v.rule)) byRule.set(v.rule, [])
  byRule.get(v.rule).push(v)
}

console.error(`✗ design-system-lint: ${violations.length} violations`)
console.error('')

for (const [ruleId, vs] of byRule) {
  console.error(`[${ruleId}] (${vs.length})`)
  console.error('  ' + vs[0].message)
  console.error('')
  for (const v of vs.slice(0, 10)) {
    console.error(`  ${v.file}:${v.line}    ${v.match}`)
  }
  if (vs.length > 10) {
    console.error(`  … and ${vs.length - 10} more`)
  }
  console.error('')
}

console.error('See packages/ui/eslint-rules.js + scripts/design-system-lint.mjs for the rules.')
console.error('See docs/design/DESIGN-SYSTEM-AUDIT.md for the token reference.')
process.exit(1)
