// The viewer's active locale/timezone for the PURE records formatters (fieldFormat.ts).
//
// fieldFormat is shared by many non-React call sites — every column-cell closure built by fieldCell.ts,
// plus the CRM/Finance/Support `formatCell` re-exports — where threading a FormatContext through every
// builder signature is impractical (and would collide heavily with the records column system). A
// process-wide active locale, set once by LocaleProvider, lets those pure formatters render in the
// chosen locale + timezone without restructuring the column pipeline.
//
// Defaults to en-US / UTC so first-paint, server, and test output are deterministic (the records
// test truth-table runs against this default). See docs/specs/LOCALIZATION-CURRENCY-DATE.md §3.2.

import type { FormatContext } from '@/shared/intl/types'

let active: FormatContext = { locale: 'en-US', timezone: 'UTC' }

/** Set by LocaleProvider when the resolved locale preference changes. */
export function setActiveRecordsLocale(ctx: FormatContext): void {
  active = ctx
}

/** The current viewer locale/timezone the pure records formatters render in. */
export function getActiveRecordsLocale(): FormatContext {
  return active
}
