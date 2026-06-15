// 🟢 DOMAIN LAYER — B1 Records Plane: core entity + query shapes.

import type { FieldDef } from './fieldSchema'; // type-only — no runtime cycle (fieldSchema imports PromotablePgType from here)

export interface ObjectTypeRow {
  id: string;
  key: string;
  label: string;
  fieldSchema: Record<string, unknown>; // draft-07 JSON Schema (from fieldSchema.ts, enforced by the DB trigger)
  /** The SEMANTIC source-of-truth field definitions (types + promoted flags) the JSON Schema is derived
   *  from — what a type-driven UI renders columns/cells from (mig 225). Empty for pre-225 un-redefined rows. */
  fields: FieldDef[];
  relations: unknown[];
  system: boolean;
  /** MANAGED (§7.1): the type is owned by a platform module (goals today; tasks/approvals as they fold in)
   *  whose domain service is the ONLY writer — generic record create/update/revoke and a generic redefine
   *  are rejected (403), so module invariants (e.g. "only close() writes a goal's verdict") can't be
   *  bypassed through the records API. Reads, links, comments and views stay open. One-way latch. */
  managed: boolean;
  createdAt: string;
}

/** A lightweight object_type listing entry — what a type PICKER renders (no field_schema/fields, which
 *  the per-type detail fetch carries). `count` = records of that type in the active workspace. */
export interface ObjectTypeSummary {
  key: string;
  label: string;
  system: boolean;
  /** Managed by a platform module — generic writes rejected; pickers/builders render it read-only. */
  managed: boolean;
  count: number;
}

export interface RecordRow {
  id: string;
  objectType: string;
  fields: Record<string, unknown>;
  status: string | null;
  ownerPrincipalId: string | null;
  createdAt: string;
  updatedAt: string;
  /** §3.2-3.3 computed values (relation linked-records + rollup aggregates), present only on the detail read
   *  (getRecord withComputed). Keyed by field key; never stored — derived from record_link on read. */
  computed?: Record<string, unknown>;
}

export type SortDir = 'asc' | 'desc';
/** 'jsonb' (§3.8) = a multi_select array promoted to a per-type partial GIN index — FILTER-ONLY
 *  (has/has_any/has_all + empty/notempty), never a sort key. The scalar types are btree composites. */
export type PromotablePgType = 'text' | 'numeric' | 'integer' | 'boolean' | 'timestamptz' | 'date' | 'jsonb';

/** Filter operators (§4 advanced filter builder). All compile to a predicate on a PROMOTED column:
 *  eq/neq/gt/gte/lt/lte → bound value cast to the column pg type; contains → ILIKE (text columns only);
 *  empty/notempty → IS [NOT] NULL (no value); has/has_any/has_all (§3.8) → @> / ?| / ?& on a promoted
 *  multi_select's GIN-indexed array (has_any/has_all take a comma-separated value list).
 *  Equality (eq) is the default when `op` is omitted. */
export const FILTER_OPS = ['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty', 'has', 'has_any', 'has_all'] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
/** How a query's filters combine: 'all' = AND (default), 'any' = OR (a flat group — nested trees are §4-deferred). */
export type FilterMatch = 'all' | 'any';

export interface RecordFilter { field: string; op?: FilterOp; value?: string | number | boolean; } // op defaults to 'eq'; empty/notempty carry no value
export interface RecordSort { field: string; dir: SortDir; }                                          // sort on a promoted field

export interface RecordQuery {
  objectType: string;
  filters?: RecordFilter[];
  match?: FilterMatch;   // how `filters` combine — 'all' (AND, default) | 'any' (OR)
  search?: string;       // free-text across the record's field VALUES (ILIKE); undefined/'' = no search
  sort?: RecordSort;
  limit?: number;
  cursor?: string | null;
}

/** A durable governance-audit row to commit INSIDE a record write's transaction (governance-integrity F4:
 *  a reviewed agent write can never persist unaudited — no fire-and-forget gap). principalId is the agent's
 *  (a human write is self-authorizing → never reviewed → no audit). Mirrors AuditEmitInput's core. */
export interface AuditIntent {
  primitive: string;
  principalId: string | null;
  ctx: Record<string, unknown>;
}

/** A LIST-path item — id + the projected promoted column(s) + the row's `title` (its identity field, so
 *  every view can render WHAT a row is even when that field isn't promoted). NEVER carries the whole
 *  `fields` doc (TOAST discipline §5.5: a SELECT of the JSONB document de-TOASTs ~5×). `title` is a single
 *  scalar — a generated column when the title field is promoted, else one bound-param `fields->>key`. */
export interface RecordListItem {
  id: string;
  title: string | null;
  values: Record<string, unknown>;
  /** §3.2-3.4 computed values (relation linked-records + rollups + formulas), resolved BATCHED for the
   *  whole page (one extra query per computed field, never N+1; TOAST-safe — relation/rollup key only on
   *  the record id, formulas eval over the promoted `values`). Present iff the type declares computed
   *  fields, so the table can render them as read-only columns (not just the detail drawer). */
  computed?: Record<string, unknown>;
}

export interface RecordPage {
  items: RecordListItem[];
  nextCursor: string | null; // opaque base64 keyset cursor; null = last page
}

// ── Relations (§4 — junction edges with real FK integrity) ──────────────────────
export type LinkDirection = 'out' | 'in' | 'both';

export interface RecordLinkRow {
  id: string;
  relationKind: string;
  direction: 'out' | 'in';        // out = this record is from_record; in = it is to_record
  linkedRecordId: string;          // the OTHER end of the edge
  linkedObjectType: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

// ── Timeline (§2.4 — the activity/BI source per record) ─────────────────────────
export const EVENT_KINDS = ['created', 'updated', 'status', 'comment', 'connector_sync', 'agent_action'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface RecordEventRow {
  id: string;                      // BIGINT identity — monotonic, doubles as the keyset cursor
  kind: EventKind;
  actorPrincipalId: string | null;
  payload: Record<string, unknown>;
  at: string;
}

/** A resolved actor for the wire — a principal id resolved to its KIND + display name (from
 *  identity.principals). The FE can't resolve this itself: the agent roster is keyed by agent_id, not
 *  the principal id a record_event carries, so an unresolved agent actor would mislabel as a human. */
export interface EventActor {
  id: string;
  kind: 'human' | 'agent';
  label: string;
}

/** The last writer of a record — drives the grid/card provenance marker ("an agent did this", §7.4). */
export interface RecordProvenance {
  recordId: string;
  actor: EventActor | null;        // null = system / actor not resolvable in this workspace
  at: string;
}

export interface EventPage {
  items: RecordEventRow[];
  nextCursor: string | null;       // last id of the page; null = no more
}

/** A workspace-WIDE activity row (R4 review feed) — a record_event joined to its record's object_type,
 *  so the feed can label + open the record without a second fetch. The monotonic BIGINT `id` doubles as
 *  the cross-record keyset cursor (events are globally ordered, so id DESC is true reverse-chronological). */
export interface RecordActivityRow {
  id: string;
  recordId: string;
  objectType: string;
  kind: EventKind;
  actorPrincipalId: string | null;
  payload: Record<string, unknown>;
  at: string;
}
export interface ActivityPage {
  items: RecordActivityRow[];
  nextCursor: string | null;
}

// ── Saved views (§2.5 — saved presentations) ────────────────────────────────────
// A view is a PRESENTATION preference (which layout, which columns, what filters/sort),
// not validated domain data — so `config` is an opaque JSONB document the frontend owns
// (B2 defines its shape). `kind` mirrors the DB CHECK exactly. `public_slug` is reserved
// for B4 (public share links) and stays NULL — not on this surface.
export const VIEW_KINDS = ['table', 'kanban', 'calendar', 'form', 'gallery'] as const;
export type ViewKind = (typeof VIEW_KINDS)[number];

export interface RecordViewRow {
  id: string;
  objectType: string;
  kind: ViewKind;
  config: Record<string, unknown>;
  createdByPrincipalId: string | null;
  createdAt: string;
}

// ── Optimistic concurrency (§7.3 — conflict-safe multiplayer editing) ────────────
/** Thrown when an update pins a version (`expectedUpdatedAt`) that no longer matches the row — someone edited
 *  it in between. The controller maps this to 409 so the client reloads + retries instead of clobbering a
 *  newer edit. `currentUpdatedAt` is the live version the client should reconcile against. */
export class RecordVersionConflictError extends Error {
  constructor(readonly recordId: string, readonly currentUpdatedAt: string) {
    super(`record was modified since you loaded it (current version ${currentUpdatedAt})`);
    this.name = 'RecordVersionConflictError';
  }
}

// ── Managed types (§7.1 — module-owned spine types) ──────────────────────────────
/** Thrown when a generic record write (create/update/revoke) or a generic redefine targets a MANAGED
 *  object_type — one a platform module owns and writes through its own domain service (goals, and the
 *  spine types that follow). The controller maps this to 403: the records API is the wrong door. */
export class ManagedObjectTypeError extends Error {
  constructor(readonly objectType: string, op: string) {
    super(`object_type "${objectType}" is managed by a platform module — ${op} goes through its own surface, not the records API`);
    this.name = 'ManagedObjectTypeError';
  }
}
