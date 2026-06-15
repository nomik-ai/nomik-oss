// Shared shape for a principal's locale preference (docs/specs/LOCALIZATION-CURRENCY-DATE.md).
//
// Single source of truth consumed by accounts-api (identity.principals.locale_prefs).
// Format-only localization: `locale` + `timezone` shape HOW numbers/dates/times render for
// the viewer; `currency` is the viewer's DEFAULT WORKING currency — it pre-fills NEW records
// at write time (then the value is stored on the record) and is NEVER used to convert or
// re-label a stored amount. No FX. Personal-only (D-LOC-3): no per-workspace override.
//
// All three validators are zero-dependency, derived from the platform's own Intl/CLDR data:
//   locale   — Intl.getCanonicalLocales throws RangeError on a malformed BCP-47 tag
//   timezone — new Intl.DateTimeFormat({ timeZone }) throws RangeError on an unknown IANA zone
//   currency — membership in Intl.supportedValuesOf('currency') (ISO-4217)

export interface LocalePrefs {
  locale: string; // BCP-47, e.g. 'en-US', 'de-DE'
  timezone: string; // IANA, e.g. 'Europe/Berlin', 'UTC'
  currency: string; // ISO-4217, e.g. 'USD' (upper-cased on store)
}

export interface ValidationError {
  field: string;
  message: string;
  code: string;
  value?: unknown;
}

export type ValidationResult =
  | { ok: true; value: LocalePrefs }
  | { ok: false; errors: ValidationError[] };

const ALLOWED_KEYS: ReadonlySet<string> = new Set(['locale', 'timezone', 'currency']);

// Typed access to ES2022 Intl.supportedValuesOf without an `any` cast (the platform's
// tsconfig lib may predate the type). Empty set ⇒ runtime lacks it ⇒ fall back to the
// ISO-4217 shape check (3 ASCII letters) so validation degrades gracefully, never crashes.
const supportedValuesOf = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
let currencySet: Set<string> | null = null;
function isIso4217(code: string): boolean {
  if (!/^[A-Za-z]{3}$/.test(code)) return false;
  if (!supportedValuesOf) return true; // runtime can't enumerate — accept well-formed codes
  if (!currencySet) currencySet = new Set(supportedValuesOf('currency'));
  return currencySet.has(code.toUpperCase());
}

function isCanonicalLocale(tag: string): boolean {
  try {
    return Intl.getCanonicalLocales(tag).length > 0;
  } catch {
    return false;
  }
}

function isIanaTimezone(tz: string): boolean {
  try {
    // The authoritative test is whether the platform's CLDR accepts it for rendering.
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Validate + normalize a locale-prefs payload. Unlike context-prefs, all three keys are
// REQUIRED (a partial locale preference is meaningless — the client always sends the full
// triple). Unknown keys are rejected. Currency is upper-cased on the way out.
export function validateLocalePrefs(input: unknown): ValidationResult {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: [{ field: '', message: 'must be a JSON object', code: 'INVALID_VALUE', value: input }] };
  }
  const errors: ValidationError[] = [];
  const raw = input as Record<string, unknown>;

  for (const k of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(k)) {
      errors.push({ field: k, message: `unknown field '${k}'`, code: 'UNKNOWN_FIELD' });
    }
  }

  if (typeof raw.locale !== 'string' || !isCanonicalLocale(raw.locale)) {
    errors.push({ field: 'locale', message: 'locale must be a valid BCP-47 tag (e.g. en-US)', code: 'INVALID_VALUE', value: raw.locale });
  }
  if (typeof raw.timezone !== 'string' || !isIanaTimezone(raw.timezone)) {
    errors.push({ field: 'timezone', message: 'timezone must be a valid IANA zone (e.g. Europe/Berlin)', code: 'INVALID_VALUE', value: raw.timezone });
  }
  if (typeof raw.currency !== 'string' || !isIso4217(raw.currency)) {
    errors.push({ field: 'currency', message: 'currency must be an ISO-4217 code (e.g. USD)', code: 'INVALID_VALUE', value: raw.currency });
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      locale: raw.locale as string,
      timezone: raw.timezone as string,
      currency: (raw.currency as string).toUpperCase(),
    },
  };
}
