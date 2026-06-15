// Wire client for the Knowledge (org-brain) HTTP surface on workspaces-api.
// Same envelope as the rest of workspaces-api: `{ success, data, error,
// metadata }` per ApiResponse, problem+json on error. Uses the global
// authed-fetch shim (Authorization + silent refresh) and adds X-Workspace-Id as
// a defense-in-depth header (matches workflowsApi), even though wsId is in the URL.

import type {
  CreateKnowledgeBody,
  KnowledgeCounts,
  KnowledgeHit,
  KnowledgeItem,
  KnowledgeItemPage,
  KnowledgeCursor,
  KnowledgeScope,
  KnowledgeStatus,
  KnowledgeType,
  PromotionDecision,
  PromotionStatus,
  PromotionWithItem,
  UpdateKnowledgeBody,
} from './types'

class KnowledgeApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
    this.name = 'KnowledgeApiError'
  }
}

async function call<T>(path: string, init: RequestInit | undefined, workspaceId: string): Promise<T> {
  const headers = new Headers(init?.headers ?? {})
  if (!headers.has('X-Workspace-Id')) headers.set('X-Workspace-Id', workspaceId)
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await fetch(path, { ...init, headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty / non-JSON */ }
  const envelope = body as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    const message = envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`
    throw new KnowledgeApiError(res.status, message, body)
  }
  return envelope.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/knowledge`

export interface ListParams {
  type?: KnowledgeType
  status?: KnowledgeStatus
  scope?: KnowledgeScope
  limit?: number
  cursor?: KnowledgeCursor | null
}

export const knowledgeApi = {
  // Hybrid (FTS + vector) search. Empty `q` returns no hits by design — the
  // engine abstains rather than dump everything; the browse list is the
  // no-query path.
  search: (wsId: string, opts: { q: string; type?: KnowledgeType; k?: number }) => {
    const p = new URLSearchParams({ q: opts.q })
    if (opts.type) p.set('type', opts.type)
    if (opts.k) p.set('k', String(opts.k))
    return call<{ hits: KnowledgeHit[]; count: number }>(`${base(wsId)}/search?${p.toString()}`, undefined, wsId)
  },

  list: (wsId: string, params: ListParams = {}) => {
    const p = new URLSearchParams()
    if (params.type) p.set('type', params.type)
    if (params.status) p.set('status', params.status)
    if (params.scope) p.set('scope', params.scope)
    if (params.limit) p.set('limit', String(params.limit))
    if (params.cursor) {
      p.set('cursor_ts', params.cursor.createdAt)
      p.set('cursor_id', params.cursor.id)
    }
    const qs = p.toString()
    return call<KnowledgeItemPage>(`${base(wsId)}${qs ? `?${qs}` : ''}`, undefined, wsId)
  },

  counts: (wsId: string, status: KnowledgeStatus = 'active') =>
    call<{ counts: KnowledgeCounts }>(`${base(wsId)}/counts?status=${status}`, undefined, wsId)
      .then((d) => d.counts),

  get: (wsId: string, itemId: string) =>
    call<{ item: KnowledgeItem }>(`${base(wsId)}/${encodeURIComponent(itemId)}`, undefined, wsId)
      .then((d) => d.item),

  create: (wsId: string, body: CreateKnowledgeBody) =>
    call<{ item: KnowledgeItem }>(base(wsId), { method: 'POST', body: JSON.stringify(body) }, wsId)
      .then((d) => d.item),

  update: (wsId: string, itemId: string, patch: UpdateKnowledgeBody) =>
    call<{ item: KnowledgeItem }>(
      `${base(wsId)}/${encodeURIComponent(itemId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      wsId,
    ).then((d) => d.item),

  retire: (wsId: string, itemId: string) =>
    call<{ retired: true }>(
      `${base(wsId)}/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
      wsId,
    ),

  // ── Promotions (review → canon) ───────────────────────────────────────────
  listPromotions: (wsId: string, status: PromotionStatus = 'pending') =>
    call<{ promotions: PromotionWithItem[] }>(`${base(wsId)}/promotions?status=${status}`, undefined, wsId)
      .then((d) => d.promotions),

  propose: (wsId: string, body: { learningId: string; rationale: string }) =>
    call<{ promotion: PromotionWithItem }>(
      `${base(wsId)}/promotions`,
      { method: 'POST', body: JSON.stringify(body) },
      wsId,
    ).then((d) => d.promotion),

  resolvePromotion: (wsId: string, promotionId: string, decision: PromotionDecision) =>
    call<{ promotion: PromotionWithItem; standard?: KnowledgeItem }>(
      `${base(wsId)}/promotions/${encodeURIComponent(promotionId)}/${decision}`,
      { method: 'POST' },
      wsId,
    ),
}

export { KnowledgeApiError }
