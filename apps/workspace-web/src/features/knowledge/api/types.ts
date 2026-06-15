// Wire types for the Knowledge (org-brain) surface. Mirror the workspaces-api
// domain types (services/workspaces-api/src/modules/knowledge/domain/types.ts),
// with Date fields arriving as ISO strings over JSON.

export type KnowledgeType = 'memory' | 'learning' | 'gotcha' | 'skill' | 'standard' | 'retro'
export type KnowledgeScope = 'agent' | 'workspace' | 'fleet'
// 'superseded' — the S2 dedup ladder's audit lineage (browse-only; recall stays active-only).
export type KnowledgeStatus = 'active' | 'retired' | 'superseded'
export type PromotionStatus = 'pending' | 'approved' | 'denied'
export type PromotionDecision = 'approve' | 'deny'
// S7 procedural trust — server-derived only (write-time scope + promotion lift).
export type KnowledgeProvenance = 'self_unverified' | 'human_reviewed'

// Only these are author-able from the human UI; `standard` is reachable only via
// the promotion path (the API rejects a direct write of type=standard).
export const WRITABLE_TYPES: KnowledgeType[] = ['memory', 'learning', 'gotcha', 'skill', 'retro']
// learning|gotcha|skill can be proposed for promotion to a standard.
export const PROMOTABLE_TYPES: KnowledgeType[] = ['learning', 'gotcha', 'skill']

export interface KnowledgeItem {
  id: string
  workspaceId: string
  type: KnowledgeType
  scope: KnowledgeScope
  agentId: string | null
  title: string | null
  body: string
  tags: string[]
  status: KnowledgeStatus
  createdByPrincipalId: string | null
  createdAt: string
  retiredAt: string | null
  /** Skills only: the catalog version + RULES-block hash this row was seeded from. */
  skillVersion: number | null
  rulesHash: string | null
  /** S7 trust badge (reliability % + provenance chip). */
  trust: number
  provenance: KnowledgeProvenance
  /** S2 lineage — non-null on superseded rows ("Replaced by …"). */
  supersededBy: string | null
  /** S3 decay signals (recency / use count / intrinsic weight). */
  lastAccessedAt: string | null
  accessCount: number
  importance: number
  /** next-UX P2 — goal attribution. */
  goalId: string | null
}

// Browse-list row — body replaced by a server-trimmed snippet.
export interface KnowledgeItemSummary {
  id: string
  type: KnowledgeType
  scope: KnowledgeScope
  agentId: string | null
  title: string | null
  snippet: string
  tags: string[]
  status: KnowledgeStatus
  createdByPrincipalId: string | null
  createdAt: string
  skillVersion: number | null
  rulesHash: string | null
  trust: number
  provenance: KnowledgeProvenance
  supersededBy: string | null
  lastAccessedAt: string | null
  accessCount: number
  importance: number
  goalId: string | null
}

export interface KnowledgeCursor {
  createdAt: string
  id: string
}

export interface KnowledgeItemPage {
  items: KnowledgeItemSummary[]
  nextCursor: KnowledgeCursor | null
}

export interface KnowledgeHit {
  item: KnowledgeItem
  score: number
}

export interface KnowledgePromotion {
  id: string
  workspaceId: string
  learningId: string
  rationale: string
  status: PromotionStatus
  proposedByPrincipalId: string | null
  proposedAt: string
  reviewerPrincipalId: string | null
  resolvedAt: string | null
}

export interface PromotionWithItem extends KnowledgePromotion {
  item: {
    type: KnowledgeType
    title: string | null
    snippet: string
    /** Ladder context — derives the rung target (workspace canon vs fleet-wide). */
    scope: KnowledgeScope
    status: KnowledgeStatus
    /** S2 lineage — non-null when the source row was superseded after the proposal. */
    supersededBy: string | null
  } | null
}

export interface CreateKnowledgeBody {
  type: KnowledgeType
  body: string
  title?: string | null
  tags?: string[]
  scope?: KnowledgeScope
}

export interface UpdateKnowledgeBody {
  title?: string | null
  body?: string
  tags?: string[]
}

export type KnowledgeCounts = Partial<Record<KnowledgeType, number>>
