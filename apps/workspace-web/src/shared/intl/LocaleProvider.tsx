// The locale context — docs/specs/LOCALIZATION-CURRENCY-DATE.md §3.3.
//
// Seeds SYNCHRONOUSLY from the browser (Intl.DateTimeFormat().resolvedOptions()) so the first
// paint already formats correctly — no loading flash — then reconciles to the user's saved
// preference once the /v1/me/locale query resolves. Personal-only (D-LOC-3).

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { meApi } from '@/features/account/api/meApi'
import type { LocalePrefs } from './types'
import { currencyForLocale } from './regionCurrency'
import { setActiveRecordsLocale } from '@/shared/records-view/activeLocale'

/** Resolve the browser's locale + timezone + a region-derived working currency. */
export function detectBrowserPrefs(): LocalePrefs {
  try {
    const r = new Intl.DateTimeFormat().resolvedOptions()
    return { locale: r.locale, timezone: r.timeZone || 'UTC', currency: currencyForLocale(r.locale) }
  } catch {
    return { locale: 'en-US', timezone: 'UTC', currency: 'USD' }
  }
}

const LocaleContext = createContext<LocalePrefs>(detectBrowserPrefs())

export function LocaleProvider({ children }: { children: ReactNode }) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  // Detected once per mount — the synchronous default that prevents a first-paint flash.
  const browser = useMemo(() => detectBrowserPrefs(), [])

  const { data } = useQuery({
    queryKey: ['me', 'locale'],
    queryFn: meApi.getLocale,
    enabled: isAuthenticated,
    staleTime: 5 * 60_000,
  })

  // Saved prefs win; otherwise the synchronously-detected browser prefs. `data` is null when the
  // user has no explicit preference (then the detected triple stands as their working default).
  const value = useMemo<LocalePrefs>(() => ({ ...browser, ...(data ?? {}) }), [browser, data])

  // Keep the PURE records formatters (shared/records-view/fieldFormat) in sync — they read a module-level
  // active locale instead of threading a FormatContext through every column-cell closure.
  useEffect(() => {
    setActiveRecordsLocale({ locale: value.locale, timezone: value.timezone })
  }, [value.locale, value.timezone])

  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
}

/** The resolved locale preference for the current viewer. */
export function useLocalePrefs(): LocalePrefs {
  return useContext(LocaleContext)
}
