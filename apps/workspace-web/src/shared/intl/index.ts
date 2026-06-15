// Localization layer — docs/specs/LOCALIZATION-CURRENCY-DATE.md. Native Intl, zero deps.
export type { LocalePrefs, FormatContext } from './types'
export { SYSTEM_DEFAULT_CURRENCY } from './types'
export {
  EMPTY,
  formatCurrencyMinor,
  formatNumber,
  formatPercent,
  formatDateOnly,
  formatInstant,
  formatRelative,
} from './format'
export { currencyForLocale } from './regionCurrency'
export { LocaleProvider, useLocalePrefs, detectBrowserPrefs } from './LocaleProvider'
export { useFormatters, type Formatters } from './useFormatters'
