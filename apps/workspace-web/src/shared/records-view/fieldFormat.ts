// next-UX records-plane — the field-type formatter: one canonical read string for every records
// SemanticFieldType (RECORDS-PLANE-SPEC §3.1). Promoted to src/shared so it's the SINGLE formatter the
// whole app shares: the Records browser cells (features/records) AND the CRM/Finance/Support suite
// modules (their `formatCell` re-exports `formatFieldValue`).
//
// LOCALIZATION (docs/specs/LOCALIZATION-CURRENCY-DATE.md): money/number/date render in the VIEWER's
// locale + timezone, read from a process-wide active locale (./activeLocale, set by LocaleProvider) so
// every cell-closure formats correctly without threading a FormatContext through the column system.
// Currency uses the row's OWN code (rowCurrency) with the Intl-derived minor-unit divisor (JPY 0 / BHD 3);
// date-only is UTC-pinned (no day shift), datetime renders as an instant in the viewer's zone (D-LOC-2).
// Defaults to en-US/UTC (the activeLocale default) keep the test truth-table deterministic.
import type { SemanticFieldType, FieldDef, RecordListRow } from './types'
import { formatCurrencyMinor, formatNumber, formatPercent, formatDateOnly, formatInstant } from '@/shared/intl/format'
import { getActiveRecordsLocale } from './activeLocale'
export type { SemanticFieldType, FieldDef, RecordListRow }

/** The placeholder for an absent value. `false` and `0` are REAL values (a checkbox / a number), so the
 *  test is `=== '' / null / undefined`, never falsy. */
export const EMPTY = '—'

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === ''
const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)

/** Number-family field types render right-aligned + numeric. */
export function isNumericType(type: SemanticFieldType): boolean {
  return type === 'number' || type === 'currency' || type === 'percent' || type === 'rating' || type === 'duration'
}

/** A `url`-typed value is safe to render as a clickable `<a href>` ONLY if its scheme is in the
 *  allowlist (http/https/mailto/tel) or it's a relative/anchor path. Records values are authored by
 *  agents and the Context-Genesis email sweep — i.e. untrusted — so a `javascript:`/`data:`/`vbscript:`
 *  value must NEVER become a clickable link (stored XSS in the authenticated app origin). Mirrors the
 *  markdown href sanitizer in ChatMarkdown.tsx. A non-allowlisted scheme (the `^` anchor) is rejected. */
export function isSafeHref(value: string): boolean {
  const t = value.trim()
  return /^(https?:|mailto:|tel:|#|\/)/i.test(t)
}

/** 'YYYY-MM-DD' → a localized calendar date in the viewer's locale, UTC-pinned so the day never shifts
 *  (D-LOC-2). en-US → 'Jun 13, 2026'; de-DE → '13.06.2026'. Unparseable input passes through. */
export function formatDate(iso: string): string {
  return formatDateOnly(iso, getActiveRecordsLocale())
}

/** An ISO datetime → a localized timestamp rendered in the viewer's timezone (D-LOC-2 — a datetime is an
 *  instant, so it honors the chosen tz rather than rendering the stored wall-clock). */
export function formatDateTime(iso: string): string {
  return formatInstant(iso, getActiveRecordsLocale())
}

/** Seconds → compact 'Hh Mm Ss', dropping zero leading units (0 → '0s'). */
export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return EMPTY
  const n = Math.floor(totalSeconds)
  const h = Math.floor(n / 3600)
  const m = Math.floor((n % 3600) / 60)
  const s = n % 60
  const parts: string[] = []
  if (h) parts.push(`${h}h`)
  if (m) parts.push(`${m}m`)
  if (s || parts.length === 0) parts.push(`${s}s`)
  return parts.join(' ')
}

/** The ISO-4217 code a money cell should format in: the row's OWN `currency` field value when the type
 *  carries one (invoices/estimates/credit notes are multi-currency — each row owns its currency), else
 *  undefined → the formatter's fallback. Pure; reads the conventional `currency` key off a values map. */
export function rowCurrency(values: Record<string, unknown> | null | undefined): string | undefined {
  const c = values?.currency
  return typeof c === 'string' && c.trim() ? c.trim().toUpperCase() : undefined
}

/** Canonical READ string for one value at a given field type. Empty → '—'. `opts.currency` formats a
 *  money value in that ISO code (the record's own currency) — without it, money falls back to USD. */
export function formatFieldValue(value: unknown, type: SemanticFieldType, opts?: { currency?: string }): string {
  if (isEmpty(value)) return EMPTY
  switch (type) {
    case 'currency': {
      const cents = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(cents)) return EMPTY
      // The amount's OWN currency (rowCurrency, from storage) → SYSTEM default (USD) when unset. The viewer's
      // locale shapes the number; the minor-unit divisor is derived from Intl (correct for JPY 0 / BHD 3).
      return formatCurrencyMinor(cents, opts?.currency || 'USD', getActiveRecordsLocale())
    }
    case 'number': {
      const n = typeof value === 'number' ? value : Number(value)
      return Number.isFinite(n) ? formatNumber(n, getActiveRecordsLocale()) : EMPTY
    }
    case 'percent': {
      const n = typeof value === 'number' ? value : Number(value)
      return Number.isFinite(n) ? formatPercent(n, getActiveRecordsLocale()) : EMPTY
    }
    case 'rating': {
      const n = typeof value === 'number' ? value : Number(value)
      return Number.isFinite(n) ? String(n) : EMPTY
    }
    case 'duration':
      return formatDuration(typeof value === 'number' ? value : Number(value))
    case 'checkbox':
      return value ? 'Yes' : 'No'
    case 'date':
      return formatDate(String(value))
    case 'datetime':
      return formatDateTime(String(value))
    case 'single_select':
      return cap(String(value))
    case 'multi_select':
      if (Array.isArray(value)) return value.length ? value.map((v) => cap(String(v))).join(', ') : EMPTY
      return cap(String(value))
    case 'json': {
      // Arbitrary structured value — compact JSON, never "[object Object]". Scalars read as-is.
      if (typeof value === 'object') { try { return JSON.stringify(value) } catch { return EMPTY } }
      return String(value)
    }
    case 'file': {
      // Attachment pointer — its identity is the filename, not the pointer object.
      const f = value as { filename?: unknown }
      return typeof f === 'object' && f !== null && typeof f.filename === 'string' ? f.filename : EMPTY
    }
    case 'text':
    case 'long_text':
    case 'email':
    case 'url':
    case 'phone':
    default:
      // Defensive: an object value on any other type must never read "[object Object]".
      if (typeof value === 'object') { try { return JSON.stringify(value) } catch { return EMPTY } }
      return String(value)
  }
}
