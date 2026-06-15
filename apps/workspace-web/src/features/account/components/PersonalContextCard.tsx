import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert, AlertDescription, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input, Label, LoadingState, SimpleSelect, Spinner, StatusChip } from '@nomik/ui'
import { meApi, type ContextPrefs } from '../api/meApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'

const DEFAULT_PREFS: ContextPrefs = {
  detail: 'medium',
  altitude: 'squad',
  modality: 'summary',
  quietHours: null,
  focusWindows: [],
  personalDefault: true,
}

// D45 personal default context — carried into new workspaces as the
// starting point; each workspace can override.
export function PersonalContextCard() {
  const qc = useQueryClient()
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['me', 'context-default'],
    queryFn: meApi.getContextDefault,
  })

  const [draft, setDraft] = useState<ContextPrefs>(DEFAULT_PREFS)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  // Any manual edit clears the "Saved" receipt so it never lingers stale over a
  // now-dirty draft (mirrors the AutonomyPage saved/dirty idiom). The data-load
  // effect below uses setDraft directly, so a post-save refetch won't clear it.
  const update = (fn: (d: ContextPrefs) => ContextPrefs) => { setDraft(fn); setSaved(false) }

  useEffect(() => {
    if (data) setDraft({ ...DEFAULT_PREFS, ...data, personalDefault: true })
  }, [data])

  const save = useMutation({
    mutationFn: () => meApi.putContextDefault(draft),
    onSuccess: () => { setSaveError(null); setSaved(true); qc.invalidateQueries({ queryKey: ['me', 'context-default'] }) },
    meta: { silentError: true },
    onError: (err) => setSaveError(extractApiErrorMessage(err)),
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>Personal default context</CardTitle>
        <CardDescription>
          D45 — carried into new workspaces as the starting point. Each workspace can override.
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
            <PreferenceSelect
              label="Detail level"
              hint="How much context you want in your digests + nudges."
              value={draft.detail}
              options={[['low', 'low — just the headline'], ['medium', 'medium — headline + why'], ['high', 'high — full trace']]}
              onChange={(v) => update((d) => ({ ...d, detail: v as ContextPrefs['detail'] }))}
            />
            <PreferenceSelect
              label="Altitude"
              hint="How wide a view you want by default."
              value={draft.altitude}
              options={[['self', 'self — just my work'], ['squad', 'squad — my squad'], ['org', 'org — whole company']]}
              onChange={(v) => update((d) => ({ ...d, altitude: v as ContextPrefs['altitude'] }))}
            />
            <PreferenceSelect
              label="Modality"
              hint="How notifications land."
              value={draft.modality}
              options={[['summary', 'summary — rolled up'], ['inline', 'inline — in chat'], ['digest', 'digest — scheduled rollup']]}
              onChange={(v) => update((d) => ({ ...d, modality: v as ContextPrefs['modality'] }))}
            />
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <Label htmlFor="quiet-from">Quiet hours (from)</Label>
                <Input
                  id="quiet-from"
                  type="time"
                  value={draft.quietHours?.from ?? ''}
                  onChange={(e) => {
                    const v = e.target.value
                    update((d) => ({
                      ...d,
                      quietHours: v ? { from: v, to: d.quietHours?.to ?? '07:00' } : null,
                    }))
                  }}
                />
              </Field>
              <Field>
                <Label htmlFor="quiet-to">Quiet hours (to)</Label>
                <Input
                  id="quiet-to"
                  type="time"
                  value={draft.quietHours?.to ?? ''}
                  onChange={(e) => {
                    const v = e.target.value
                    update((d) => ({
                      ...d,
                      quietHours: v ? { from: d.quietHours?.from ?? '22:00', to: v } : null,
                    }))
                  }}
                />
              </Field>
            </div>
            <div className="flex items-center justify-end gap-3">
              {saved && <StatusChip status="ok" label="Saved" />}
              <Button variant="default" onClick={() => save.mutate()} disabled={save.isPending}>
                {save.isPending && <Spinner size="sm" className="mr-2" />}
                Save personal default
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}

// Thin wrapper around SimpleSelect that adds a label + hint to the field.
function PreferenceSelect({
  label, hint, value, options, onChange,
}: {
  label: string
  hint: string
  value: string
  options: Array<[string, string]>
  onChange: (v: string) => void
}) {
  return (
    <Field>
      <Label>{label}</Label>
      <SimpleSelect
        value={value}
        onValueChange={onChange}
        options={options.map(([v, l]) => ({ value: v, label: l }))}
        aria-label={label}
      />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </Field>
  )
}
