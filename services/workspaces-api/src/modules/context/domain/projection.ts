// 🟢 DOMAIN LAYER — F3/F4 Context Model: the projection scope + view (CONTEXT-MODEL §4, DC8).
//
// `project(graph, scope)` is the SINGLE read path. Awareness is a function of SCOPE, never a
// per-agent config. This file holds the pure scope/view types + `deriveScope` + the five-dial
// helpers. The projection itself (ProjectContext) is fail-closed (no scope → nothing) and
// graph-walk-clamped (every hop re-checks context membership) — see §10.1 F3.

import type { Sensitivity } from './types';

/** Depth dial (§4.2) — coarse summary ↔ entities ↔ items ↔ raw facts. */
export type Depth = 'coarse' | 'entities' | 'items' | 'facts';
/** Temporal dial — current-only ↔ full history. */
export type Temporal = 'current' | 'history';

const DEPTH_ORDER: readonly Depth[] = ['coarse', 'entities', 'items', 'facts'];
const SENSITIVITY_ORDER: readonly Sensitivity[] = ['normal', 'financial', 'personal', 'sensitive'];

export const depthAtLeast = (d: Depth, min: Depth): boolean => DEPTH_ORDER.indexOf(d) >= DEPTH_ORDER.indexOf(min);
export const withinSensitivity = (s: Sensitivity, ceiling: Sensitivity): boolean =>
  SENSITIVITY_ORDER.indexOf(s) <= SENSITIVITY_ORDER.indexOf(ceiling);

export interface ProjectionPrincipal {
  id: string;
  type: 'human' | 'agent';
}

/** The grant the projection enforces (a context-scoped Mandate; F5/F6 derives it from stored
 *  ContextGrants — for F3/F4 the caller passes it). The five dials live here. */
export interface Mandate {
  /** Breadth — the context ids in reach. EMPTY ⇒ the projection sees nothing (fail-closed). */
  contexts: string[];
  depthCeiling?: Depth;             // default 'items'
  sensitivityCeiling?: Sensitivity; // default 'financial'
  temporal?: Temporal;              // default 'current'
  /** Who owns the graph — personal/sensitive contexts are owner-only even from the owner's own
   *  agents (§10.4-a); a principal that is not this owner never sees them. */
  ownerPrincipalId?: string | null;
  /** OWNER CURATION ONLY — include PROPOSED (not-yet-confirmed) contexts in the projection. The owner
   *  opening a freshly-swept context's dossier must see inside it to decide. Honored only for the human
   *  owner (deriveScope gates it on isOwner); agents NEVER project proposed contexts (RD2, fail-closed). */
  includeProposed?: boolean;
}

export interface ProjectInput {
  principal: ProjectionPrincipal;       // WHO is asking
  topic?: { recordId: string } | null;  // WHAT — the spotlight; the walk starts here
  mandate: Mandate;                     // WHY — the grant + the dials
}

export interface ResolvedScope {
  principalId: string;
  principalType: 'human' | 'agent';
  contexts: string[];
  topicRecordId: string | null;
  depth: Depth;
  sensitivityCeiling: Sensitivity;
  temporal: Temporal;
  ownerPrincipalId: string | null;
  /** True when the principal is NOT the graph owner → personal/sensitive contexts are excluded
   *  (§10.4-a owner-only), even when granted. */
  excludeOwnerOnly: boolean;
  /** Owner-curation: also project PROPOSED contexts (the dossier of a not-yet-confirmed context). Only
   *  ever true for the human owner — agents are fail-closed to active contexts. */
  includeProposed: boolean;
}

/** deriveScope(principal, place, topic, mandate) → the resolved five-dial scope (§4.1). `place`
 *  (the workspace) is already the RLS tenant wall, so it is implicit in the bound GUC. */
export function deriveScope(input: ProjectInput): ResolvedScope {
  const m = input.mandate;
  const isOwner = !!m.ownerPrincipalId && input.principal.id === m.ownerPrincipalId && input.principal.type === 'human';
  return {
    principalId: input.principal.id,
    principalType: input.principal.type,
    contexts: [...new Set((m.contexts ?? []).filter(Boolean))],
    topicRecordId: input.topic?.recordId ?? null,
    depth: m.depthCeiling ?? 'items',
    sensitivityCeiling: m.sensitivityCeiling ?? 'financial',
    temporal: m.temporal ?? 'current',
    ownerPrincipalId: m.ownerPrincipalId ?? null,
    excludeOwnerOnly: !isOwner,
    includeProposed: isOwner && !!m.includeProposed, // owner-only; agents are fail-closed to active
  };
}

// ── The projected view — what a scope is allowed and meant to see right now ──────────
export interface ProjectedEntity {
  recordId: string;
  objectType: string;
  contexts: string[];   // the in-scope contexts this entity belongs to
}

export interface ProjectedEdge {
  id: string;
  subject: string;
  predicate: string;
  object: string | null;
  /** facts-depth only — the raw fact value + provenance. Omitted below 'facts' depth. */
  value?: string | null;
  trust?: string;
  status?: string;
  confidence?: number | null;
}

export interface ProjectedKnowledge {
  id: string;
  type: string;
  title: string;
  contexts: string[];
}

export interface ProjectedView {
  scope: ResolvedScope;
  /** The VISIBLE contexts — the granted set after the sensitivity ceiling + §10.4-a owner-only clamp. */
  contexts: string[];
  counts: { entities: number; edges: number; knowledge: number };
  entities: ProjectedEntity[];     // depth ≥ entities
  edges: ProjectedEdge[];          // depth ≥ items (walk-clamped from the topic)
  knowledge: ProjectedKnowledge[]; // F4 — recalled THROUGH the projection, clamped to visible contexts
  /** Legibility — what the clamp removed (the lens chip + access-log read off this). */
  clamp: { contextsDropped: string[]; hopsClamped: number };
}

/** The empty, fail-closed view — returned when no scope/contexts are in reach (DC8). */
export function emptyView(scope: ResolvedScope, contextsDropped: string[] = []): ProjectedView {
  return {
    scope,
    contexts: [],
    counts: { entities: 0, edges: 0, knowledge: 0 },
    entities: [],
    edges: [],
    knowledge: [],
    clamp: { contextsDropped, hopsClamped: 0 },
  };
}
