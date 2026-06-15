// Context Genesis (B2) — FE-side types mirroring the three read surfaces this feature consumes.
//
// The genesis UI reads exactly three endpoints, never the raw graph:
//   1. GET /v1/workspaces/:id/context/sweep      (SSE)  → the live discovery stream  → the dual-world tree
//   2. GET /v1/workspaces/:id/context/project    (read) → the FROZEN awareness lens   → graph · profile · provenance
//   3. GET /v1/workspaces/:id/context/contexts   (read) → the Context Manager list    → world colouring + confirm
//
// These types are the FE half of the frozen contract (docs/specs/CONTEXT-PROJECTION-API.md +
// the B0 sweep event union + the C0 ContextRow). Additive-only — the server invariants never weaken.

// ─────────────────────────────────────────────────────────────────────────────
// 1 · Sweep stream (B0 — domain/sweep.ts SweepEvent + SenderProfile)
// ─────────────────────────────────────────────────────────────────────────────

export type SweepEventType =
  | 'shape' | 'listing' | 'snapshot' | 'reading_bodies' | 'bodies'
  | 'escalation_required' | 'saved' | 'widening' | 'done' | 'error'

/** A classified sender — the collapsed unit the sweep reasons about (thousands, not 184k msgs). */
export interface SenderProfile {
  email: string
  emails: string[]
  domain: string
  name: string
  inbound: number
  outbound: number
  replied: boolean
  bulk: boolean
  firstSeen: number
  lastSeen: number
  role: 'person' | 'organization' | 'bulk'
  bucket: 'personal' | 'business'
  sensitivity: 'normal' | 'financial' | 'personal' | 'sensitive'
  relationRole?: 'personal' | 'customer' | 'vendor' | 'contact' | 'bulk' // PROPOSED — what they are to you
  language?: string // detected dominant language (ISO 639-1-ish, or 'und')
  human: boolean
  noise: boolean
  priority: number
}

/** A staged-scope re-ask (the metadata→readonly ladder, or a per-thread sensitive re-ask). */
export interface EscalationRequest {
  reason: 'deep-read' | 'sensitive'
  scope: string
  sensitivity?: SenderProfile['sensitivity']
  sender?: string
}

/** A progressive sweep event — `type` + `ms` always present; the rest is per-type payload. */
export interface SweepEvent {
  type: SweepEventType
  ms: number
  // shape
  email?: string
  messages?: number
  threads?: number
  // listing / widening
  listed?: number
  window?: string
  widening?: string
  // snapshot / done
  fetched?: number
  totalSenders?: number
  senders?: SenderProfile[]
  myName?: string
  ttfr?: number
  bodiesRead?: number
  escalations?: EscalationRequest[]
  // reading_bodies / bodies
  budget?: number
  done?: number
  total?: number
  // escalation_required
  reason?: EscalationRequest['reason']
  scope?: string
  sensitivity?: SenderProfile['sensitivity']
  sender?: string
  // saved — the durable-checkpoint outcome
  ok?: boolean
  // error / saved-failure
  message?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// 2 · Projection (F3/F4 — the FROZEN ProjectedView)
// ─────────────────────────────────────────────────────────────────────────────

export type Depth = 'coarse' | 'entities' | 'items' | 'facts'
export type Sensitivity = 'normal' | 'financial' | 'personal' | 'sensitive'
export type Temporal = 'current' | 'history'

export interface ProjectionScope {
  contexts?: string[]
  topicRecordId?: string
  depth?: Depth
  sensitivity?: Sensitivity
  temporal?: Temporal
}

export interface ResolvedScope {
  principalId: string
  principalType: 'human' | 'agent'
  contexts: string[]
  topicRecordId: string | null
  depth: Depth
  sensitivityCeiling: Sensitivity
  temporal: Temporal
  ownerPrincipalId: string | null
  excludeOwnerOnly: boolean
}

/** An entity = one record node. NO display label here — labels project from `name`-class edge facts. */
export interface ProjectedEntity {
  recordId: string
  objectType: string
  contexts: string[]
}

/** An edge. `object === null` + `value` set ⇒ a property fact; `object` set ⇒ a relationship. */
export interface ProjectedEdge {
  id: string
  subject: string
  predicate: string
  object: string | null
  value?: string | null
  trust?: string
  status?: string
  confidence?: number | null
}

export interface ProjectedKnowledge {
  id: string
  type: string
  title: string
  contexts: string[]
}

export interface ProjectedView {
  scope: ResolvedScope
  contexts: string[]
  counts: { entities: number; edges: number; knowledge: number }
  entities: ProjectedEntity[]
  edges: ProjectedEdge[]
  knowledge: ProjectedKnowledge[]
  clamp: { contextsDropped: string[]; hopsClamped: number }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3 · Context Manager list (C0 — ContextRow)
// ─────────────────────────────────────────────────────────────────────────────

export type ContextKind = 'personal' | 'household' | 'work' | 'venture' | 'team' | 'client' | 'org'
export type ContextStatus = 'proposed' | 'active' | 'archived'

export interface ContextRow {
  id: string
  ownerPrincipalId: string | null
  kind: ContextKind
  label: string
  status: ContextStatus
  sensitivityDefault: Sensitivity
  confidence: number | null
  workspaceRef: string | null
  mergedInto: string | null
  discovery: Record<string, unknown>
  validFrom: string
  validTo: string | null
  createdAt: string
  updatedAt: string
}

// ─────────────────────────────────────────────────────────────────────────────
// Derived UI models (built by lib/buildWorlds.ts + lib/projectionView.ts)
// ─────────────────────────────────────────────────────────────────────────────

/** The two worlds (D1). `kind: personal|household → personal`, the rest → professional. */
export type World = 'personal' | 'professional'

/** ●○○ → ●●○ → ●●● — honest depth (1 coarse · 2 deepening · 3 deep). */
export type DepthLevel = 1 | 2 | 3

/** One branch of a world's tree (G3) — a derived grouping of classified senders. */
export interface WorldBranch {
  key: string
  label: string
  depth: DepthLevel
  count: number
  entities: string[] // top display names
}

export interface WorldModel {
  world: World
  total: number
  branches: WorldBranch[]
}

/** The whole live dual-world (G3), accumulated from the sweep stream. */
export interface DualWorldModel {
  personal: WorldModel
  professional: WorldModel
  reading: boolean
  sendersRead: number
  totalSenders: number
}

/** A single find in the live ticker (G3) — a real classified sender, with its evidence. */
export interface TickerFind {
  id: string
  name: string
  detail: string
  world: World
}

/** A graph node (G4) — an entity placed in a world, labelled from its `name` fact. */
export interface GraphNode {
  recordId: string
  label: string
  sublabel?: string
  world: World | null
  x: number
  y: number
  r: number
  isYou?: boolean
}

/** A graph relationship edge (G4) — `object` resolved to a placed node. */
export interface GraphLink {
  id: string
  from: string
  to: string
  label: string
  world: World | null
}

export interface GraphModel {
  nodes: GraphNode[]
  links: GraphLink[]
  width: number
  height: number
}

// ─────────────────────────────────────────────────────────────────────────────
// B3 · the needs-you surface + the one gated win (G7) — mirrors the server ThreadIntent + chase shapes
// ─────────────────────────────────────────────────────────────────────────────

export interface ThreadIntent {
  threadId: string
  subject: string
  counterpartEmail: string
  counterpartName: string
  direction: 'reach-out' | 'reach-in'
  ballInCourt: 'you' | 'them'
  idleDays: number
  messageCount: number
  fromHuman: boolean
  priority: number
  act?: string
  state?: string
  valence?: string
  urgency?: string
  sourceMessageId?: string // RFC-822 Message-ID → "open the source in Gmail" deep-link
}

export interface NeedsYouList {
  needsYou: ThreadIntent[]
  admin: ThreadIntent[]
  waitingOnThem: ThreadIntent[]
}

// P3 · the frontier comprehension payload — who-is-who + what's going on, oriented around the owner and
// CITED. Mirrors the server domain/comprehension.ts ThreadComprehensionSchema (kept in lock-step).
export interface Participant {
  name: string
  email?: string | null
  role: string
  side: 'you' | 'counterparty' | 'third_party'
}
export interface ThreadComprehension {
  headline: string
  matter: string
  summary: string
  participants: Participant[]
  counterpart: { name: string; role: string } | null
  act: string
  state: string
  urgency: string
  whoseMove: 'you' | 'them' | 'none'
  money: { amount: number; currency: string; direction: 'owed_to_you' | 'owed_by_you'; what: string } | null
  deadlines: { date: string; what: string }[]
  commitments: { who: string; what: string; due?: string | null }[]
  openQuestions: string[]
  suggestedNextAction: { kind: 'reply' | 'schedule' | 'pay' | 'escalate' | 'none'; draft?: string | null }
  sensitivity: string
  language: string
  evidence: { fact: string; fromMessage: string }[]
  confidence: { overall: number; byField?: Record<string, number> }
}
/** A needs-you item that may carry its fresh frontier comprehension (the rich, cited payload). */
export interface ComprehendedThread extends ThreadIntent {
  comprehension?: ThreadComprehension
}
/** H — a per-counterpart cross-thread digest: the same people's threads assembled into ONE picture. */
export interface RelationshipPicture {
  counterpartEmail: string
  counterpartName: string
  role: string | null
  threadCount: number
  latestSummary: string
  openMoney: { currency: string; direction: 'owed_to_you' | 'owed_by_you'; amount: number }[]
  deadlines: { date: string; what: string }[]
  commitments: { who: string; what: string }[]
  synthesis?: string
}
/** B+C — the engagement dossier: a group's inside (built on the clamped projection + a model narrative). */
export interface Dossier {
  label: string
  headline: string
  whereItStands?: string
  nextMove?: string
  people: { name: string; role?: string }[]
  money: string[]
  deadlines: string[]
  commitments: string[]
  summaries: string[]
  documents: string[]
  mentions: string[]
  comprehended: boolean
}

/** D — "who runs your life": a typed + model-enriched org domain (bank/lawyer/landlord/SaaS/…) with its
 *  company identity and what it is TO the owner. From GET /context/providers (consumer domains excluded). */
export interface Provider {
  domain: string
  name: string
  type: string
  functionInLife: string | null
  industry: string | null
  country: string | null
  confirmed: boolean
}

/** The read-cache the last sweep persisted (GET /needs-you/snapshot) — instant + durable on every open. */
export interface NeedsYouSnapshot {
  needsYou: ComprehendedThread[]
  waitingOnThem: ComprehendedThread[]
  money: { owed?: number; paid?: number; inplay?: number; clients?: number; subs?: number; currency?: string } | null
  comprehended: number
  ts: number
  relationships?: RelationshipPicture[]
}

/** The chase target — the oldest overdue invoice (the FE passes what the sweep surfaced). */
export interface OverdueInvoice {
  invoiceRecordId: string
  invoiceRef?: string
  counterpartName: string
  counterpartEmail: string
  amount: string
  daysOverdue: number
  gmailBindingId: string
  contextSensitivity: Sensitivity
  actingScope?: 'personal' | 'workspace'
  actingAccountEmail?: string
}

export type ChaseResult =
  | { status: 'approval-pending'; approvalId: string; summary: string; preview: { to: string; subject: string; body: string } }
  | { status: 'blocked'; reason: string }

// ─────────────────────────────────────────────────────────────────────────────
// B4 · the discover-&-connect flywheel (G5b) + the living-context feed (CM4)
// ─────────────────────────────────────────────────────────────────────────────

export interface SaasTool {
  name: string
  domain: string
  status: 'active' | 'dormant'
  lastSeenDays: number
  spend: boolean
  connectorKind: string | null
}

export type ContextDeltaType = 'born' | 'grows' | 'supersedes' | 'decays' | 'dormant_tool'

/** One tick in the living-context feed (CM4) — born/grows/supersedes/decays + dormant-subscription. */
export interface ContextDeltaTick {
  type: ContextDeltaType
  label: string
  detail: string
  when?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// CM5 · awareness (the live ContextGrant ledger) + CM7 · access log (F5)
// ─────────────────────────────────────────────────────────────────────────────

export type GrantScopeKind = 'workspace' | 'agent' | 'sub-agent'
export type ActionCoupling = 'read-only' | 'draft' | 'act'

/** A context grant as the CM5 awareness table reads it — mirrors the platform ContextGrant. The dials
 *  it carries (depth · sensitivity · action) are exactly what the projection enforces. */
export interface ContextGrantRow {
  id: string
  fromPrincipalId: string | null
  toScope: { kind: GrantScopeKind; id: string }
  parentGrantId: string | null
  contexts: string[]
  depthCeiling: Depth
  sensitivityCeiling: Sensitivity
  actionCoupling: ActionCoupling
  expiresAt: string | null
  revoked: boolean
}

/** One projection access event (CM7, F5 access-log) as the audit endpoint returns it. `ctx` carries the
 *  projection's shape — principalType · contexts · topic · counts (depth/sensitivity when present). */
export interface AccessLogEntry {
  id: string
  principalId: string | null
  primitive: string
  ctx: Record<string, unknown>
  outcome: string | null
  createdAt: string
}

/** One projected profile property (G5) — bucket · sensitivity · confidence · source. */
export interface ProfileProperty {
  id: string
  subjectRecordId: string
  predicate: string
  value: string
  world: World | null
  sensitivity: Sensitivity
  confidence: number | null
  trust?: string
  status?: string
}
