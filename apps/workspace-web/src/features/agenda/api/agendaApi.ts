// Agenda surface — wire client. Workspace-scoped by PATH (/v1/workspaces/:id/agenda),
// member-gated server-side; the read-model masks personal events before egress (§6). Same
// workspaceApiClient (baseURL + cookie auth) + envelope unwrap as features/records.
//
// Reads: timeline · single-event detail · synced calendars. Writes (A3): create / reschedule /
// cancel — native blocks by default, or a real provider event when `calendar` is set. Writes can
// resolve to a 202 "pending_approval" (an agent's outbound write held by the gate); the body's
// `status` field is the signal, surfaced to the caller as WriteResult.pending.
import { workspaceApiClient } from '@/shared/api/client'
import type {
  AgendaEventDetail, AgendaItemKind, AgendaPage, CalendarSource, CreateEventInput, RescheduleInput, WriteResult,
} from './types'

const unwrap = (res: { data?: unknown }): any => (res.data as any)?.data ?? res.data
const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/agenda`
const isPending = (body: any): boolean => body?.status === 'pending_approval'

export interface AgendaQueryOpts {
  from: string // ISO window start (inclusive)
  to: string   // ISO window end (exclusive)
  kinds?: AgendaItemKind[]
  cursor?: string | null
  limit?: number
}

export const agendaApi = {
  timeline: async (wsId: string, opts: AgendaQueryOpts): Promise<AgendaPage> => {
    const q = new URLSearchParams({ from: opts.from, to: opts.to })
    if (opts.kinds?.length) q.set('kinds', opts.kinds.join(','))
    if (opts.cursor) q.set('cursor', opts.cursor)
    if (opts.limit) q.set('limit', String(opts.limit))
    return unwrap(await workspaceApiClient.get(`${base(wsId)}?${q.toString()}`))
  },

  eventDetail: async (wsId: string, eventId: string): Promise<AgendaEventDetail> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/events/${encodeURIComponent(eventId)}`)),

  sources: async (wsId: string): Promise<CalendarSource[]> => {
    const body = unwrap(await workspaceApiClient.get(`${base(wsId)}/sources`))
    return (body?.sources ?? []) as CalendarSource[]
  },

  createEvent: async (wsId: string, input: CreateEventInput): Promise<WriteResult> => {
    const body = unwrap(await workspaceApiClient.post(`${base(wsId)}/events`, input))
    return { pending: isPending(body), approvalId: body?.approvalId ?? null }
  },

  rescheduleEvent: async (wsId: string, eventId: string, input: RescheduleInput): Promise<WriteResult> => {
    const body = unwrap(await workspaceApiClient.patch(`${base(wsId)}/events/${encodeURIComponent(eventId)}`, input))
    return { pending: isPending(body), approvalId: body?.approvalId ?? null }
  },

  cancelEvent: async (wsId: string, eventId: string, calendar?: string | null): Promise<WriteResult> => {
    const q = calendar ? `?calendar=${encodeURIComponent(calendar)}` : ''
    const body = unwrap(await workspaceApiClient.delete(`${base(wsId)}/events/${encodeURIComponent(eventId)}${q}`))
    return { pending: isPending(body), approvalId: body?.approvalId ?? null }
  },
}
