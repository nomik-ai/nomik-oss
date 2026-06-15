// ACTION-APPROVAL-GATE.md — the connector-gate approval surface (data layer).
//
// The workspaces-api PG action_approval ledger: every gated connector action,
// all statuses, each with its full audit trail. This hook powers BOTH the global
// Approvals view (actionable list) AND the red-dot pending badge — so connector
// approvals get the same first-class operator UX as the KV board approvals,
// instead of living on a disconnected island.

import { useCallback, useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { ApprovalRecord } from '@nomik/platform'
import { withAuth } from '@/shared/api/auth-headers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { noScopeBleed } from '@/shared/lib/scopeTransition'
import { useSharedBoard } from './boardContext'

const KEY = (workspaceId: string) => ['action-approvals', workspaceId] as const

async function fetchApprovals(workspaceId: string): Promise<ApprovalRecord[]> {
  const res = await fetch(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/approvals?status=all`,
    { headers: withAuth() },
  )
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; data?: { approvals?: ApprovalRecord[] }; detail?: string; error?: { message?: string } }
    | null
  if (!res.ok || !body?.success) {
    throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
  }
  return body.data?.approvals ?? []
}

/** Full connector-gate ledger for the active workspace (all statuses, newest
 *  first). Polls so a resolution elsewhere (or an agent tripping the gate)
 *  reflects without a reload. R9 — aligned to the workspace safety-net cadence
 *  (20s). The live board WS pushes individual approval state-change frames (the
 *  transition fan-out, merged via useUnifiedApprovals); this poll is just the
 *  catch-up net for missed events / cross-tab consistency. */
export function useApprovals() {
  const workspaceId = useActiveWorkspaceId()
  return useQuery({
    enabled: !!workspaceId,
    queryKey: KEY(workspaceId ?? ''),
    queryFn: () => fetchApprovals(workspaceId as string),
    refetchInterval: 20_000,
    // Sensitive/actionable — never show the prior workspace's pending approvals
    // (with live resolve buttons) for a frame during a switch. See noScopeBleed.
    placeholderData: noScopeBleed,
  })
}

/** NDB-0 (approval KV→PG drain) — ONE ledger. Every approval (connector gates AND
 *  hire/workflow/adhoc) lives in PG `action_approval`; the old `_src` provenance tag
 *  (which routed resolves to two backends) is gone with the second backend. */
export type UnifiedApproval = ApprovalRecord

/** Epoch-ms of an approval's LAST transition (max of every stamped lifecycle timestamp, falling
 *  back to createdAt). The dedup key for "which copy is freshest" — a terminal flip (failedAt /
 *  executedAt / decidedAt) is always later than the createdAt a stale pending copy carries. */
export function lastActivityAt(a: ApprovalRecord): number {
  let max = 0
  for (const ts of [a.createdAt, a.decidedAt, a.executedAt, a.failedAt, a.expiredAt, a.cancelledAt]) {
    if (!ts) continue
    const t = Date.parse(ts)
    if (!Number.isNaN(t) && t > max) max = t
  }
  return max
}

/** Collapse two approval sources (live board feed + PG poll) into ONE record per id, the FRESHEST
 *  transition winning in BOTH directions. Pure + exported for the gate. The old "board always
 *  wins" let a stale `pending` board remnant mask a terminal PG state, so a `failed`/expired card
 *  rendered "Awaiting your decision" and did NOTHING on click. Board order is preserved (insertion
 *  order), so just-resolved rows still surface where they were. */
export function mergeFreshestApprovals(
  board: readonly ApprovalRecord[],
  pg: readonly ApprovalRecord[],
): ApprovalRecord[] {
  const byId = new Map<string, ApprovalRecord>()
  for (const a of [...board, ...pg]) {
    const prev = byId.get(a.id)
    if (!prev || lastActivityAt(a) >= lastActivityAt(prev)) byId.set(a.id, a)
  }
  return [...byId.values()]
}

/** The ONE approval source for the whole UI: the PG ledger (polled, durable) merged
 *  with the live WS feed (board.approvals — BoardService fans the canonical transition
 *  events out, so a new/resolved approval shows instantly between polls). Both carry
 *  the SAME canonical records post-drain, so the merge DEDUPS by id — WS copy wins
 *  (transition-driven, fresher than a ≤20s-old poll). Every approval surface — the nav
 *  badge, the browser-tab badge, the Approvals view — reads from here, so the rule for
 *  "what counts as an approval" lives in exactly one place. */
export function useUnifiedApprovals(): {
  approvals: UnifiedApproval[]
  pendingCount: number
  isLoading: boolean
  isError: boolean
} {
  const { data: pg = [], isLoading, isError } = useApprovals()
  const board = useSharedBoard()
  const approvals = useMemo<UnifiedApproval[]>(
    () => mergeFreshestApprovals(board.approvals, pg),
    [board.approvals, pg],
  )
  const pendingCount = useMemo(
    () => approvals.filter((a) => a.status === 'pending').length,
    [approvals],
  )
  return { approvals, pendingCount, isLoading, isError }
}

/** Live record for a single approval id — reads the SAME freshest-merge (live board
 *  WS feed + PG poll) the global views use, NOT the bare 20s poll. BoardService fans
 *  the canonical `t.<ws>.agents.approval.transition` bus out as `kind:'approval'`
 *  carrying the full record (PG connector gates AND hire/workflow/adhoc), so an inline
 *  `card.approval` now flips in real time (~100ms via the transition push) the moment
 *  it resolves — instead of sitting on the "Approving…" spinner until the next 20s
 *  poll. The poll stays only as a cross-tab / missed-event safety net. Returns null
 *  until/unless found. */
export function useActionApprovalRecord(approvalId: string | undefined): ApprovalRecord | null {
  const { approvals } = useUnifiedApprovals()
  if (!approvalId) return null
  return approvals.find((a) => a.id === approvalId) ?? null
}

export interface ResolveApprovalVars {
  id: string
  decision: 'approve' | 'deny'
  reason?: string
}

/** Resolve a held approval. On approve the platform executes the held action
 *  server-side (D-AG-5); we POST the decision and OPTIMISTICALLY flip the cached
 *  record so the card moves the instant the operator clicks — the WS transition push
 *  confirms within ~100ms and onSettled refetches as the net. This is the one resolve
 *  path the inline chat card AND the global views share. */
export function useResolveApproval() {
  const workspaceId = useActiveWorkspaceId()
  const qc = useQueryClient()
  const mutation = useMutation({
    mutationFn: async ({ id, decision, reason }: ResolveApprovalVars) => {
      if (!workspaceId) throw new Error('No active workspace')
      const res = await fetch(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/approvals/${encodeURIComponent(id)}/resolve`,
        {
          method: 'POST',
          headers: withAuth({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ decision, ...(reason ? { reason } : {}) }),
        },
      )
      const body = (await res.json().catch(() => null)) as
        | { success?: boolean; data?: unknown; detail?: string; error?: { message?: string } }
        | null
      if (!res.ok || !body?.success) throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
      return body.data
    },
    // Optimistic flip — stamp decidedAt=now so the freshest-merge picks this copy
    // over any still-'pending' board remnant (mergeFreshestApprovals). The terminal
    // state (executed/failed for connector carry-out) arrives on the transition push.
    onMutate: async ({ id, decision }: ResolveApprovalVars): Promise<{ prev?: ApprovalRecord[] }> => {
      if (!workspaceId) return {}
      await qc.cancelQueries({ queryKey: KEY(workspaceId) })
      const prev = qc.getQueryData<ApprovalRecord[]>(KEY(workspaceId))
      const now = new Date().toISOString()
      qc.setQueryData<ApprovalRecord[]>(KEY(workspaceId), (old) =>
        (old ?? []).map((a) =>
          a.id === id
            ? ({ ...a, status: decision === 'approve' ? 'approved' : 'denied', decidedAt: now } as ApprovalRecord)
            : a,
        ),
      )
      return { prev }
    },
    onError: (e, _vars, ctx) => {
      // Roll back to the pre-click snapshot — a failed resolve must NOT leave the
      // card wrongly flipped — then surface (a swallowed resolve looks like a no-op).
      if (workspaceId && ctx?.prev) qc.setQueryData(KEY(workspaceId), ctx.prev)
      toast.error((e as Error).message)
    },
    onSuccess: () => {
      if (!workspaceId) return
      // The Goal HUB renders approval rows from its OWN query (useGoalHub) and now resolves them
      // inline — refresh it too so a resolved gate updates immediately, not on the next 15s poll.
      void qc.invalidateQueries({ queryKey: ['goal-hub', workspaceId] })
    },
    // Refetch the durable truth whether we succeeded or rolled back.
    onSettled: () => {
      if (!workspaceId) return
      void qc.invalidateQueries({ queryKey: KEY(workspaceId) })
    },
  })
  // Stable resolver the view calls per-row.
  const resolve = useCallback(
    (id: string, decision: 'approve' | 'deny', reason?: string) => mutation.mutate({ id, decision, reason }),
    [mutation],
  )
  return { resolve, resolvingId: mutation.isPending ? mutation.variables?.id : undefined, isError: mutation.isError }
}

/** Resolve ANY approval — NDB-0: one ledger, one resolver. Every resolve POSTs to
 *  workspaces-api (on approve the platform executes a held connector action
 *  server-side, D-AG-5; judgment gates just record the decision + wake the
 *  requester). Failures surface as a toast; success is silent — the row visibly
 *  moves to the decision log. This is the only resolver any approval view calls. */
export function useResolveAnyApproval(): {
  resolve: (approval: UnifiedApproval, decision: 'approve' | 'deny') => void
  resolvingId: string | undefined
} {
  const { resolve: resolvePg, resolvingId } = useResolveApproval()
  const resolve = useCallback(
    (approval: UnifiedApproval, decision: 'approve' | 'deny') => resolvePg(approval.id, decision),
    [resolvePg],
  )
  return { resolve, resolvingId }
}
