// 🟢 DOMAIN LAYER — INVOICING ENGINE: money math on integer minor units (INVOICING-ENGINE-SPEC §16).
//
// All amounts are integer MINOR units (cents for EUR/USD; whole units for zero-decimal currencies like
// JPY). Never floats — float money is wrong money. P0 needs only leaf arithmetic (a line's amount, its
// tax). Discount allocation across lines + multi-line tax distribution land in P1 on **dinero.js v2**
// (`allocate()` + the 8 rounding strategies) — deliberately deferred: pulling a money lib for one
// multiply would be over-engineering. The rounding mode here is half-away-from-zero, the invoice default.

/** Round to the nearest integer, half AWAY from zero (symmetric; matches the invoice rounding default).
 *  JS `Math.round` rounds half toward +∞ (−0.5 → 0), which is asymmetric for credits/negatives. */
export function roundHalfAwayFromZero(n: number): number {
  return Math.sign(n) * Math.round(Math.abs(n));
}

/** A line's amount in minor units = unit price (minor units) × quantity, rounded to the minor unit.
 *  Quantity may be fractional (e.g. 1.5 hours), so the product is rounded once, here. */
export function lineAmountMinor(unitPriceMinor: number, quantity: number): number {
  return roundHalfAwayFromZero(unitPriceMinor * quantity);
}

/** A line's tax in minor units = amount × rate%, rounded to the minor unit (line-level rounding —
 *  the EN-16931 default; total-level rounding is a per-jurisdiction option for the P1 TaxProvider). */
export function taxAmountMinor(amountMinor: number, taxRatePercent: number): number {
  return roundHalfAwayFromZero((amountMinor * taxRatePercent) / 100);
}
