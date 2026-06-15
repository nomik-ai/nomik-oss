// Agenda surface — TanStack Query hooks over agendaApi. Same shape as features/records hooks.
// Reads: timeline (A2) · single-event detail (§13) · synced calendars. Writes (A3): create /
// reschedule / cancel — each invalidates the timeline window so the grid reflects the change.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { agendaApi, type AgendaQueryOpts } from '../api/agendaApi'
import type { CreateEventInput, RescheduleInput } from '../api/types'

const timelineKey = (wsId: string) => ['agenda', wsId] as const
const eventKey = (wsId: string, eventId: string) => ['agenda-event', wsId, eventId] as const

export const useAgenda = (wsId: string, opts: AgendaQueryOpts, ready = true) =>
  useQuery({
    queryKey: ['agenda', wsId, opts.from, opts.to, (opts.kinds ?? []).join(','), opts.cursor ?? null] as const,
    queryFn: () => agendaApi.timeline(wsId, opts),
    enabled: !!wsId && ready,
  })

// Full single-event detail for the detail drawer — fetched on demand (the timeline stays lean).
export const useAgendaEvent = (wsId: string, eventId: string | null) =>
  useQuery({
    queryKey: eventKey(wsId, eventId ?? ''),
    queryFn: () => agendaApi.eventDetail(wsId, eventId as string),
    enabled: !!wsId && !!eventId,
  })

// The synced calendars — backs the create-form "Add to" picker (native block vs a real calendar).
export const useAgendaSources = (wsId: string, ready = true) =>
  useQuery({
    queryKey: ['agenda-sources', wsId] as const,
    queryFn: () => agendaApi.sources(wsId),
    enabled: !!wsId && ready,
  })

export const useCreateAgendaEvent = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateEventInput) => agendaApi.createEvent(wsId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: timelineKey(wsId) }),
  })
}

export const useRescheduleAgendaEvent = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ eventId, ...input }: RescheduleInput & { eventId: string }) =>
      agendaApi.rescheduleEvent(wsId, eventId, input),
    onSuccess: (_res, { eventId }) => {
      void qc.invalidateQueries({ queryKey: timelineKey(wsId) })
      void qc.invalidateQueries({ queryKey: eventKey(wsId, eventId) })
    },
  })
}

export const useCancelAgendaEvent = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ eventId, calendar }: { eventId: string; calendar?: string | null }) =>
      agendaApi.cancelEvent(wsId, eventId, calendar),
    onSuccess: (_res, { eventId }) => {
      void qc.invalidateQueries({ queryKey: timelineKey(wsId) })
      void qc.invalidateQueries({ queryKey: eventKey(wsId, eventId) })
    },
  })
}
