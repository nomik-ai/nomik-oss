#!/usr/bin/env bash
# Fast static guards for the browser QA suite. Runs in CI without booting
# the stack — catches regressions in selectors + fixture imports before
# the heavyweight browser-qa job spends 10 minutes failing.
set -euo pipefail

# Guard 1: no xpath selectors (D-BQA-13)
if grep -rE "page\.locator\(['\"]//.*['\"]\)|getByXPath" qa/browser/specs/ qa/browser/fixtures/; then
  echo "✗ XPath selector found — per D-BQA-13, use role/label/text/testid only"; exit 1
fi

# Guard 2: no localhost hardcoding (must use TARGET_HOSTS)
if grep -rE "localhost:31[0-9]{2}" qa/browser/specs/ qa/browser/fixtures/; then
  echo "✗ hardcoded localhost — use TARGET_HOSTS from playwright.config"; exit 1
fi

# Guard 3: every spec imports from ../fixtures (no raw @playwright/test)
for spec in qa/browser/specs/*.spec.ts; do
  if ! grep -q "from '../fixtures'" "$spec"; then
    echo "✗ $spec imports from @playwright/test directly — use ../fixtures"; exit 1
  fi
done

echo "✓ browser-qa static gates pass"
