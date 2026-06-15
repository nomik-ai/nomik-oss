// React Query v5 data layer for the Knowledge surface. One module: the feature
// is small and the hooks share a query-key namespace + invalidation graph.

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query'
import { knowledgeApi, type ListParams } from '../api/knowledgeApi'
import type {
  CreateKnowledgeBody,
  KnowledgeCursor,
  KnowledgeItemPage,
  KnowledgeStatus,
  KnowledgeType,
  PromotionDecision,
  PromotionStatus,
  UpdateKnowledgeBody,
} from '../api/types'

// Shared key root so a single invalidate({ queryKey: ['knowledge', wsId] })
// refreshes every list/count/search/promotion view for the workspace.
const root = (wsId: string) => ['knowledge', wsId] as const

const PAGE_SIZE = 30

export function useKnowledgeCounts(wsId: string, status: KnowledgeStatus = 'active') {
  return useQuery({
    queryKey: [...root(wsId), 'counts', status],
    queryFn: () => knowledgeApi.counts(wsId, status),
    enabled: Boolean(wsId),
    staleTime: 15_000,
  })
}

// Browse — infinite keyset list filtered by type/status/scope. The Intersection
// observer in the browser drives fetchNextPage.
export function useKnowledgeList(
  wsId: string,
  filter: Omit<ListParams, 'cursor' | 'limit'> = {},
) {
  const { type, status = 'active', scope } = filter
  return useInfiniteQuery<
    KnowledgeItemPage,
    Error,
    InfiniteData<KnowledgeItemPage, KnowledgeCursor | null>,
    readonly unknown[],
    KnowledgeCursor | null
  >({
    queryKey: [...root(wsId), 'list', type ?? 'all', status, scope ?? 'any'],
    queryFn: ({ pageParam }) =>
      knowledgeApi.list(wsId, { type, status, scope, cursor: pageParam, limit: PAGE_SIZE }),
    initialPageParam: null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: Boolean(wsId),
    staleTime: 10_000,
  })
}

// Hybrid search — disabled until the query is non-trivial so we don't fire a
// request per keystroke for an empty box (the engine would abstain anyway).
export function useKnowledgeSearch(wsId: string, q: string, type?: KnowledgeType) {
  const trimmed = q.trim()
  return useQuery({
    queryKey: [...root(wsId), 'search', trimmed, type ?? 'all'],
    queryFn: () => knowledgeApi.search(wsId, { q: trimmed, type }),
    enabled: Boolean(wsId) && trimmed.length >= 2,
    staleTime: 10_000,
  })
}

export function useKnowledgeItem(wsId: string, itemId: string | undefined) {
  return useQuery({
    queryKey: [...root(wsId), 'item', itemId ?? ''],
    queryFn: () => knowledgeApi.get(wsId, itemId!),
    enabled: Boolean(wsId) && Boolean(itemId),
  })
}

export function useCreateKnowledge(wsId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateKnowledgeBody) => knowledgeApi.create(wsId, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [...root(wsId), 'list'] })
      void qc.invalidateQueries({ queryKey: [...root(wsId), 'counts'] })
    },
  })
}

export function useUpdateKnowledge(wsId: string, itemId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (patch: UpdateKnowledgeBody) => knowledgeApi.update(wsId, itemId, patch),
    onSuccess: (item) => {
      qc.setQueryData([...root(wsId), 'item', itemId], item)
      void qc.invalidateQueries({ queryKey: [...root(wsId), 'list'] })
    },
  })
}

export function useRetireKnowledge(wsId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (itemId: string) => knowledgeApi.retire(wsId, itemId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [...root(wsId), 'list'] })
      void qc.invalidateQueries({ queryKey: [...root(wsId), 'counts'] })
    },
  })
}

export function usePromotionQueue(wsId: string, status: PromotionStatus = 'pending') {
  return useQuery({
    queryKey: [...root(wsId), 'promotions', status],
    queryFn: () => knowledgeApi.listPromotions(wsId, status),
    enabled: Boolean(wsId),
    staleTime: 10_000,
  })
}

export function useProposePromotion(wsId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: { learningId: string; rationale: string }) => knowledgeApi.propose(wsId, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: [...root(wsId), 'promotions'] })
    },
  })
}

export function useResolvePromotion(wsId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (args: { promotionId: string; decision: PromotionDecision }) =>
      knowledgeApi.resolvePromotion(wsId, args.promotionId, args.decision),
    onSuccess: () => {
      // approve flips a learning → standard: refresh promotions + the type
      // tree (counts/list) so the moved item lands in Standards immediately.
      void qc.invalidateQueries({ queryKey: root(wsId) })
    },
  })
}
