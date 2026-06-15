// Localization types — docs/specs/LOCALIZATION-CURRENCY-DATE.md.
//
// Format-only localization. Three cleanly-separated concepts, none of which ever converts a value:
//   • locale + timezone (viewer preference) — shape HOW numbers/dates/times render.
//   • stored currency (a property of the data) — read from storage, displayed as-is.
//   • working currency (viewer preference) — pre-fills NEW records, then stored. NEVER a display transform.

/** The persisted personal preference (mirrors @nomik/platform LocalePrefs; kept local so the FE
 *  doesn't pull the whole platform package — same convention as ContextPrefs in meApi). */
export interface LocalePrefs {
  locale: string // BCP-47, e.g. 'en-US', 'de-DE'
  timezone: string // IANA, e.g. 'Europe/Berlin', 'UTC'
  currency: string // ISO-4217 — the viewer's DEFAULT WORKING currency (pre-fills new records only)
}

/** Everything the PURE formatters need — fully testable, no globals. Carries NO currency: a money
 *  formatter ALWAYS receives the amount's currency explicitly from the caller (the stored code, or
 *  SYSTEM_DEFAULT_CURRENCY for a legacy unlabeled amount). The viewer's locale never changes currency. */
export interface FormatContext {
  locale: string
  timezone: string
}

/** The currency a legacy amount with NO stored code is shown in — the value it has always implicitly
 *  been. A fixed constant, identical for every viewer (no per-viewer re-labeling, no conversion). */
export const SYSTEM_DEFAULT_CURRENCY = 'USD'
