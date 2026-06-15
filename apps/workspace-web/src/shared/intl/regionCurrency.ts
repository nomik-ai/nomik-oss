// Smart default for the viewer's WORKING currency (D-LOC-4b) — Intl has no locale→currency map,
// so this small curated table seeds the default from the browser locale's region. The user can
// always override it in settings; an unknown region falls back to SYSTEM_DEFAULT_CURRENCY (USD).
// This only ever picks a DEFAULT for new records — it never converts or re-labels a stored amount.

import { SYSTEM_DEFAULT_CURRENCY } from './types'

// Region (ISO-3166-1 alpha-2) → ISO-4217. Eurozone members map to EUR; the rest are the major
// economies. Intentionally curated (not exhaustive) — a missing region falls back to USD.
const REGION_CURRENCY: Readonly<Record<string, string>> = {
  // Eurozone
  AT: 'EUR', BE: 'EUR', HR: 'EUR', CY: 'EUR', EE: 'EUR', FI: 'EUR', FR: 'EUR', DE: 'EUR',
  GR: 'EUR', IE: 'EUR', IT: 'EUR', LV: 'EUR', LT: 'EUR', LU: 'EUR', MT: 'EUR', NL: 'EUR',
  PT: 'EUR', SK: 'EUR', SI: 'EUR', ES: 'EUR',
  // Rest of the world
  US: 'USD', GB: 'GBP', JP: 'JPY', CN: 'CNY', IN: 'INR', CA: 'CAD', AU: 'AUD', NZ: 'NZD',
  CH: 'CHF', SE: 'SEK', NO: 'NOK', DK: 'DKK', PL: 'PLN', CZ: 'CZK', HU: 'HUF', RO: 'RON',
  BR: 'BRL', MX: 'MXN', AR: 'ARS', CL: 'CLP', CO: 'COP', PE: 'PEN',
  ZA: 'ZAR', NG: 'NGN', EG: 'EGP', KE: 'KES',
  KR: 'KRW', SG: 'SGD', HK: 'HKD', TW: 'TWD', TH: 'THB', ID: 'IDR', MY: 'MYR', PH: 'PHP', VN: 'VND',
  AE: 'AED', SA: 'SAR', IL: 'ILS', TR: 'TRY', RU: 'RUB',
}

/** Derive a sensible default working currency from a BCP-47 locale tag, via the region's likely
 *  subtags (e.g. 'de' → maximize → 'de-Latn-DE' → 'DE' → 'EUR'). Falls back to USD. */
export function currencyForLocale(locale: string): string {
  try {
    const region = new Intl.Locale(locale).maximize().region
    return (region && REGION_CURRENCY[region]) || SYSTEM_DEFAULT_CURRENCY
  } catch {
    return SYSTEM_DEFAULT_CURRENCY
  }
}
