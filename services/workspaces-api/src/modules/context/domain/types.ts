// 🟢 DOMAIN LAYER — C0 Context Model: core entity + query shapes (CONTEXT-MODEL §3.1, DC2).
//
// A `Context` is a first-class partition of one person's world — the named-graph node
// that replaces the binary `bucket`. Membership is multi-valued: a record belongs to N
// contexts at once (`record_contexts`). Pure TS — no pg/express here.

/** The five context kinds (CONTEXT-MODEL §3.1). "Pro vs perso" is the degenerate case:
 *  kind:personal|household → Personal, the rest → Professional in the dual-world colouring. */
export const CONTEXT_KINDS = ['personal', 'household', 'venture', 'engagement', 'role'] as const;
export type ContextKind = (typeof CONTEXT_KINDS)[number];

/** Bi-temporal lifecycle (§6). proposed → (owner confirms) → active → dormant → archived.
 *  RD2: discovery lands a context as 'proposed'; nothing is auto-confirmed. */
export const CONTEXT_STATUSES = ['proposed', 'active', 'dormant', 'archived'] as const;
export type ContextStatus = (typeof CONTEXT_STATUSES)[number];

/** Per-context sensitivity ceiling (D5). personal/sensitive default owner-only even inside a
 *  shared workspace (§10.4-a); the projection (F3) clamps to this. */
export const SENSITIVITY_TIERS = ['normal', 'financial', 'personal', 'sensitive'] as const;
export type Sensitivity = (typeof SENSITIVITY_TIERS)[number];

export interface ContextRow {
  id: string;
  ownerPrincipalId: string | null;     // DC1 — the human who owns this world
  kind: ContextKind;
  label: string;
  status: ContextStatus;
  sensitivityDefault: Sensitivity;
  confidence: number | null;           // 0..1 discovery confidence; null = owner-declared
  workspaceRef: string | null;         // RD3 — set if this context also projects into a Team/Org workspace
  mergedInto: string | null;           // merge bookkeeping: archived source → survivor id
  discovery: Record<string, unknown>;  // provenance of the auto-discovery (members · domains · signals)
  validFrom: string;
  validTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ContextFilter {
  status?: ContextStatus;
  kind?: ContextKind;
  /** Default excludes 'archived' (merged-away/forgotten worlds); pass true to include them. */
  includeArchived?: boolean;
}

// ── Discovery (DiscoverContexts output, pre-persistence) ──────────────────────────
// The structural signature a community carries — what its membership domains imply.
export interface ContextSignature {
  domains: string[];        // the cluster's participant domains (deduped)
  hasOwnCompany: boolean;   // a domain matches one of the owner's own company domains → venture
  hasSchool: boolean;       // a domain looks like a school → household
  humanShare: number;       // fraction of domains that are consumer email providers (0..1)
  topics?: string[];        // cheap-tier content signature — the cluster's distinctive subject terms (TF-IDF)
}

/** One resolved participant of a discovered context — name aligned to its address + org domain,
 *  the owner excluded. The legible unit the card renders (a name + who they are, not a raw email). */
export interface ContextPerson {
  name: string;   // resolved display name (the merged sender's identity), never the bare email
  email: string;  // the participant address (lower-cased)
  domain: string; // the address domain — the org they belong to (glf-avocats.com → your lawyer's firm)
}

/** A discovered (proposed) context — the typed output of DiscoverContexts before it is
 *  persisted as a `proposed` ContextRow. Carries the structural evidence for the owner's
 *  one-tap confirm (RD2). No LLM here — the structural label is deterministic; B-lane refines. */
export interface DiscoveredContext {
  kind: ContextKind;
  label: string;
  people: ContextPerson[];  // resolved participants (name+email+domain), aligned, owner-excluded — the card's inside
  emails: string[];         // participant emails (the membership/overlap key, projected off `people`)
  weight: number;           // internal cohesion (sum of in-community edge weight)
  size: number;             // member count
  confidence: number;       // 0..1, always < 1 (stays 'proposed' — F1: low-trust never auto-confirmed)
  signature: ContextSignature;
}

/** Aggregate stats returned alongside discovery, for the honest depth-cue UI (§5.4 / CM4). */
export interface DiscoverySummary {
  contexts: DiscoveredContext[];
  threads: number;
  nodes: number;
  edges: number;
}
