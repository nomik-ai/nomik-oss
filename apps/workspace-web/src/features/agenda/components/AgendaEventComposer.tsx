// Agenda A3 — the [+New] event composer (Dialog; @nomik/ui has no Sheet, so a modal, matching
// features/records' RecordDetailDrawer). Creates a NATIVE workspace block by default (the safe
// default for human-authored time, spec §3/Q2); choosing a writable provider calendar pushes a
// real event through the connector dispatch (outbound — it emails attendees). A held write (202)
// surfaces as "pending approval", never a silent failure. @nomik/ui primitives + T5 tokens only.
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Label, SimpleSelect, Switch, Textarea } from '@nomik/ui'
import { CalendarPlus, Lock } from 'lucide-react'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useAgendaSources, useCreateAgendaEvent } from '../hooks/useAgenda'
import {
  NATIVE_CALENDAR, buildCreatePayload, emptyEventForm, isNativeCalendar, validateEventForm,
  type EventFormState,
} from '../lib/eventForm'

export function AgendaEventComposer({ wsId, onClose }: { wsId: string; onClose: () => void }) {
  const sources = useAgendaSources(wsId)
  const create = useCreateAgendaEvent(wsId)
  const [form, setForm] = useState<EventFormState>(() => emptyEventForm(new Date()))
  const set = <K extends keyof EventFormState>(k: K, v: EventFormState[K]) => setForm((f) => ({ ...f, [k]: v }))

  // The "Add to" options: a native workspace block + every WRITABLE synced calendar.
  const calendarOptions = useMemo(() => {
    const writable = (sources.data ?? []).filter((s) => s.writable)
    return [
      { value: NATIVE_CALENDAR, label: 'Workspace time block (private)' },
      ...writable.map((s) => ({ value: s.providerCalendarId, label: s.displayName ?? s.providerCalendarId })),
    ]
  }, [sources.data])

  const isProvider = !isNativeCalendar(form.calendar)
  const submitting = create.isPending

  const submit = () => {
    const problem = validateEventForm(form)
    if (problem) { toast.error('Check the form', { description: problem }); return }
    create.mutate(buildCreatePayload(form), {
      onSuccess: (res) => {
        toast.success(res.pending ? 'Held for your approval' : 'Event added', {
          description: res.pending
            ? 'This calendar write is outbound, so it waits in Approvals before any invite goes out.'
            : isProvider ? 'Pushed to your calendar.' : 'Added as a workspace time block.',
        })
        onClose()
      },
      onError: (err) => toast.error('Couldn’t add the event', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><CalendarPlus className="size-4 text-primary" /> New event</DialogTitle>
          <DialogDescription>Add a private workspace block, or push a real event to a connected calendar.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="ev-title">Title</Label>
            <Input id="ev-title" value={form.title} autoFocus placeholder="What is it?"
              onChange={(e) => set('title', e.target.value)} />
          </div>

          <div className="flex items-center justify-between rounded-md border border-border px-3 py-2">
            <Label htmlFor="ev-allday" className="cursor-pointer">All day</Label>
            <Switch id="ev-allday" checked={form.allDay} onCheckedChange={(c) => set('allDay', Boolean(c))} />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="ev-start">{form.allDay ? 'Date' : 'Starts'}</Label>
              <Input id="ev-start" type={form.allDay ? 'date' : 'datetime-local'} value={form.start}
                onChange={(e) => set('start', e.target.value)} />
            </div>
            {!form.allDay && (
              <div className="space-y-1.5">
                <Label htmlFor="ev-end">Ends</Label>
                <Input id="ev-end" type="datetime-local" value={form.end} onChange={(e) => set('end', e.target.value)} />
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ev-cal">Add to</Label>
            <SimpleSelect id="ev-cal" value={form.calendar} onValueChange={(v) => set('calendar', v)}
              options={calendarOptions} aria-label="Calendar" />
            <p className="flex items-center gap-1 text-label-xs text-muted-foreground">
              {isProvider
                ? <>Outbound — guests are emailed and the write may need approval.</>
                : <><Lock className="size-3" /> Stays in this workspace. No invites sent.</>}
            </p>
          </div>

          {isProvider && (
            <div className="space-y-1.5">
              <Label htmlFor="ev-guests">Guests</Label>
              <Input id="ev-guests" value={form.attendees} placeholder="a@acme.com, b@acme.com"
                onChange={(e) => set('attendees', e.target.value)} />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="ev-loc">Location</Label>
            <Input id="ev-loc" value={form.location} placeholder="Optional" onChange={(e) => set('location', e.target.value)} />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="ev-desc">Notes</Label>
            <Textarea id="ev-desc" rows={2} value={form.description} placeholder="Optional"
              onChange={(e) => set('description', e.target.value)} />
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={submit} disabled={submitting}>{submitting ? 'Adding…' : 'Add event'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
