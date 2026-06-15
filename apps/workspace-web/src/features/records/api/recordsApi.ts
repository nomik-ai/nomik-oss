// Wire client for the GENERIC records browser (B2) over the B1 records plane. Object-type-agnostic —
// every call takes the objectType. Same workspaceApiClient (baseURL + cookie auth) + envelope unwrap as
// features/crm. Routes are workspace-scoped by PATH (/v1/workspaces/:id/records/...) + member-gated.
import { workspaceApiClient } from '@/shared/api/client'
import type { FilterOp } from '../lib/filterOps'
import type { ObjectType, ObjectTypeSummary, RecordActivityPage, RecordDetail, RecordEventPage, RecordLink, RecordPage, RecordProvenance, SavedView, ViewKind } from './types'

const unwrap = (res: { data?: unknown }): any => (res.data as any)?.data ?? res.data
const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/records`

export interface ListRecordsOpts {
  cursor?: string | null
  sort?: string
  dir?: 'asc' | 'desc'
  filters?: { field: string; op?: FilterOp; value?: string | number | boolean }[]
  /** How filters combine: 'all' = AND (default) | 'any' = OR. */
  match?: 'all' | 'any'
  /** Free-text search across the record's field values (server-side ILIKE). */
  search?: string
  limit?: number
}

export const recordsApi = {
  // Every object_type registered in the workspace + its record count — the type-picker source.
  listObjectTypes: async (wsId: string): Promise<ObjectTypeSummary[]> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/types`)).types ?? [],

  // Register an object_type (owner-gated server-side). Idempotent: the engine upserts ON CONFLICT
  // (workspace_id, key). Used to lazily provision a module type on a workspace that predates its install.
  defineObjectType: async (wsId: string, def: { key: string; label: string; fields: readonly unknown[] }): Promise<ObjectType> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/types`, def)),

  // §3.7 field RENAME (owner-gated): def + this workspace's row data + the per-type index move together.
  // Returns the migrated row count + warnings (e.g. a formula expression that references the old key).
  renameField: async (wsId: string, objectType: string, from: string, to: string): Promise<{ migratedRows: number; warnings: string[] }> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/types/${encodeURIComponent(objectType)}/rename-field`, { from, to })),

  // The object_type's schema + semantic fields, or null if this workspace hasn't registered it (404).
  getObjectType: async (wsId: string, objectType: string): Promise<ObjectType | null> => {
    try {
      return unwrap(await workspaceApiClient.get(`${base(wsId)}/types/${encodeURIComponent(objectType)}`))
    } catch (err: any) {
      if (err?.response?.status === 404) return null
      throw err
    }
  },

  listRecords: async (wsId: string, objectType: string, opts: ListRecordsOpts = {}): Promise<RecordPage> => {
    const q = new URLSearchParams({ limit: String(opts.limit ?? 50) })
    if (opts.sort) { q.set('sort', opts.sort); q.set('dir', opts.dir || 'asc') }
    if (opts.cursor) q.set('cursor', opts.cursor)
    // Repeated `filter` → array server-side. Always emit the explicit `field:op:value` form (unambiguous
    // even when a value contains colons); valueless ops (empty/notempty) emit `field:op`.
    for (const f of opts.filters ?? []) {
      const op = f.op ?? 'eq'
      q.append('filter', op === 'empty' || op === 'notempty' ? `${f.field}:${op}` : `${f.field}:${op}:${f.value ?? ''}`)
    }
    if (opts.match === 'any') q.set('match', 'any')
    if (opts.search) q.set('q', opts.search)
    return unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(objectType)}?${q.toString()}`))
  },

  // ── single-record detail + writes (U1) ──
  // The list path carries only PROMOTED values; an inline edit needs the FULL `fields` doc because
  // PATCH replaces it wholesale. So read-merge-write: getRecord → spread → updateRecord.
  getRecord: async (wsId: string, objectType: string, recordId: string): Promise<RecordDetail> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}`)),

  updateRecord: async (wsId: string, objectType: string, recordId: string, fields: Record<string, unknown>): Promise<RecordDetail> =>
    unwrap(await workspaceApiClient.patch(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}`, { fields })),

  createRecord: async (wsId: string, objectType: string, fields: Record<string, unknown>): Promise<RecordDetail> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(objectType)}`, { fields })),

  // Bulk create / CSV import — chunked to the server's per-request cap (1000) so any size imports in one
  // call from the caller's view; reported failures carry the GLOBAL row index. Best-effort: valid rows
  // are created even when others fail.
  bulkCreate: async (wsId: string, objectType: string, rows: Record<string, unknown>[]): Promise<{ created: number; failed: { index: number; error: string }[]; total: number }> => {
    const CHUNK = 500
    let created = 0
    const failed: { index: number; error: string }[] = []
    for (let off = 0; off < rows.length; off += CHUNK) {
      const r = unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(objectType)}/bulk`, { rows: rows.slice(off, off + CHUNK) }))
      created += r.created ?? 0
      for (const f of (r.failed ?? []) as { index: number; error: string }[]) failed.push({ index: off + f.index, error: f.error })
    }
    return { created, failed, total: rows.length }
  },

  // ── activity timeline + comments (§2.4, U4) ──
  listEvents: async (wsId: string, objectType: string, recordId: string, opts: { cursor?: string | null; limit?: number } = {}): Promise<RecordEventPage> => {
    const q = new URLSearchParams({ limit: String(opts.limit ?? 50) })
    if (opts.cursor) q.set('cursor', opts.cursor)
    return unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/events?${q.toString()}`))
  },

  addComment: async (wsId: string, objectType: string, recordId: string, body: string): Promise<void> => {
    await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/comments`, { body })
  },

  // Revoke (undo) a recorded edit — a compensating write that restores the event's captured prior values
  // for fields unchanged since (RECORDS-GOVERNANCE-SPEC.md §2.3). Returns what reverted vs was skipped.
  revokeEvent: async (wsId: string, objectType: string, recordId: string, eventId: string): Promise<{ revoked: boolean; reason?: string; reverted: string[]; skipped: string[] }> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/revoke`, { eventId })),

  // ── relations (§6 record_link) ──
  listLinks: async (wsId: string, objectType: string, recordId: string): Promise<RecordLink[]> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/links`)).links ?? [],

  linkRecord: async (wsId: string, objectType: string, recordId: string, relationKind: string, toRecordId: string): Promise<{ created: boolean }> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/links`, { relation_kind: relationKind, to_record_id: toRecordId })),

  unlinkRecord: async (wsId: string, objectType: string, recordId: string, relationKind: string, toRecordId: string): Promise<void> => {
    await workspaceApiClient.delete(`${base(wsId)}/${encodeURIComponent(objectType)}/${encodeURIComponent(recordId)}/links/${encodeURIComponent(relationKind)}/${encodeURIComponent(toRecordId)}`)
  },

  // Workspace-wide recent agent activity (R4 review feed) — newest-first, keyset-paginated. `actor`
  // defaults to the agent lens server-side; pass 'all' to include human writes too.
  listActivity: async (wsId: string, opts: { actor?: 'agent' | 'all'; cursor?: string | null; limit?: number } = {}): Promise<RecordActivityPage> => {
    const q = new URLSearchParams({ limit: String(opts.limit ?? 30) })
    if (opts.actor === 'all') q.set('actor', 'all')
    if (opts.cursor) q.set('cursor', opts.cursor)
    return unwrap(await workspaceApiClient.get(`${base(wsId)}/activity?${q.toString()}`))
  },

  // Batched last-writer provenance for a set of record ids (grid/card "an agent did this" markers, §7.4).
  listProvenance: async (wsId: string, objectType: string, ids: string[]): Promise<RecordProvenance[]> => {
    if (ids.length === 0) return []
    const q = new URLSearchParams({ ids: ids.join(',') })
    return unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(objectType)}/provenance?${q.toString()}`)).provenance ?? []
  },

  // ── saved views (§2.5) ──
  listViews: async (wsId: string, objectType: string): Promise<SavedView[]> =>
    unwrap(await workspaceApiClient.get(`${base(wsId)}/${encodeURIComponent(objectType)}/views`)).views ?? [],

  createView: async (wsId: string, objectType: string, kind: ViewKind, config: Record<string, unknown>): Promise<SavedView> =>
    unwrap(await workspaceApiClient.post(`${base(wsId)}/${encodeURIComponent(objectType)}/views`, { kind, config })),

  updateView: async (wsId: string, objectType: string, viewId: string, patch: { kind?: ViewKind; config?: Record<string, unknown> }): Promise<SavedView> =>
    unwrap(await workspaceApiClient.patch(`${base(wsId)}/${encodeURIComponent(objectType)}/views/${encodeURIComponent(viewId)}`, patch)),

  deleteView: async (wsId: string, objectType: string, viewId: string): Promise<void> => {
    await workspaceApiClient.delete(`${base(wsId)}/${encodeURIComponent(objectType)}/views/${encodeURIComponent(viewId)}`)
  },
}
