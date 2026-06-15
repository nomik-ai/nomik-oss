import { workspaceApiClient } from '@/shared/api/client'
import type { Review } from '../types'

export interface ReviewLogPage {
  reviews: Review[]
  /** Opaque keyset cursor for the next (older) page; null when exhausted. */
  nextCursor: string | null
}

// Reader for the review-tier data-access log → GET /v1/workspaces/:id/review-log.
// Self-scoped server-side (an operator sees the whole workspace's trail). Keyset
// paginated: pass the previous page's `nextCursor` to fetch the next batch.
export const reviewLogClient = {
  async list(workspaceId: string, opts?: { cursor?: string | null; limit?: number }): Promise<ReviewLogPage> {
    const params = new URLSearchParams()
    if (opts?.cursor) params.set('cursor', opts.cursor)
    if (opts?.limit) params.set('limit', String(opts.limit))
    const qs = params.toString()
    const res = await workspaceApiClient.get<{ data: ReviewLogPage }>(
      `/v1/workspaces/${workspaceId}/review-log${qs ? `?${qs}` : ''}`,
    )
    return { reviews: res.data?.data?.reviews ?? [], nextCursor: res.data?.data?.nextCursor ?? null }
  },
}
