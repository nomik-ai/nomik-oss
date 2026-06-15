// The React binding — docs/specs/LOCALIZATION-CURRENCY-DATE.md §3.3.
//
// Returns formatters bound to the current viewer's locale + timezone, so components call
// `fmt.currencyMinor(minor, code)` / `fmt.dateOnly(iso)` / `fmt.instant(iso)` / `fmt.relative(iso)`
// with no FormatContext threading. The pure functions in ./format stay directly unit-testable.

import { useMemo } from 'react'
import { useLocalePrefs } from './LocaleProvider'
import { SYSTEM_DEFAULT_CURRENCY, type FormatContext } from './types'
import {
  formatCurrencyMinor,
  formatInstant,
  formatNumber,
  formatPercent,
  formatDateOnly,
  formatRelative,
} from './format'

export interface Formatters {
  /** The raw context (locale + timezone) for any direct ./format call a component needs. */
  ctx: FormatContext
  /** Minor units in a known currency. Defaults to the system fallback for legacy unlabeled amounts. */
  currencyMinor: (minor: number, currency?: string) => string
  number: (n: number, opts?: Intl.NumberFormatOptions) => string
  percent: (n: number) => string
  /** Calendar date ('YYYY-MM-DD') — localized order, no timezone shift. */
  dateOnly: (iso: string, opts?: Intl.DateTimeFormatOptions) => string
  /** An instant — rendered in the viewer's timezone. */
  instant: (value: string | number | Date, opts?: Intl.DateTimeFormatOptions) => string
  /** Relative time vs now ("3 days ago"). */
  relative: (value: string | number | Date) => string
}

export function useFormatters(): Formatters {
  const { locale, timezone } = useLocalePrefs()
  return useMemo<Formatters>(() => {
    const ctx: FormatContext = { locale, timezone }
    return {
      ctx,
      currencyMinor: (minor, currency = SYSTEM_DEFAULT_CURRENCY) => formatCurrencyMinor(minor, currency, ctx),
      number: (n, opts) => formatNumber(n, ctx, opts),
      percent: (n) => formatPercent(n, ctx),
      dateOnly: (iso, opts) => formatDateOnly(iso, ctx, opts),
      instant: (value, opts) => formatInstant(value, ctx, opts),
      relative: (value) => formatRelative(value, new Date(), ctx),
    }
  }, [locale, timezone])
}
