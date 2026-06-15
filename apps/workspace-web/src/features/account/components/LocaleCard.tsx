import { useEffect, useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert, AlertDescription, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Label, LoadingState, SimpleSelect, Spinner, StatusChip } from '@nomik/ui'
import { meApi, type LocalePrefs } from '../api/meApi'
import { detectBrowserPrefs } from '@/shared/intl'
import { extractApiErrorMessage } from '@/shared/api/extractError'

// A curated set of common UI locales (native-named). The viewer's current/detected locale is
// prepended if it isn't already in the list, so the select always shows the active value.
const LOCALE_OPTIONS: ReadonlyArray<[string, string]> = [
  ['en-US', 'English (United States)'],
  ['en-GB', 'English (United Kingdom)'],
  ['de-DE', 'Deutsch (Deutschland)'],
  ['fr-FR', 'Français (France)'],
  ['es-ES', 'Español (España)'],
  ['it-IT', 'Italiano (Italia)'],
  ['pt-BR', 'Português (Brasil)'],
  ['nl-NL', 'Nederlands (Nederland)'],
  ['sv-SE', 'Svenska (Sverige)'],
  ['pl-PL', 'Polski (Polska)'],
  ['tr-TR', 'Türkçe (Türkiye)'],
  ['ru-RU', 'Русский (Россия)'],
  ['ar-SA', 'العربية'],
  ['hi-IN', 'हिन्दी (भारत)'],
  ['ja-JP', '日本語 (日本)'],
  ['ko-KR', '한국어 (대한민국)'],
  ['zh-CN', '中文 (简体)'],
]

// Zero-dep enumeration of IANA zones + ISO-4217 codes from the platform's own CLDR data.
const intlValues = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
const ALL_TIMEZONES: string[] = intlValues ? intlValues('timeZone') : ['UTC']
const ALL_CURRENCIES: string[] = intlValues ? intlValues('currency') : ['USD', 'EUR', 'GBP', 'JPY']

function withValue(options: string[], value: string): string[] {
  return options.includes(value) ? options : [value, ...options]
}

// D-LOC-3 personal locale preference — language/region (date + number format), timezone (how
// timestamps render), and the default WORKING currency (pre-fills new records; never converts).
export function LocaleCard() {
  const qc = useQueryClient()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['me', 'locale'],
    queryFn: meApi.getLocale,
  })

  const [draft, setDraft] = useState<LocalePrefs>(detectBrowserPrefs)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  // A saved preference (or, while loading, the browser default) seeds the draft. Manual edits clear
  // the "Saved" receipt.
  useEffect(() => {
    if (data) setDraft(data)
  }, [data])
  const update = (patch: Partial<LocalePrefs>) => {
    setDraft((d) => ({ ...d, ...patch }))
    setSaved(false)
  }

  const localeOptions = useMemo(
    () => {
      const base = LOCALE_OPTIONS.some(([v]) => v === draft.locale)
        ? LOCALE_OPTIONS
        : ([[draft.locale, draft.locale], ...LOCALE_OPTIONS] as ReadonlyArray<[string, string]>)
      return base.map(([value, label]) => ({ value, label }))
    },
    [draft.locale]
  )
  const tzOptions = useMemo(() => withValue(ALL_TIMEZONES, draft.timezone).map((v) => ({ value: v, label: v.replace(/_/g, ' ') })), [draft.timezone])
  const currencyOptions = useMemo(() => withValue(ALL_CURRENCIES, draft.currency).map((v) => ({ value: v, label: v })), [draft.currency])

  const save = useMutation({
    mutationFn: () => meApi.putLocale(draft),
    // Refresh the app-wide LocaleProvider query so every surface re-formats immediately.
    onSuccess: () => { setSaveError(null); setSaved(true); qc.invalidateQueries({ queryKey: ['me', 'locale'] }) },
    meta: { silentError: true },
    onError: (err) => setSaveError(extractApiErrorMessage(err)),
  })

  // A live preview rendered against the DRAFT (not the active preference) so the user sees the
  // effect before saving — formatted directly via Intl, since the bound formatters track the
  // saved value, not the draft.
  const preview = useMemo(() => {
    try {
      return {
        money: new Intl.NumberFormat(draft.locale, { style: 'currency', currency: draft.currency }).format(1234.5),
        number: new Intl.NumberFormat(draft.locale).format(1234567.89),
        date: new Intl.DateTimeFormat(draft.locale, { dateStyle: 'medium', timeZone: draft.timezone }).format(new Date()),
      }
    } catch {
      return { money: '', number: '', date: '' }
    }
  }, [draft])

  return (
    <Card>
      <CardHeader>
        <CardTitle>Language &amp; region</CardTitle>
        <CardDescription>
          How dates, times, and numbers are formatted for you. Your working currency pre-fills new
          records — it never converts amounts that are already stored in another currency.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading && <LoadingState label="Loading preferences…" block />}
        {isError && (
          <Alert variant="destructive">
            <AlertDescription>{extractApiErrorMessage(error)}</AlertDescription>
          </Alert>
        )}
        {!isLoading && !isError && (
          <>
            {saveError && <Alert variant="destructive"><AlertDescription>{saveError}</AlertDescription></Alert>}
            <Field>
              <Label>Language &amp; region</Label>
              <SimpleSelect value={draft.locale} onValueChange={(v) => update({ locale: v })} options={localeOptions} aria-label="Language and region" />
              <p className="text-xs text-muted-foreground">Sets date order, number grouping, and currency symbol placement.</p>
            </Field>
            <Field>
              <Label>Time zone</Label>
              <SimpleSelect value={draft.timezone} onValueChange={(v) => update({ timezone: v })} options={tzOptions} aria-label="Time zone" />
              <p className="text-xs text-muted-foreground">Timestamps are shown in this zone.</p>
            </Field>
            <Field>
              <Label>Working currency</Label>
              <SimpleSelect value={draft.currency} onValueChange={(v) => update({ currency: v })} options={currencyOptions} aria-label="Working currency" />
              <p className="text-xs text-muted-foreground">Pre-fills the currency on records you create. Does not convert existing amounts.</p>
            </Field>
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
              <span className="text-muted-foreground">Preview: </span>
              <span className="font-medium tabular-nums">{preview.money}</span>
              <span className="text-muted-foreground"> · </span>
              <span className="font-medium tabular-nums">{preview.number}</span>
              <span className="text-muted-foreground"> · </span>
              <span className="font-medium">{preview.date}</span>
            </div>
            <div className="flex items-center justify-end gap-3">
              {saved && <StatusChip status="ok" label="Saved" />}
              <Button variant="default" onClick={() => save.mutate()} disabled={save.isPending}>
                {save.isPending && <Spinner size="sm" className="mr-2" />}
                Save preferences
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
