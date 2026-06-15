// 🟢 DOMAIN LAYER — Records Plane persistence contract (W9 repo-interface extraction).
//
// `PostgresRecordsRepository` (infrastructure) implements it; consumers (the
// RecordUseCases + RecordsController) type their dependency as THIS interface. Pure TS —
// no pg/express. The object_type registry + records CRUD + field promotion + keyset list
// + record links + timeline events surface; private helpers (cursor/col/cache) stay off
// the contract.

import type { FieldDef } from './fieldSchema';
import type {
  ObjectTypeRow, ObjectTypeSummary, RecordRow, RecordQuery, RecordPage, PromotablePgType,
  LinkDirection, RecordLinkRow, EventKind, EventPage, RecordEventRow, RecordViewRow, ViewKind, ActivityPage, AuditIntent,
} from './types';

export interface RecordsRepository {
  // ── object_type registry ──────────────────────────────────────────────────
  defineObjectType(input: {
    key: string; label: string; fields: readonly FieldDef[]; system?: boolean; managed?: boolean; principalId?: string | null;
  }): Promise<ObjectTypeRow>;
  getObjectType(key: string): Promise<ObjectTypeRow | null>;
  /** Every object_type registered in the active workspace, with its record count — for a type picker. */
  listObjectTypes(): Promise<ObjectTypeSummary[]>;

  // ── records CRUD ────────────────────────────────────────────────────────────
  // `audit`, when given, commits a governance-audit row in the SAME transaction as the write (F4).
  createRecord(input: {
    objectType: string; fields: Record<string, unknown>; status?: string | null;
    ownerPrincipalId?: string | null; principalId?: string | null; audit?: AuditIntent;
  }): Promise<RecordRow>;
  getRecord(id: string, opts?: { withComputed?: boolean }): Promise<RecordRow | null>;
  /** Update + its 'updated' timeline event (field-delta) commit atomically when `event` given; `audit`
   *  (when given) commits the governance-audit row in that same transaction (F4). */
  updateRecord(
    id: string,
    fields: Record<string, unknown>,
    event?: { actor: string | null; changed: string[]; delta?: Record<string, { from: unknown; to: unknown }> },
    audit?: AuditIntent,
    opts?: { expectedUpdatedAt?: string | null }, // §7.3 optimistic concurrency — throws RecordVersionConflictError on mismatch
  ): Promise<RecordRow | null>;

  /** Promote a registered field to a per-type partial expression index (§2; migration 250). */
  promoteField(objectType: string, field: string, pgType: PromotablePgType): Promise<void>;
  /** §3.7 field evolution — drop a field: purge its data from records + drop its per-type promoted index. */
  dropField(objectType: string, field: string): Promise<void>;
  /** §3.7 — drop only a field's per-type promoted index (retype path; data untouched). */
  unpromoteField(objectType: string, field: string): Promise<void>;
  /** §3.7 field RENAME — migrate this workspace's rows from one key to the other (def already renamed;
   *  the use case owns the def + promotion swap). Returns the migrated row count. */
  renameFieldData(objectType: string, from: string, to: string): Promise<number>;

  // ── keyset list (§5.4) ────────────────────────────────────────────────────────
  listRecords(q: RecordQuery): Promise<RecordPage>;

  // ── record links (§6) ─────────────────────────────────────────────────────────
  linkRecords(relationKind: string, fromId: string, toId: string, payload?: Record<string, unknown>): Promise<{ created: boolean }>;
  unlinkRecords(relationKind: string, fromId: string, toId: string): Promise<boolean>;
  listLinks(recordId: string, opts?: { kind?: string; direction?: LinkDirection; limit?: number }): Promise<RecordLinkRow[]>;

  // ── timeline events (§2.4) ────────────────────────────────────────────────────
  addEvent(recordId: string, kind: EventKind, actorPrincipalId: string | null, payload: Record<string, unknown>): Promise<boolean>;
  listEvents(recordId: string, opts?: { limit?: number; cursor?: string | null }): Promise<EventPage>;
  /** A single timeline event by id, scoped to the record + workspace (RLS). Null if absent — the source
   *  the revoke use-case reads to recover a write's captured before→after (§2.3). */
  getEvent(recordId: string, eventId: string): Promise<RecordEventRow | null>;
  /** Workspace-WIDE recent timeline events (newest first), optionally only agent-authored — the R4 review
   *  & revoke feed. Keyset on the monotonic event id; each row carries its record's object_type. */
  listActivity(opts?: { agentOnly?: boolean; limit?: number; cursor?: string | null }): Promise<ActivityPage>;

  // ── provenance (§7.4) — who acted, resolved ────────────────────────────────────
  /** Resolve principal ids → {kind,label} from identity.principals. RLS allows reading co-members of the
   *  bound workspace (agents are workspace members), so an agent actor resolves to kind:'agent' + its
   *  name; an unresolvable id is simply absent from the map. */
  resolveActors(principalIds: readonly string[]): Promise<Map<string, { kind: 'human' | 'agent'; label: string }>>;
  /** The latest event's actor + time per record — the grid/card provenance marker source. */
  lastWriters(recordIds: readonly string[]): Promise<{ recordId: string; actorPrincipalId: string | null; at: string }[]>;

  // ── saved views (§2.5) ──────────────────────────────────────────────────────────
  listViews(objectType: string): Promise<RecordViewRow[]>;
  createView(input: { objectType: string; kind: ViewKind; config: Record<string, unknown>; principalId?: string | null }): Promise<RecordViewRow>;
  /** Partial update — only the given keys change; returns null when no view in this workspace matches. */
  updateView(id: string, patch: { kind?: ViewKind; config?: Record<string, unknown> }): Promise<RecordViewRow | null>;
  deleteView(id: string): Promise<boolean>;
}
