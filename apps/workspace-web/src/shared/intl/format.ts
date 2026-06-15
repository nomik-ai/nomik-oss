// The PURE locale-aware formatters — docs/specs/LOCALIZATION-CURRENCY-DATE.md §3.2.
// No React, no globals: every function takes a FormatContext, so the truth table is deterministic
// and unit-testable. Native Intl only (D-LOC-1) — covers currency for all ISO-4217 minor-unit
// profiles, dates/times in any IANA zone with automatic DST, numbers, percent, and relative time.
//
// Intl instance construction is expensive (~20× cost vs a cached instance), so every instance is
// memoized in a module-level Map keyed by [locale, options].

import type { FormatContext } from './types'

export const EMPTY = '—'

const numCache = new Map<string, Intl.NumberFormat>()
const dtCache = new Map<string, Intl.DateTimeFormat>()
const relCache = new Map<string, Intl.RelativeTimeFormat>()

function nf(locale: string, opts: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(opts)}`
  let f = numCache.get(key)
  if (!f) {
    f = new Intl.NumberFormat(locale, opts)
    numCache.set(key, f)
  }
  return f
}

function dtf(locale: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(opts)}`
  let f = dtCache.get(key)
  if (!f) {
    f = new Intl.DateTimeFormat(locale, opts)
    dtCache.set(key, f)
  }
  return f
}

function rtf(locale: string): Intl.RelativeTimeFormat {
  let f = relCache.get(locale)
  if (!f) {
    f = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
    relCache.set(locale, f)
  }
  return f
}

/** Minor units (e.g. cents) → localized currency string. The minor-unit divisor is derived from
 *  Intl itself (`maximumFractionDigits`: USD→2, JPY→0, BHD→3) — no hardcoded currency table, and
 *  correct for every ISO-4217 profile. The currency is ALWAYS supplied by the caller (the stored
 *  code) — never the viewer's; the locale shapes the number, never the currency. */
export function formatCurrencyMinor(minor: number, currency: string, ctx: FormatContext): string {
  if (!Number.isFinite(minor)) return EMPTY
  try {
    const f = nf(ctx.locale, { style: 'currency', currency })
    const decimals = f.resolvedOptions().maximumFractionDigits ?? 2
    return f.format(minor / 10 ** decimals)
  } catch {
    // Unknown/malformed currency code — degrade to a 2-decimal value + the raw code.
    return `${(minor / 100).toFixed(2)} ${currency}`
  }
}

/** A plain number, locale-grouped (1,234.56 / 1.234,56). */
export function formatNumber(n: number, ctx: FormatContext, opts?: Intl.NumberFormatOptions): string {
  if (!Number.isFinite(n)) return EMPTY
  return nf(ctx.locale, opts ?? {}).format(n)
}

/** A 0..100 percent value, locale-formatted (42 → "42%"). */
export function formatPercent(n: number, ctx: FormatContext): string {
  if (!Number.isFinite(n)) return EMPTY
  return nf(ctx.locale, { style: 'percent', maximumFractionDigits: 2 }).format(n / 100)
}

/** A date-ONLY value (calendar date, no time, no zone): 'YYYY-MM-DD' → localized order/separators.
 *  Pinned to UTC so the rendered day equals the stored day in EVERY viewer timezone — we localize
 *  the order, never shift the day (D-LOC-2; the records date off-by-one guard). */
export function formatDateOnly(
  iso: string,
  ctx: FormatContext,
  opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }
): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!m) return iso
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return dtf(ctx.locale, { ...opts, timeZone: 'UTC' }).format(d)
}

/** A datetime / timestamptz value (an INSTANT): rendered in the viewer's timezone, DST automatic
 *  (D-LOC-2). An unparseable string is returned verbatim. */
export function formatInstant(
  value: string | number | Date,
  ctx: FormatContext,
  opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }
): string {
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return typeof value === 'string' ? value : EMPTY
  return dtf(ctx.locale, { ...opts, timeZone: ctx.timezone }).format(d)
}

// Coarsest-first unit ladder for relative time. `second` is the floor (always matches).
const REL_STEPS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
  ['second', 1],
]

/** "3 days ago" / "in 2 hours" — picks the coarsest unit with magnitude ≥1 from the delta vs `now`. */
export function formatRelative(value: string | number | Date, now: Date, ctx: FormatContext): string {
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return EMPTY
  const deltaSec = Math.round((d.getTime() - now.getTime()) / 1000)
  const abs = Math.abs(deltaSec)
  for (const [unit, secs] of REL_STEPS) {
    if (abs >= secs || unit === 'second') {
      return rtf(ctx.locale).format(Math.round(deltaSec / secs), unit)
    }
  }
  return rtf(ctx.locale).format(0, 'second')
}
