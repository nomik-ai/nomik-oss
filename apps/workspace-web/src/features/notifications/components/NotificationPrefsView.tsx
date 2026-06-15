import { useCallback, useEffect, useState } from 'react'
import { Button, LoadingState, SimpleSelect, StateBanner, Switch } from '@nomik/ui'
import { toast } from 'sonner'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useNotificationPrefs, useSavePrefs } from '../hooks/useNotifications'
import { usePushNotifications } from '../hooks/usePushNotifications'
import { pushApi, type PushDeviceView } from '../api/pushApi'
import type { DeliveryChannel, NotificationClass, NotificationPrefs } from '../api/notificationsApi'

// next-UX P1 (frame 25) — the prefs half of the bell: per-class delivery, quiet
// hours, digest cadence. Writes the EXACT server shape (gaps/08 risk note: the
// DigestComposer reads these fields — no client-side re-modelling).

const CLASSES: Array<{ key: NotificationClass; label: string; hint: string }> = [
  { key: 'approval', label: 'Approvals', hint: 'an agent is waiting on your judgment' },
  { key: 'mention', label: 'Mentions', hint: 'someone @-mentioned you' },
  { key: 'threshold', label: 'Thresholds', hint: 'budget / quota lines crossed' },
  { key: 'routine', label: 'Routine', hint: 'everything else — browse, not buzz' },
]

const CHANNEL_OPTIONS = [
  { value: 'inapp', label: 'Inbox' },
  { value: 'push', label: 'Push' },
  { value: 'email', label: 'Email' },
  { value: 'none', label: 'Off' },
]

interface Draft {
  perClass: Partial<Record<NotificationClass, DeliveryChannel>>
  quietEnabled: boolean
  quietStart: string
  quietEnd: string
  digestDaily: boolean
}

function toDraft(p: NotificationPrefs): Draft {
  return {
    perClass: { ...p.perClass },
    quietEnabled: p.quietHours !== null,
    quietStart: p.quietHours?.start ?? '22:00',
    quietEnd: p.quietHours?.end ?? '08:00',
    digestDaily: p.digestCadence !== 'off',
  }
}

export function NotificationPrefsView() {
  const { data: prefs, isLoading, isError, error, refetch } = useNotificationPrefs()
  const save = useSavePrefs()
  const [draft, setDraft] = useState<Draft | null>(null)
  // Hydrate once per fetched prefs row; edits stay local until Save.
  useEffect(() => { if (prefs) setDraft(toDraft(prefs)) }, [prefs])

  // A failed initial fetch must NOT spin forever (isLoading clears but draft
  // stays null) — name the cause + offer a retry. A transient refetch error
  // with a draft already in hand keeps the form (don't nuke local edits).
  if (isError && !draft) {
    return (
      <StateBanner
        tone="error"
        title="Couldn’t load preferences"
        body={extractApiErrorMessage(error)}
        action={{ label: 'Retry', onClick: () => void refetch() }}
        className="m-4"
      />
    )
  }

  if (isLoading || !draft) {
    return <LoadingState label="Loading preferences…" block />
  }

  const submit = () => {
    save.mutate(
      {
        perClass: draft.perClass,
        channels: ['inapp'],
        quietHours: draft.quietEnabled
          ? { start: draft.quietStart, end: draft.quietEnd, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }
          : null,
        digestCadence: draft.digestDaily ? 'daily-8am' : 'off',
      },
      {
        onSuccess: () => toast.success('Notification preferences saved'),
        onError: (e) => toast.error('Could not save preferences', { description: (e as Error).message }),
      },
    )
  }

  return (
    <div className="space-y-4">
      <DevicePushSection />

      <div className="space-y-2">
        <p className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Per class</p>
        {CLASSES.map((c) => (
          <div key={c.key} className="flex items-center gap-3">
            <span className="min-w-0 flex-1">
              <span className="block text-sm">{c.label}</span>
              <span className="block truncate text-code-xs text-muted-foreground">{c.hint}</span>
            </span>
            <SimpleSelect
              value={draft.perClass[c.key] ?? 'inapp'}
              options={CHANNEL_OPTIONS}
              onValueChange={(v) => setDraft({ ...draft, perClass: { ...draft.perClass, [c.key]: v as DeliveryChannel } })}
              className="w-24"
            />
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span>
            <span className="block text-sm">Quiet hours</span>
            <span className="block text-code-xs text-muted-foreground">hold non-critical notifications overnight</span>
          </span>
          <Switch checked={draft.quietEnabled} onCheckedChange={(v) => setDraft({ ...draft, quietEnabled: v })} />
        </div>
        {draft.quietEnabled && (
          <div className="flex items-center gap-2">
            {/* eslint-disable-next-line no-restricted-syntax -- native time picker; @nomik/ui has no time input */}
            <input
              type="time" value={draft.quietStart}
              onChange={(e) => setDraft({ ...draft, quietStart: e.target.value })}
              className="h-8 rounded-md border bg-background px-2 text-sm"
            />
            <span className="text-code-xs text-muted-foreground">to</span>
            {/* eslint-disable-next-line no-restricted-syntax -- native time picker; @nomik/ui has no time input */}
            <input
              type="time" value={draft.quietEnd}
              onChange={(e) => setDraft({ ...draft, quietEnd: e.target.value })}
              className="h-8 rounded-md border bg-background px-2 text-sm"
            />
          </div>
        )}
      </div>

      <div className="flex items-center justify-between">
        <span>
          <span className="block text-sm">Daily digest</span>
          <span className="block text-code-xs text-muted-foreground">one summary in chat at 8am</span>
        </span>
        <Switch checked={draft.digestDaily} onCheckedChange={(v) => setDraft({ ...draft, digestDaily: v })} />
      </div>

      <Button size="sm" className="w-full" disabled={save.isPending} onClick={submit}>
        {save.isPending ? 'Saving…' : 'Save preferences'}
      </Button>
    </div>
  )
}

// Web Push enrollment for THIS browser/device (NOTIFICATION-ENGINE.md §2). Toggling
// it on requests OS permission + registers a PushManager subscription so this device
// receives notifications even when the tab is closed; toggling off prunes it.
function DevicePushSection() {
  const { state, subscribe, unsubscribe } = usePushNotifications()
  const [devices, setDevices] = useState<PushDeviceView[] | null>(null)

  const loadDevices = useCallback(() => {
    pushApi.list().then(setDevices).catch(() => setDevices([]))
  }, [])
  // Refresh the device list whenever this device's subscription state changes
  // (subscribe/unsubscribe add/remove a row), so the list stays truthful.
  useEffect(() => { loadDevices() }, [loadDevices, state])

  // Hide entirely when the platform can't do push or the server has no VAPID keys —
  // nothing actionable to show, and we don't want a dead toggle.
  if (state === 'unsupported' || state === 'unconfigured') return null

  const busy = state === 'loading' || state === 'working'
  const on = state === 'subscribed'
  const sub = () => {
    void subscribe()
      .then(loadDevices)
      .catch((e) => toast.error('Could not enable push on this device', { description: (e as Error).message }))
  }
  const removeDevice = (id: string) => {
    void pushApi.remove(id).then(loadDevices).catch((e) =>
      toast.error('Could not remove device', { description: (e as Error).message }),
    )
  }

  return (
    <div className="space-y-3 rounded-md border bg-muted/30 p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0">
          <span className="block text-sm">Push on this device</span>
          <span className="block text-code-xs text-muted-foreground">
            {state === 'denied'
              ? 'blocked in your browser — re-enable notifications in site settings'
              : on
                ? 'this browser gets notifications even when the tab is closed'
                : 'get approvals + alerts even when Nomik isn’t open'}
          </span>
        </span>
        <Switch
          checked={on}
          disabled={busy || state === 'denied'}
          onCheckedChange={(v) => (v ? sub() : void unsubscribe().then(loadDevices))}
        />
      </div>

      {devices && devices.length > 0 && (
        <div className="space-y-1 border-t pt-2">
          <p className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Your devices</p>
          {devices.map((d) => (
            <div key={d.id} className="flex items-center gap-2 text-code-xs">
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {labelDevice(d)}
              </span>
              <button
                type="button"
                onClick={() => removeDevice(d.id)}
                className="shrink-0 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// A friendly one-liner for a registered device — its label (UA-derived) or kind,
// plus a relative "last active" hint so the operator can tell which row is which.
function labelDevice(d: PushDeviceView): string {
  const name = d.label?.trim() || (d.kind === 'web' ? 'Browser' : d.kind)
  const when = d.lastSuccessAt ?? d.lastSeenAt
  const day = when ? new Date(when).toLocaleDateString() : null
  return day ? `${name} · ${day}` : name
}
