#!/usr/bin/env node
// LOCALIZATION-CURRENCY-DATE.md — acceptance for the zero-dep Intl validator (validateLocalePrefs):
//   1. A valid {locale, timezone, currency} triple passes; currency is upper-cased on the way out.
//   2. A malformed BCP-47 locale is rejected (Intl.getCanonicalLocales throws).
//   3. An unknown IANA timezone is rejected (Intl.DateTimeFormat throws).
//   4. A non-ISO-4217 / malformed currency is rejected (Intl.supportedValuesOf membership).
//   5. Unknown keys are rejected; a non-object is rejected; all three keys are required.
//
// Pure (no DB). Usage: pnpm --filter @nomik/platform run test:locale-prefs

import assert from 'node:assert/strict';
import { validateLocalePrefs } from '../dist/index.js';

let n = 0;
const ok = (msg) => { n++; console.log(`  ✓ ${msg}`); };

// 1 — valid triple, currency normalized to upper-case
{
  const r = validateLocalePrefs({ locale: 'de-DE', timezone: 'Europe/Berlin', currency: 'eur' });
  assert.equal(r.ok, true, 'valid triple should pass');
  assert.deepEqual(r.value, { locale: 'de-DE', timezone: 'Europe/Berlin', currency: 'EUR' }, 'currency upper-cased');
  ok('accepts a valid triple and upper-cases the currency');
}

// 2 — malformed locale
{
  const r = validateLocalePrefs({ locale: 'not valid!!', timezone: 'UTC', currency: 'USD' });
  assert.equal(r.ok, false, 'malformed locale should fail');
  assert.ok(r.errors.some((e) => e.field === 'locale'), 'error names the locale field');
  ok('rejects a malformed BCP-47 locale');
}

// 3 — unknown timezone
{
  const r = validateLocalePrefs({ locale: 'en-US', timezone: 'Mars/Phobos', currency: 'USD' });
  assert.equal(r.ok, false, 'unknown timezone should fail');
  assert.ok(r.errors.some((e) => e.field === 'timezone'), 'error names the timezone field');
  ok('rejects an unknown IANA timezone');
}

// 4 — bad currency (2 letters, and a well-formed but non-ISO code)
{
  assert.equal(validateLocalePrefs({ locale: 'en-US', timezone: 'UTC', currency: 'ZZ' }).ok, false, '2-letter currency fails');
  assert.equal(validateLocalePrefs({ locale: 'en-US', timezone: 'UTC', currency: 'ZZZ' }).ok, false, 'non-ISO 3-letter fails');
  ok('rejects a non-ISO-4217 / malformed currency');
}

// 5 — structural guards
{
  assert.equal(validateLocalePrefs({ locale: 'en-US', timezone: 'UTC', currency: 'USD', extra: 1 }).ok, false, 'unknown key fails');
  assert.equal(validateLocalePrefs({ locale: 'en-US', timezone: 'UTC' }).ok, false, 'missing currency fails');
  assert.equal(validateLocalePrefs(null).ok, false, 'null fails');
  assert.equal(validateLocalePrefs('en-US').ok, false, 'non-object fails');
  ok('rejects unknown keys, missing keys, and non-objects');
}

console.log(`\nlocale-prefs validator: ${n} assertions passed`);
