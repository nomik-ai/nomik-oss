// Invoice money helpers for the composer + list. Amounts cross the wire as integer MINOR units (the
// backend's `currency` field). P1 targets 2-decimal currencies (EUR/USD/GBP); zero-decimal (JPY) and full
// ISO precision arrive with the currency picker (the locked backend money lib is dinero.js v2). The
// preview math mirrors the server (services/workspaces-api domain/money.ts) — half-away-from-zero.

export function roundHalfAwayFromZero(n: number): number {
  return Math.sign(n) * Math.round(Math.abs(n))
}

/** Major units (e.g. 150.00) → minor units (15000). 2-decimal assumption for P1. */
export function toMinor(major: number): number {
  return roundHalfAwayFromZero(major * 100)
}

export function fromMinor(minor: number): number {
  return minor / 100
}

/** Locale-aware currency string from minor units (e.g. 15000 EUR → "€150.00"). The minor-unit divisor is
 *  derived from Intl per currency (correct for zero-decimal JPY and 3-decimal BHD), not a hardcoded /100.
 *  React surfaces should prefer `useFormatters().currencyMinor`; this stays for non-React callers. */
export function formatMoney(minor: number, currency = 'EUR', locale?: string): string {
  try {
    const nf = new Intl.NumberFormat(locale, { style: 'currency', currency })
    const decimals = nf.resolvedOptions().maximumFractionDigits ?? 2
    return nf.format(minor / 10 ** decimals)
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`
  }
}

/** A line's amount in minor units = unit price × quantity (rounded once) — mirrors the server. */
export function lineAmountMinor(unitPriceMinor: number, quantity: number): number {
  return roundHalfAwayFromZero(unitPriceMinor * quantity)
}

/** A line's tax in minor units = amount × rate% (rounded) — mirrors the server. */
export function taxAmountMinor(amountMinor: number, taxRatePercent: number): number {
  return roundHalfAwayFromZero((amountMinor * taxRatePercent) / 100)
}
