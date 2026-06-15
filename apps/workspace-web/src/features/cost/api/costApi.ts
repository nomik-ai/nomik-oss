// Wire client for the cost-dashboard read (next-UX P3, frame f16). The cost surface is workspace-flat
// (scoped by the X-Workspace-Id header, no :wsId in the path). Its router defines '/api/usage' but is
// MOUNTED at '/v1' (workspaces-api server.ts) — so the real path is '/v1/api/usage/*'. Same envelope +
// authed fetch as the rest of workspaces-api. (Dev: vite.config.ts proxies /v1/api/usage → :3103.)

import type { CapWindowSnapshot, CostRollup, RollupParams } from './types'

class CostApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
  }
}

async function call<T>(path: string, workspaceId: string): Promise<T> {
  const headers = new Headers({ 'X-Workspace-Id': workspaceId })
  const res = await fetch(path, { headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty / non-JSON */ }
  const envelope = body as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    throw new CostApiError(res.status, envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`, body)
  }
  return envelope.data as T
}

export const costApi = {
  /** Pre-aggregated spend off cost_rollup, optionally grouped by agent | model | day | goal. */
  rollup: (wsId: string, params: RollupParams = {}) => {
    const q = new URLSearchParams()
    if (params.from) q.set('from', params.from)
    if (params.to) q.set('to', params.to)
    if (params.groupBy) q.set('groupBy', params.groupBy)
    const qs = q.toString()
    return call<{ usage: CostRollup }>(`/v1/api/usage/rollup${qs ? `?${qs}` : ''}`, wsId).then((d) => d.usage)
  },
  /** The cap gauges — every enabled cap window classified ok|soft|hard (frame f16). */
  caps: (wsId: string) =>
    call<{ caps: CapWindowSnapshot[] }>(`/v1/api/usage/caps`, wsId).then((d) => d.caps),
}
