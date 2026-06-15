// Agenda surface — FE types. Mirror of the workspaces-api read-model shape
// (services/workspaces-api/src/modules/agenda/domain/types.ts). Pure types — no React deps,
// so the view-model + its test stay toolchain-light.

export type AgendaItemKind =
  | 'event' | 'scheduled_run' | 'wake' | 'approval_due' | 'reminder' | 'deadline' | 'digest'

/** An agent's PROPOSED change held for human approval (§2.1/§3 intent-preview). Surfaced on an event
 *  only while its approval is still pending; resolved/denied/expired ⇒ auto-hidden server-side. */
export interface AgendaProposal {
  kind: 'reschedule' | 'cancel'
  startsAt?: string | null
  endsAt?: string | null
  approvalId: string
}

export interface AgendaItem {
  id: string
  kind: AgendaItemKind
  title: string
  startsAt: string // ISO 8601
  endsAt: string | null
  allDay: boolean
  source: { table: string; refId: string; provider: string | null }
  actorPrincipalId: string | null
  status: string | null
  href: string
  mutable: boolean
  masked: boolean // free-busy masked (a personal event the viewer isn't entitled to see in full)
  proposed?: AgendaProposal | null // a held agent proposal (entitled viewers only) → 🤖 pending marker
}

export interface AgendaPage {
  items: AgendaItem[]
  nextCursor: string | null
}

export interface AgendaEventAttendee {
  email: string | null
  name: string | null
  response: string | null // accepted | tentative | declined | needsAction
}

/** Full single-event detail for the §13 detail panel — masked server-side for a non-entitled viewer
 *  (only {busy,start,end,masked}). `providerCalendarId` is the write-back target (null for native blocks). */
export interface AgendaEventDetail {
  id: string
  provider: string // 'native' | 'google_workspace' | 'microsoft_365' | 'caldav'
  providerCalendarId: string | null
  title: string
  startsAt: string | null
  endsAt: string | null
  startsOn: string | null
  allDay: boolean
  busy: boolean
  status: string | null
  syncState: string // synced | dirty | pushing | conflict | deleted_remote
  etag: string | null
  location: string | null
  organizerEmail: string | null
  tz: string | null
  responseStatus: string | null
  icalUid: string | null
  attendees: AgendaEventAttendee[]
  masked: boolean
  proposed: AgendaProposal | null
}

/** A synced calendar (GET /agenda/sources) — backs the "Add to" picker + the sync-health banner. */
export interface CalendarSource {
  bindingId: string
  provider: string
  providerCalendarId: string
  displayName: string | null
  selected: boolean
  writable: boolean
  detailScope: boolean
  syncStatus: string // ok | delayed | paused | broken | reauth_required
  lastPolledAt: string | null
}

/** Create payload. No `calendar` → a native workspace block (the safe default). `calendar` set →
 *  a real provider event (write-back via the connector dispatch — emails attendees). */
export interface CreateEventInput {
  title: string
  allDay: boolean
  startsAt?: string | null // ISO — timed events
  endsAt?: string | null
  startsOn?: string | null // YYYY-MM-DD — all-day events
  location?: string | null
  description?: string | null
  calendar?: string | null // provider_calendar_id; omit for a native block
  attendees?: string[] // emails — only meaningful for a provider event
}

export interface RescheduleInput {
  startsAt: string // ISO
  endsAt?: string | null
  calendar?: string | null // provider_calendar_id for a provider event; omit for a native block
}

/** The shape the write endpoints resolve to: `pending` when the write is held for human approval (202). */
export interface WriteResult {
  pending: boolean
  approvalId?: string | null
}
