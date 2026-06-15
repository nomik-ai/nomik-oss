// 🟡 INFRASTRUCTURE — shared money-extraction helpers for connector
// classifyAmount implementations (mandate metering).
//
// A connector's classifyAmount turns ONE outbound-payment request into
// {amount, payee?, currency?} so the dispatcher can meter it against a signed
// mandate. The cardinal rule is CONSERVATIVE-BY-DEFAULT: when anything about the
// shape or units is uncertain, return null — the call then HOLDS for approval
// rather than risk metering the wrong amount. The one unforgivable bug is
// UNDER-metering (counting less than the real spend), so every helper errs high:
//   • unknown currency precision → assume 2 decimals (the common case);
//   • sub-unit remainders → round UP (never truncate down).
//
// Amounts are normalised to MAJOR units (e.g. 12.55, not 1255) capped to the
// ledger's numeric(14,2) range; values outside it return null (hold).

const MAX_MAJOR = 1e12; // ~ numeric(14,2) headroom; beyond this we hold, not meter

// ISO-4217 minor-unit exponents that are NOT 2. Source: Stripe currencies doc +
// ISO 4217. Anything not listed = 2 decimals.
const ZERO_DECIMAL = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** Minor-unit decimal places for an ISO currency (default 2 — the safe common case). */
export function minorUnitDecimals(currency?: string): number {
  const c = (currency ?? '').toUpperCase();
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
}

/** A MAJOR-unit amount already expressed as a decimal (string or number) — e.g.
 *  Wise/Revolut/Mercury. Rejects non-positive, sub-cent precision, and
 *  out-of-range values (→ null = hold). Returns a clean 2dp major value. */
export function fromMajor(raw: unknown): number | null {
  const amt = typeof raw === 'string' ? parseFloat(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(amt) || amt <= 0) return null;
  const cents = Math.round(amt * 100);
  // Reject >2dp (a major amount with sub-cent precision is malformed for our ledger).
  if (Math.abs(amt - cents / 100) > 1e-9) return null;
  const major = cents / 100;
  if (major > MAX_MAJOR) return null;
  return major;
}

/** A MINOR-unit amount as an integer (e.g. Stripe/Brex/Ramp cents) + its
 *  currency, converted to MAJOR units using the currency's real precision. The
 *  currency is LOAD-BEARING: a zero-decimal currency (JPY) is already major, so
 *  dividing by 100 would under-meter 100×. Unknown sub-unit remainders round UP
 *  (never under-count). Non-integer / non-positive / out-of-range → null. */
export function fromMinor(raw: unknown, currency?: string): number | null {
  const minor = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isInteger(minor) || minor <= 0) return null;
  const decimals = minorUnitDecimals(currency);
  const major = minor / 10 ** decimals;
  // Normalise to 2dp for the ledger, rounding UP so we never meter less than the
  // real spend (matters only for 3-decimal currencies, e.g. BHD 1.234 → 1.24).
  const major2 = Math.ceil(major * 100) / 100;
  if (major2 > MAX_MAJOR) return null;
  return major2;
}

/** A trimmed string field or undefined (payee / currency normalisation). */
export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export type Money = { amount: number; payee?: string; currency?: string };

/** Assemble a Money result from already-extracted parts, or null if no positive
 *  amount survived the guards. Keeps every classifier's tail uniform. */
export function money(amount: number | null, payee?: string, currency?: string): Money | null {
  if (amount == null) return null;
  return { amount, ...(payee ? { payee } : {}), ...(currency ? { currency } : {}) };
}
