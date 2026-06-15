#!/usr/bin/env bash
# scripts/ci/test-no-hardcoded-currency.sh — LOCALIZATION doctrine gate
# (docs/specs/LOCALIZATION-CURRENCY-DATE.md §8).
#
# A money/number/date in the user-facing app must format in the VIEWER's locale —
# never a hardcoded one. The smell is a literal BCP-47 locale tag ('en-US', 'de-DE',
# …) passed as the first argument to a format call. All such calls must route through
# the shared formatters: `useFormatters()` in components, or the pure fns in
# apps/workspace-web/src/shared/intl (which take an explicit FormatContext). This gate
# guards against Tier-2/3 regressions reintroducing a fixed locale.
#
# NOT banned: a `currency: 'USD'` literal (USD cost/billing IS dollars — that's data,
# not a viewer choice), nor a `locale = 'en-US'` DEFAULT PARAM on a pure lib (the
# deterministic fallback; the React caller passes the real locale). Only a literal
# locale tag in a *format call* is the regression.
#
# Scope: apps/workspace-web/src (the user-facing app — backoffice-web is operator-only
# and out of scope per D-LOC-6). Whitelist: the formatter module itself + tests
# (which assert deterministic locale output) + the dev preview gallery.
set -euo pipefail

cd "$(dirname "$0")/../.."

# A literal locale tag ('xx-XX') as the first arg to a toLocale*/Intl.*Format call.
PATTERN="(toLocaleString|toLocaleDateString|toLocaleTimeString|Intl\.NumberFormat|Intl\.DateTimeFormat|Intl\.RelativeTimeFormat)\([[:space:]]*['\"][a-z]{2}-[A-Z]{2}['\"]"

SCOPE=(
  'apps/workspace-web/src/**/*.ts'
  'apps/workspace-web/src/**/*.tsx'
)

EXEMPT=(
  # The shared formatter module is the ONE place locale tags are legitimate (its
  # tests pass explicit locales to prove de-DE / ja-JP / BHD output).
  ':!apps/workspace-web/src/shared/intl/**'
  ':!**/*.test.*'
  ':!**/*-test.*'
  ':!**/__tests__/**'
  # Dev-only design catalog — demonstrates formatting literals as documentation.
  ':!apps/workspace-web/src/features/preview/**'
  ':!apps/workspace-web/src/**/preview/**'
)

HITS=$(git grep -nE "$PATTERN" -- "${SCOPE[@]}" "${EXEMPT[@]}" 2>/dev/null || true)

if [[ -n "$HITS" ]]; then
  echo "✗ no-hardcoded-currency gate: a hardcoded locale tag was found in a format call" >&2
  echo "" >&2
  echo "  Money/number/date must format in the viewer's locale — use useFormatters()" >&2
  echo "  (components) or the pure fns in shared/intl. See docs/specs/LOCALIZATION-CURRENCY-DATE.md." >&2
  echo "" >&2
  echo "$HITS" | head -40 >&2
  COUNT=$(echo "$HITS" | wc -l | tr -d ' ')
  echo "" >&2
  echo "  ($COUNT hit(s) total)" >&2
  exit 1
fi

echo "✓ no-hardcoded-currency gate: zero hardcoded locale tags in format calls"
