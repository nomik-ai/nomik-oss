// Operational money data layer for the Grants view — the Payments feed + the
// "needs attention" (crash-leaked reservations) list + their resolve verbs.
//
// Workspaces-api exposes:
//   - GET  /v1/workspaces/:ws/payments                      — every signed-mandate payment
//   - GET  /v1/workspaces/:ws/reservations/stale            — flagged, unconfirmed reservations
//   - POST /v1/workspaces/:ws/reservations/:dispatchId/resolve {grantId, outcome}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { withAuth } from '@/shared/api/auth-headers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { noScopeBleed } from '@/shared/lib/scopeTransition'

export interface Payment {
  id: string
  grantId: string
  requesterId: string
  agentDisplayName?: string
  amount: number
  currency?: string
  payee?: string
  connectorKind: string
  actionName: string
  createdAt: string
  reversed: boolean
}

export interface StaleReservation {
  grantId: string
  dispatchId: string
  reservedAt: string
  flaggedAt?: string
  requesterId: string
  agentDisplayName?: string
  amount: number | null
  currency?: string
  payee?: string
  connectorKind?: string
}

async function getJson<T>(path: string, key: string): Promise<T> {
  const res = await fetch(path, { headers: withAuth() })
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; data?: Record<string, unknown>; detail?: string; error?: { message?: string } }
    | null
  if (!res.ok || !body?.success) throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
  return (body.data?.[key] ?? []) as T
}

export function usePayments() {
  const ws = useActiveWorkspaceId()
  return useQuery({
    enabled: !!ws,
    queryKey: ['mandate-payments', ws ?? ''],
    queryFn: () => getJson<Payment[]>(`/v1/workspaces/${encodeURIComponent(ws as string)}/payments`, 'payments'),
    refetchInterval: 30_000,
    // Money figures must not show the prior workspace's payments during a switch.
    placeholderData: noScopeBleed,
  })
}

export function useStaleReservations() {
  const ws = useActiveWorkspaceId()
  return useQuery({
    enabled: !!ws,
    queryKey: ['stale-reservations', ws ?? ''],
    queryFn: () =>
      getJson<StaleReservation[]>(`/v1/workspaces/${encodeURIComponent(ws as string)}/reservations/stale`, 'reservations'),
    refetchInterval: 30_000,
    placeholderData: noScopeBleed,
  })
}

export interface SignMandateBody {
  agentId: string
  connectorKind: string
  actionName: string
  amountCap: number
  windowCap: number
  windowKind: 'day' | 'week' | 'month'
  currency: string
  payeeMatch: { mode: 'allowlist'; payees: string[] }
}

/** Sign a spend mandate (POST /mandates) — authorizes an agent to pay
 *  autonomously up to a cap. Human-only server-side. On success, the new mandate
 *  surfaces in the grants list (source='signed'). */
export function useSignMandate() {
  const ws = useActiveWorkspaceId()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (body: SignMandateBody) => {
      if (!ws) throw new Error('No active workspace')
      const res = await fetch(`/v1/workspaces/${encodeURIComponent(ws)}/mandates`, {
        method: 'POST',
        headers: { ...withAuth(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = (await res.json().catch(() => null)) as { success?: boolean; error?: { message?: string }; detail?: string } | null
      if (!res.ok || !j?.success) throw new Error(j?.detail || j?.error?.message || `Sign failed: HTTP ${res.status}`)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['action-grants', ws ?? ''] }),
  })
}

/** Resolve a flagged reservation after verifying at the provider:
 *  'confirm' (it went through → keep the spend) or 'reverse' (it didn't → refund). */
export function useResolveReservation() {
  const ws = useActiveWorkspaceId()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (vars: { dispatchId: string; grantId: string; outcome: 'confirm' | 'reverse' }) => {
      if (!ws) throw new Error('No active workspace')
      const res = await fetch(
        `/v1/workspaces/${encodeURIComponent(ws)}/reservations/${encodeURIComponent(vars.dispatchId)}/resolve`,
        {
          method: 'POST',
          headers: { ...withAuth(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ grantId: vars.grantId, outcome: vars.outcome }),
        },
      )
      const body = (await res.json().catch(() => null)) as { success?: boolean; detail?: string; error?: { message?: string } } | null
      if (!res.ok || !body?.success) throw new Error(body?.detail || body?.error?.message || `Resolve failed: HTTP ${res.status}`)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['stale-reservations', ws ?? ''] })
      qc.invalidateQueries({ queryKey: ['mandate-payments', ws ?? ''] })
      qc.invalidateQueries({ queryKey: ['action-grants', ws ?? ''] })
    },
  })
}
