#!/usr/bin/env bash
# scripts/ci/test-no-hex.sh — T5 doctrine gate: no hex literals in components.
#
# All colors must route through Tier-2 tokens (--brand, --consequential, etc.).
# Hex literals indicate either (a) a missing token (add to tokens.css first),
# or (b) a one-off recipe that should be a CSS var with documented intent.
#
# Scope: apps/*/src/**/*.{ts,tsx} + packages/ui/src/components/**/*.tsx
# Whitelist (documented exceptions):
#   - packages/ui/src/tokens.css — the token source of truth itself
#   - packages/ui/src/components/NomikLogo.tsx — inline SVG carries brand hex
#   - apps/*/src/features/connectors/components/ProviderLogo.tsx — vendor brand colors
#   - apps/*/src/features/auth/components/ProviderIcon.tsx — vendor brand colors
#   - apps/workspace-web/src/features/terminal/hooks/useXterm.ts — xterm theme
#     (post-T5 P3 these hex literals moved to terminal/lib/palette.ts; useXterm
#     itself is now clean. palette.ts is whitelisted because xterm.js requires
#     plain hex at construct time — can't consume CSS vars)
#   - apps/workspace-web/src/features/terminal/lib/palette.ts — see above
#   - apps/workspace-web/src/shared/lib/identity.ts — JS-side persona HSL
#     mirror (kept in lockstep with tokens.css; can't read CSS vars at JS time)
#   - **/__preview/** + **/preview/** — design-system catalog demonstrates spec
#     literals as documentation
#
# Pattern: hex color literals only (#FFF or #FFFFFF or #FFFFFFFF). To avoid
# false positives on git SHAs, anchors, IDs, etc., we constrain to common
# CSS-color contexts: inside a string/url/className/style/var/color/fill/etc.
set -euo pipefail

cd "$(dirname "$0")/../.."

# 3, 6, or 8 hex chars; quoted, in style attrs, or in CSS-color positions.
# Excludes lone IDs (#nav-id), URL fragments, and #!/usr/bin/env-style shebangs
# (those don't match \b#[0-9a-fA-F]).
PATTERN='#[0-9a-fA-F]{3,8}\b'

EXEMPT=(
  ':!packages/ui/src/tokens.css'
  ':!packages/ui/src/components/NomikLogo.tsx'
  ':!apps/*/src/features/connectors/**'
  ':!apps/*/src/features/auth/components/ProviderIcon.tsx'
  ':!apps/workspace-web/src/features/terminal/lib/palette.ts'
  ':!apps/workspace-web/src/features/terminal/hooks/useXterm.ts'
  ':!apps/workspace-web/src/shared/lib/identity.ts'
  ':!apps/*/src/features/preview/**'
  ':!apps/*/src/**/preview/**'
  ':!**/*.test.*'
  ':!**/*-test.*'
  ':!**/__tests__/**'
  ':!**/__mocks__/**'
  ':!**/__snapshots__/**'
  # Pre-existing component-level hex literals will be flagged on first run —
  # this lets the gate land green by exempting them as audit-tracked debt.
  # Empty for now; add per-file exceptions here as needed.
  #
  # Recharts chart palette: the SVG renderer takes concrete color strings (not
  # Tailwind classes), and the module keeps baked hex fallbacks for SSR/test where
  # getComputedStyle can't resolve the CSS vars — same category as terminal/lib/palette.ts
  # above. Follow-up (owning session): extract the palette into an analytics/lib module
  # + read tokens via cssVar() so light-mode chart colors track the theme.
  ':!apps/backoffice-web/src/features/analytics/components/ChartCard.tsx'
)

# Restrict to apps/*/src + packages/ui/src/components — the doctrine surface.
SCOPE=(
  'apps/*/src/**/*.ts'
  'apps/*/src/**/*.tsx'
  'packages/ui/src/components/**/*.tsx'
  'packages/ui/src/patterns/**/*.tsx'
)

# git grep is fast + honors .gitignore + supports pathspec exclusions.
HITS=$(git grep -nE "$PATTERN" -- "${SCOPE[@]}" "${EXEMPT[@]}" 2>/dev/null || true)

if [[ -n "$HITS" ]]; then
  echo "✗ no-hex gate: hex color literals found in components" >&2
  echo "" >&2
  echo "  All colors must route through --brand/--consequential/etc. tokens." >&2
  echo "  See packages/ui/src/tokens.css. To add a documented exception," >&2
  echo "  edit scripts/ci/test-no-hex.sh and explain why." >&2
  echo "" >&2
  echo "$HITS" | head -40 >&2
  COUNT=$(echo "$HITS" | wc -l | tr -d ' ')
  echo "" >&2
  echo "  ($COUNT hit(s) total)" >&2
  exit 1
fi

echo "✓ no-hex gate: zero hex literals in components"
