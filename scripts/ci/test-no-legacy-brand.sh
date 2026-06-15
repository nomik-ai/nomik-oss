#!/usr/bin/env bash
# scripts/ci/test-no-legacy-brand.sh — T5 doctrine gate: no legacy brand terms.
#
# Catches stale references to pre-T5 brand vocabulary that, if reintroduced
# into SHIPPABLE CODE, would re-fragment the system semantically:
#
#   - "Atelier"        — pre-T5 brand era (purged 2026-05-30)
#   - "Acid Lime"      — pre-T5 secondary palette
#   - "cobalt"         — pre-T5 dark canvas
#   - "blurple"        — pre-T5 brand color
#   - "signature-strong" — pre-T5 token alias (use --brand-ink)
#   - #7165e3          — pre-T5 brand hex
#
# Scope is a POSITIVE WHITELIST (only the ship-able + current-spec surfaces):
#   - apps/*/src/**
#   - packages/*/src/**
#   - services/*/src/**
#   - docs/design/t5-package/spec/** (current canonical spec)
#   - README.md, CLAUDE.md (root)
#
# Out of scope (intentionally not gated):
#   - docs/specs/**      — historical work-stream drafts (some Superseded)
#   - docs/design/!t5-package/** — pre-T5 design docs (one is marked Superseded)
#   - docs/audits/**     — audit reports document the legacy state
#   - docs/_archive/**   — explicitly archived
#   - tests / mocks / snapshots
#
# The gate's job is to prevent NEW shippable code from carrying legacy terms;
# it's not a sweeping documentation reformatter.
set -euo pipefail

cd "$(dirname "$0")/../.."

PATTERN='Atelier|Acid Lime|\bcobalt\b|\bblurple\b|signature-strong|#7165e3'

# Positive whitelist — only scan these paths.
SCOPE=(
  'apps/*/src/**/*.ts'
  'apps/*/src/**/*.tsx'
  'apps/*/src/**/*.css'
  'packages/*/src/**/*.ts'
  'packages/*/src/**/*.tsx'
  'packages/*/src/**/*.css'
  'services/*/src/**/*.ts'
  'services/*/src/**/*.tsx'
  'docs/design/t5-package/spec/**/*.md'
  'README.md'
  'CLAUDE.md'
)

# Within scope, still exempt: tests, snapshots, this script.
EXEMPT=(
  ':!**/*.test.*'
  ':!**/*-test.*'
  ':!**/__tests__/**'
  ':!**/__mocks__/**'
  ':!**/__snapshots__/**'
  ':!docs/design/t5-package/spec/PIXEL-DIFF-REPORT.md'  # may reference superseded terms
)

HITS=$(git grep -nE "$PATTERN" -- "${SCOPE[@]}" "${EXEMPT[@]}" 2>/dev/null || true)

if [[ -n "$HITS" ]]; then
  echo "✗ no-legacy-brand gate: pre-T5 vocabulary found in shippable code" >&2
  echo "" >&2
  echo "  Legacy brand terms were purged in T5 (2026-05-30). For historical" >&2
  echo "  references, place under docs/_archive/, docs/audits/, or" >&2
  echo "  docs/design/t5-package/original-archives/." >&2
  echo "" >&2
  echo "$HITS" | head -30 >&2
  COUNT=$(echo "$HITS" | wc -l | tr -d ' ')
  echo "" >&2
  echo "  ($COUNT hit(s) total)" >&2
  exit 1
fi

echo "✓ no-legacy-brand gate: zero pre-T5 vocabulary in shippable code"
