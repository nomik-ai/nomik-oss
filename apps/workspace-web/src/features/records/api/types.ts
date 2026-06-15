// FE mirror of the B1 records-plane wire shapes (services/workspaces-api/.../records/domain/types.ts) —
// the GENERIC subset the records browser consumes (object-type-agnostic, unlike features/crm which is
// contact-specific). FieldDef + RecordListRow are reused from ../lib/fieldFormat.
import type { FieldDef, RecordListRow } from '@/shared/records-view/types'

export type { FieldDef, RecordListRow }

export interface ObjectType {
  id: string
  key: string
  label: string
  fieldSchema: Record<string, unknown>
  /** The semantic field definitions (mig 225) — what the browser builds typed columns from. */
  fields: FieldDef[]
  relations: unknown[]
  system: boolean
  /** Managed by a platform module (goals…): record writes + schema edits 403 on the generic records
   *  API — render the type read-only and point at its owning surface. */
  managed: boolean
  createdAt: string
}

export interface RecordPage {
  items: RecordListRow[]
  nextCursor: string | null
}

/** A type-picker entry — every object_type registered in the workspace + its record count. */
export interface ObjectTypeSummary {
  key: string
  label: string
  system: boolean
  /** Managed by a platform module — generic writes rejected; render read-only. */
  managed: boolean
  count: number
}

/** A single record's FULL document (detail path) — the whole `fields` map, not just the promoted
 *  subset the list carries. Inline edits read-merge-WRITE this (PATCH replaces `fields` wholesale). */
export interface RecordDetail {
  id: string
  objectType: string
  fields: Record<string, unknown>
  status: string | null
  ownerPrincipalId: string | null
  createdAt: string
  updatedAt: string
  /** §3.2-3.3 computed values (relation linked-records + rollup aggregates), keyed by field key. Present on
   *  the detail read only; derived server-side from record_link (never stored in `fields`). */
  computed?: Record<string, unknown>
}

/** An actor resolved server-side from identity.principals (the FE can't: the agent roster is keyed by
 *  agent_id, not the principal id an event carries). `kind` drives the human/agent provenance marker. */
export interface EventActor {
  id: string
  kind: 'human' | 'agent'
  label: string
}

/** A record activity event (§2.4 timeline). `created`/`updated`/`comment` are the kinds actually
 *  written today (payload: updated → {changed:[keys]}, comment → {body}). `actor` is resolved. */
export type RecordEventKind = 'created' | 'updated' | 'status' | 'comment' | 'connector_sync' | 'agent_action'
export interface RecordEvent {
  id: string
  kind: RecordEventKind
  actor: EventActor | null
  payload: Record<string, unknown>
  at: string
}
export interface RecordEventPage {
  items: RecordEvent[]
  nextCursor: string | null
}

/** Last-writer provenance for a record — the grid/card "an agent did this" marker (§7.4). */
export interface RecordProvenance {
  recordId: string
  actor: EventActor | null
  at: string
}

/** A workspace-wide activity item (R4 review feed) — a RecordEvent plus which record it touched, so the
 *  feed can label + open the record without a second fetch. */
export interface RecordActivityItem {
  id: string
  recordId: string
  objectType: string
  kind: RecordEventKind
  actor: EventActor | null
  payload: Record<string, unknown>
  at: string
}
export interface RecordActivityPage {
  items: RecordActivityItem[]
  nextCursor: string | null
}

/** A record_link edge (§6 relations) — the FE mirror of the backend RecordLinkRow. `direction` is from
 *  THIS record's vantage: 'out' = this record links to `linkedRecordId`; 'in' = the reverse. */
export interface RecordLink {
  id: string
  relationKind: string
  direction: 'out' | 'in'
  linkedRecordId: string
  linkedObjectType: string
  payload: Record<string, unknown>
  createdAt: string
}

export const VIEW_KINDS = ['table', 'kanban', 'calendar', 'form', 'gallery'] as const
export type ViewKind = (typeof VIEW_KINDS)[number]

/** A saved presentation (record_view, §2.5). `config` is an opaque JSONB document the frontend owns —
 *  decoded through ../lib/viewConfig. */
export interface SavedView {
  id: string
  objectType: string
  kind: ViewKind
  config: Record<string, unknown>
  createdByPrincipalId: string | null
  createdAt: string
}
