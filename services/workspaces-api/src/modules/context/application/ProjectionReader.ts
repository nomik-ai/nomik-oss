// 🔵 APPLICATION LAYER — F3 Context Model: the projection read PORT.
//
// ProjectContext depends on THIS, never on raw SQL. The Postgres implementation
// (infrastructure/PostgresProjectionReader) is the ONLY place the resolved graph (context_edge)
// + the membership join (record_contexts) + knowledge are read for awareness — the
// `no-raw-graph-access` gate enforces it. Every method is already clamped to the caller's RLS
// workspace; ProjectContext layers the per-scope clamps (sensitivity · §10.4-a · walk) on top.

import type { Sensitivity } from '../domain/types';
import type { Temporal, ProjectedEntity, ProjectedKnowledge } from '../domain/projection';

/** A raw graph edge as read from context_edge (pre-depth-clamp). */
export interface RawEdge {
  id: string;
  subject: string;
  predicate: string;
  object: string | null;
  value: string | null;
  trust: string;
  status: string;
  confidence: number | null;
}

export interface ProjectionReader {
  /** The granted contexts that actually exist + are active + within the sensitivity ceiling +
   *  (when `excludeOwnerOnly`) are NOT personal/sensitive (§10.4-a owner-only). Returns the visible
   *  subset — a granted context that fails any clamp is simply absent (fail-closed). `includeProposed`
   *  (owner-curation only) additionally admits PROPOSED contexts (the dossier of a not-yet-confirmed one). */
  resolveVisibleContexts(contextIds: string[], sensitivityCeiling: Sensitivity, excludeOwnerOnly: boolean, includeProposed?: boolean): Promise<string[]>;

  /** Records belonging to ANY of the given contexts, with their in-scope memberships (breadth read). */
  entitiesInContexts(contextIds: string[], limit?: number): Promise<ProjectedEntity[]>;

  /** Entity metadata for specific records, with each record's contexts intersected with `within`
   *  (the topic-walk read — the visited records). */
  entitiesForRecords(recordIds: string[], within: string[]): Promise<ProjectedEntity[]>;

  /** Edges whose SUBJECT record is in the given contexts (the non-topic breadth read). */
  edgesInContexts(contextIds: string[], temporal: Temporal, limit?: number): Promise<RawEdge[]>;

  /** Edges OUT of the given subject records (one hop of the walk-clamped traversal). */
  edgesFrom(recordIds: string[], temporal: Temporal): Promise<RawEdge[]>;

  /** For each given record, which of the `within` contexts it belongs to (∅ ⇒ out of scope). */
  contextsOf(recordIds: string[], within: string[]): Promise<Map<string, string[]>>;

  /** Knowledge/Memory items tagged with ANY of the given contexts (F4 — recall THROUGH project()).
   *  Untagged items (context_ids = []) are workspace-wide and always visible (no laundering: an
   *  item tagged {A} is NEVER returned for a {B}-only projection). */
  knowledgeInContexts(contextIds: string[], limit?: number): Promise<ProjectedKnowledge[]>;
}
