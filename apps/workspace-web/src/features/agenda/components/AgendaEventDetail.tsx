// Agenda A3 — the §13 event detail drawer (Dialog; matches RecordDetailDrawer). Opens an event from
// the grid: full detail for an entitled viewer (time · location · organizer · guests+RSVP · sync state),
// or the opaque "(busy)" panel for a masked personal event (§6 — nothing leaks). A held agent proposal
// (item.proposed) renders as a 🤖 intent-preview card that points at Approvals (this surface shows it,
// the Approvals lane owns the decision). "Update event" = reschedule (move) + cancel — exactly what the
// backend exposes; there is no title-edit endpoint, so we don't fake one. Native blocks move/cancel
// with no calendar; a provider event targets its providerCalendarId. @nomik/ui + T5 tokens only.
import { useState } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, Button, Dialog, DialogContent, DialogDescription,
  DialogHeader, DialogTitle, Input, Label, Separator, Skeleton, StateBanner, cn,
} from '@nomik/ui'
import { Bot, CalendarClock, Clock, Lock, MapPin, Trash2, User, Users } from 'lucide-react'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useAgendaEvent, useCancelAgendaEvent, useRescheduleAgendaEvent } from '../hooks/useAgenda'
import { buildReschedulePayload, isoToLocalInput } from '../lib/eventForm'
import { useFormatters, type Formatters } from '@/shared/intl'
import type { AgendaEventDetail as Detail } from '../api/types'

const PROVIDER_LABEL: Record<string, string> = {
  native: 'Workspace block', google_workspace: 'Google', microsoft_365: 'Microsoft 365', caldav: 'CalDAV',
}
const RSVP_LABEL: Record<string, string> = {
  accepted: 'Going', declined: 'Declined', tentative: 'Maybe', needsAction: 'No reply',
}

function formatWhen(d: Detail, fmt: Formatters): string {
  if (d.allDay) {
    const day = d.startsOn ?? (d.startsAt ? d.startsAt.slice(0, 10) : '')
    if (!day) return 'All day'
    // An all-day event is a calendar date — render it without a timezone shift (no day off-by-one).
    return `${fmt.dateOnly(day, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })} · All day`
  }
  if (!d.startsAt) return '—'
  const date = fmt.instant(d.startsAt, { weekday: 'short', month: 'short', day: 'numeric' })
  const start = fmt.instant(d.startsAt, { hour: '2-digit', minute: '2-digit' })
  const end = d.endsAt ? fmt.instant(d.endsAt, { hour: '2-digit', minute: '2-digit' }) : null
  return end ? `${date} · ${start}–${end}` : `${date} · ${start}`
}

export function AgendaEventDetail({ wsId, eventId, onClose }: { wsId: string; eventId: string; onClose: () => void }) {
  const { data: ev, isLoading, isError } = useAgendaEvent(wsId, eventId)
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="truncate pr-6">{ev?.masked ? 'Private — busy' : (ev?.title || 'Event')}</DialogTitle>
          <DialogDescription className="sr-only">Event details, with reschedule and cancel actions.</DialogDescription>
        </DialogHeader>
        {isLoading ? (
          <div className="space-y-2" aria-busy="true">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9 w-full rounded-md" />)}</div>
        ) : isError || !ev ? (
          <StateBanner tone="error" title="Couldn’t load this event" body="Something went wrong reaching it." />
        ) : ev.masked ? (
          <MaskedBody ev={ev} />
        ) : (
          <EntitledBody wsId={wsId} eventId={eventId} ev={ev} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  )
}

function MaskedBody({ ev }: { ev: Detail }) {
  const fmt = useFormatters()
  return (
    <div className="space-y-3">
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Lock className="size-4 shrink-0" /> A private event from someone’s personal calendar — shown as busy.
      </p>
      <MetaRow icon={Clock} label="When" value={formatWhen(ev, fmt)} />
    </div>
  )
}

function EntitledBody({ wsId, eventId, ev, onClose }: { wsId: string; eventId: string; ev: Detail; onClose: () => void }) {
  const fmt = useFormatters()
  const [rescheduling, setRescheduling] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const reschedule = useRescheduleAgendaEvent(wsId)
  const cancel = useCancelAgendaEvent(wsId)

  const isNative = ev.provider === 'native'
  const calendar = isNative ? null : ev.providerCalendarId
  const cancelled = ev.status === 'cancelled'
  // We can write only when we can target a calendar (native, or a provider event whose calendar we know).
  const canWrite = !cancelled && (isNative || !!ev.providerCalendarId)
  const canReschedule = canWrite && !ev.allDay // all-day native moves aren't supported by the write path yet

  const onCancel = () => {
    cancel.mutate({ eventId, calendar }, {
      onSuccess: (res) => {
        toast.success(res.pending ? 'Cancellation held for approval' : 'Event cancelled')
        setConfirmCancel(false)
        onClose()
      },
      onError: (err) => { setConfirmCancel(false); toast.error('Couldn’t cancel', { description: extractApiErrorMessage(err) }) },
    })
  }

  return (
    <div className="space-y-3">
      {ev.proposed && <ProposedCard ev={ev} />}

      <div className="space-y-1">
        <MetaRow icon={Clock} label="When" value={formatWhen(ev, fmt)} />
        {ev.location && <MetaRow icon={MapPin} label="Where" value={ev.location} />}
        {ev.organizerEmail && <MetaRow icon={User} label="Organizer" value={ev.organizerEmail} />}
      </div>

      {ev.attendees.length > 0 && (
        <div>
          <div className="mb-1 flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <Users className="size-3" /> Guests ({ev.attendees.length})
          </div>
          <ul className="space-y-0.5">
            {ev.attendees.map((a, i) => (
              <li key={a.email ?? i} className="flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate">{a.name || a.email || 'Guest'}</span>
                {a.response && <span className="shrink-0 text-label-xs text-muted-foreground">{RSVP_LABEL[a.response] ?? a.response}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <Chip>{PROVIDER_LABEL[ev.provider] ?? ev.provider}</Chip>
        {!isNative && <Chip tone={ev.syncState === 'synced' ? 'muted' : 'warn'}>{ev.syncState}</Chip>}
        {cancelled && <Chip tone="warn">cancelled</Chip>}
      </div>

      {rescheduling && canReschedule ? (
        <RescheduleForm ev={ev} pending={reschedule.isPending} onCancel={() => setRescheduling(false)}
          onSave={(start, end) => {
            reschedule.mutate({ eventId, ...buildReschedulePayload(start, end, calendar) }, {
              onSuccess: (res) => { toast.success(res.pending ? 'Move held for approval' : 'Event moved'); setRescheduling(false) },
              onError: (err) => toast.error('Couldn’t move the event', { description: extractApiErrorMessage(err) }),
            })
          }} />
      ) : !cancelled ? (
        <>
          <Separator />
          <div className="flex items-center justify-between">
            <Button variant="outline" size="sm" disabled={!canReschedule} onClick={() => setRescheduling(true)}>
              <CalendarClock className="mr-1.5 size-4" /> Reschedule
            </Button>
            <Button variant="ghost" size="sm" disabled={!canWrite}
              className="text-destructive hover:bg-destructive-tint hover:text-destructive"
              onClick={() => setConfirmCancel(true)}>
              <Trash2 className="mr-1.5 size-4" /> Cancel event
            </Button>
          </div>
          {!canReschedule && canWrite && ev.allDay && (
            <p className="text-label-xs text-muted-foreground">Rescheduling all-day events isn’t available yet.</p>
          )}
        </>
      ) : null}

      <AlertDialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel this event?</AlertDialogTitle>
            <AlertDialogDescription>
              {isNative
                ? 'The workspace time block will be removed.'
                : 'This cancels the real calendar event — guests are notified. It can’t be undone here.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancel.isPending}>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => { e.preventDefault(); onCancel() }} disabled={cancel.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              {cancel.isPending ? 'Cancelling…' : 'Cancel event'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function ProposedCard({ ev }: { ev: Detail }) {
  const fmt = useFormatters()
  const p = ev.proposed!
  const when = p.startsAt ? fmt.instant(p.startsAt, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : null
  return (
    <div className="rounded-md border border-primary/40 bg-primary/5 p-3">
      <div className="mb-1 flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wide text-primary">
        <Bot className="size-3.5" /> Agent proposal — needs you
      </div>
      <p className="text-sm text-foreground">
        {p.kind === 'cancel'
          ? 'An agent proposed cancelling this event.'
          : <>An agent proposed moving this to <span className="font-medium">{when ?? 'a new time'}</span>.</>}
      </p>
      <p className="mt-1 text-label-xs text-muted-foreground">
        It’s outbound, so it’s waiting in Approvals before any invite goes out. Approve or decline it there.
      </p>
    </div>
  )
}

function RescheduleForm({ ev, pending, onSave, onCancel }: {
  ev: Detail; pending: boolean; onSave: (start: string, end: string) => void; onCancel: () => void
}) {
  const [start, setStart] = useState(() => isoToLocalInput(ev.startsAt))
  const [end, setEnd] = useState(() => isoToLocalInput(ev.endsAt))
  const valid = !!start && (!end || end > start)
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">Move event</div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="rs-start">Starts</Label>
          <Input id="rs-start" type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="rs-end">Ends</Label>
          <Input id="rs-end" type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>Discard</Button>
        <Button size="sm" disabled={!valid || pending} onClick={() => onSave(start, end)}>{pending ? 'Saving…' : 'Save move'}</Button>
      </div>
    </div>
  )
}

function MetaRow({ icon: Icon, label, value }: { icon: typeof Clock; label: string; value: string }) {
  return (
    <div className="flex items-start gap-2 text-sm">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 break-words">{value}</span>
    </div>
  )
}

function Chip({ children, tone = 'muted' }: { children: React.ReactNode; tone?: 'muted' | 'warn' }) {
  return (
    <span className={cn('rounded border px-1.5 py-0.5 text-label-xs font-medium',
      tone === 'warn' ? 'border-warning/40 bg-warning-tint text-warning' : 'border-border bg-muted text-muted-foreground')}>
      {children}
    </span>
  )
}
