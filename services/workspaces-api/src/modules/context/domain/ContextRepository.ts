// 🟢 DOMAIN LAYER — C0 Context Model persistence contract.
//
// `PostgresContextRepository` (infrastructure) implements it; consumers (the use cases +
// ContextController) type their dependency as THIS interface. Pure TS — no pg/express.
// Every method runs under the request's `app.current_workspace` GUC (FORCE RLS is the
// tenant fence); merge/split are transactional in the implementation so memberships
// re-propagate atomically.

import type { ContextRow, ContextFilter, ContextKind, Sensitivity, ContextStatus } from './types';

export interface CreateContextInput {
  kind: ContextKind;
  label: string;
  status?: ContextStatus;              // default 'proposed' (discovery) or 'active' (owner create)
  sensitivityDefault?: Sensitivity;    // default 'normal'
  confidence?: number | null;
  workspaceRef?: string | null;
  discovery?: Record<string, unknown>;
  ownerPrincipalId?: string | null;    // DC1
  principalId?: string | null;         // created_by
}

export interface UpdateContextPatch {
  label?: string;
  kind?: ContextKind;
  status?: ContextStatus;              // confirm (proposed→active), reactivate (dormant→active), …
  sensitivityDefault?: Sensitivity;
  confidence?: number | null;
  workspaceRef?: string | null;
  discovery?: Record<string, unknown>; // refresh the discovered inside (people/topics) when re-swept (grows/supersedes)
}

export interface ContextRepository {
  // ── Context node CRUD ────────────────────────────────────────────────────────
  createContext(input: CreateContextInput): Promise<ContextRow>;
  getContext(id: string): Promise<ContextRow | null>;
  /** Live (non-archived) context whose label matches case-insensitively — discovery idempotency. */
  findLiveByLabel(label: string): Promise<ContextRow | null>;
  listContexts(filter?: ContextFilter): Promise<ContextRow[]>;
  updateContext(id: string, patch: UpdateContextPatch): Promise<ContextRow | null>;
  /** Bi-temporal close: status→archived (or dormant), stamp valid_to. Returns the closed row. */
  closeContext(id: string, to: 'dormant' | 'archived'): Promise<ContextRow | null>;

  // ── Multi-membership (= contexts[] on records) ────────────────────────────────
  /** Tag a record into a context. INSERT…SELECT proves BOTH endpoints are in this workspace
   *  (FK checks bypass RLS, so the fence is enforced in SQL — mirrors record_link). */
  addMembership(recordId: string, contextId: string, principalId?: string | null): Promise<{ created: boolean }>;
  removeMembership(recordId: string, contextId: string): Promise<boolean>;
  /** Replace a record's full membership set in one transaction (idempotent). */
  setRecordContexts(recordId: string, contextIds: string[], principalId?: string | null): Promise<void>;
  listContextsForRecord(recordId: string): Promise<ContextRow[]>;
  listRecordIdsInContext(contextId: string, opts?: { limit?: number }): Promise<string[]>;
  countMemberships(contextId: string): Promise<number>;

  // ── F3 grant resolution (which contexts a principal may PROJECT — the lens, not the graph) ──
  /** Active contexts owned by this principal (the owner's whole graph). */
  listActiveContextIdsOwnedBy(ownerPrincipalId: string): Promise<string[]>;
  /** Owner-curation set: active AND proposed contexts owned by this principal (the dossier of a
   *  not-yet-confirmed context). Never used for agent awareness — that stays active-only. */
  listCuratableContextIdsOwnedBy(ownerPrincipalId: string): Promise<string[]>;
  /** Active contexts a record belongs to — the topic-derived agent lens (RD4: earn it from the topic). */
  listActiveContextIdsForRecord(recordId: string): Promise<string[]>;
  /** The single owner of a set of contexts (for the §10.4-a owner clamp); null if 0 or >1 owners. */
  resolveContextOwner(contextIds: string[]): Promise<string | null>;

  // ── Merge / split — the core owner verbs (CM3), re-propagate memberships atomically ──
  /** Move every membership of `sourceId` to `targetId` (dedup), then archive the source
   *  (status='archived', merged_into=target). Returns moved count + the survivor, or null
   *  if either context is missing in this workspace. */
  mergeContexts(sourceId: string, targetId: string): Promise<{ movedMemberships: number; target: ContextRow } | null>;
  /** Create `created` then move the given recordIds' membership from `sourceId` into it. The
   *  rest stay in source. Returns the new context + moved count, or null if source is missing. */
  splitContext(
    sourceId: string,
    input: { label: string; kind?: ContextKind; sensitivityDefault?: Sensitivity; recordIds: string[]; ownerPrincipalId?: string | null; principalId?: string | null },
  ): Promise<{ created: ContextRow; movedMemberships: number } | null>;

  // ── Genesis reset (destructive) — wipe this workspace's genesis-derived graph + rebuildable
  //    caches so the onboarding sweep re-runs from scratch. Mirrors the `genesis:reset` CLI's
  //    target set (+ the comprehension/distilled-body/snapshot/domain-type caches). One atomic
  //    transaction, every statement workspace-scoped (RLS GUC + explicit workspace_id). Returns
  //    the per-table deleted counts. Owner-gated at the route. ──
  resetGenesis(): Promise<{ table: string; deleted: number }[]>;

  // ── Owner relation-role override (CM3) — "what they are to you", corrected by the owner. The structural
  //    classifier proposes; this is the durable per-email verdict that beats the derivation (mig 244,
  //    mirrors the domain-type lexicon). ──
  listRelationOverrides(): Promise<{ email: string; relationRole: string }[]>;
  setRelationOverride(email: string, relationRole: string, principalId?: string | null): Promise<void>;
}
