// Wire client for the goal CRUD surface (next-UX P2). Same envelope + authed-fetch shim as the
// rest of workspaces-api; X-Workspace-Id is defense-in-depth on top of the path's :wsId.

import type { Goal, GoalHub, GoalRollup, SubtreeRollup, MetricReading, BoundaryState, MetricState, CreateGoalInput, UpdateGoalInput, CloseGoalInput, GoalStatus, GoalKind } from './types'

/** The single-goal detail envelope — the goal plus its two live, server-computed states. */
export interface GoalDetail { goal: Goal; boundaryState: BoundaryState | null; metricState: MetricState | null }

class GoalsApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: unknown) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit, workspaceId?: string): Promise<T> {
  const headers = new Headers(init?.headers ?? {})
  if (workspaceId && !headers.has('X-Workspace-Id')) headers.set('X-Workspace-Id', workspaceId)
  if (init?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const res = await fetch(path, { ...init, headers, credentials: 'include' })
  let body: unknown = null
  try { body = await res.json() } catch { /* tolerate empty / non-JSON */ }
  const envelope = body as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !envelope?.success) {
    throw new GoalsApiError(res.status, envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`, body)
  }
  return envelope.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/goals`

export interface ListGoalsParams {
  status?: GoalStatus
  /** 'root' → top-level only; a goal id → that goal's sub-goals; omitted → all. */
  parent?: string
  /** 'project' → containers only; 'goal' → leaves only; omitted → both. */
  kind?: GoalKind
}

export const goalsApi = {
  list: (wsId: string, params?: ListGoalsParams) => {
    const q = new URLSearchParams()
    if (params?.status) q.set('status', params.status)
    if (params?.parent) q.set('parent', params.parent)
    if (params?.kind) q.set('kind', params.kind)
    const qs = q.toString()
    return call<{ goals: Goal[] }>(`${base(wsId)}${qs ? `?${qs}` : ''}`, undefined, wsId).then((d) => d.goals)
  },

  rollups: (wsId: string) =>
    call<{ rollups: GoalRollup[] }>(`${base(wsId)}/rollups`, undefined, wsId).then((d) => d.rollups),

  /** The HUB read (frame #f9) — windows + feed over the goal_id spine, one round-trip. */
  hub: (wsId: string, id: string) =>
    call<{ hub: GoalHub }>(`${base(wsId)}/${encodeURIComponent(id)}/hub`, undefined, wsId).then((d) => d.hub),

  /** The recursive container rollup — this goal/project's subtree (own + all descendants) aggregated. */
  subtreeRollup: (wsId: string, id: string) =>
    call<{ rollup: SubtreeRollup }>(`${base(wsId)}/${encodeURIComponent(id)}/rollup`, undefined, wsId).then((d) => d.rollup),

  get: (wsId: string, id: string) =>
    call<{ goal: Goal }>(`${base(wsId)}/${encodeURIComponent(id)}`, undefined, wsId).then((d) => d.goal),

  /** Like get(), but also returns the live boundaryState (budget vs spend, deadline) + metricState (the
   *  platform-read number + achievement-so-far) — each null when the goal isn't bounded / measured. */
  getDetail: (wsId: string, id: string) =>
    call<GoalDetail>(`${base(wsId)}/${encodeURIComponent(id)}`, undefined, wsId),

  create: (wsId: string, input: CreateGoalInput) =>
    call<{ goal: Goal }>(base(wsId), { method: 'POST', body: JSON.stringify(input) }, wsId).then((d) => d.goal),

  update: (wsId: string, id: string, patch: UpdateGoalInput) =>
    call<{ goal: Goal }>(`${base(wsId)}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }, wsId).then((d) => d.goal),

  /** Close with a 2-D verdict — the only path to a terminal status. The verdict is server-computed. */
  close: (wsId: string, id: string, input: CloseGoalInput) =>
    call<{ goal: Goal }>(`${base(wsId)}/${encodeURIComponent(id)}/close`, { method: 'POST', body: JSON.stringify(input) }, wsId).then((d) => d.goal),

  /** Record a trusted reading for a manual/connector-sourced metric. The achievement value is still
   *  platform-read at close — this records a measured value, it does not assert the verdict. */
  recordReading: (wsId: string, id: string, value: number, source?: string) =>
    call<{ reading: MetricReading }>(`${base(wsId)}/${encodeURIComponent(id)}/metric/readings`, { method: 'POST', body: JSON.stringify({ value, source }) }, wsId).then((d) => d.reading),
}
