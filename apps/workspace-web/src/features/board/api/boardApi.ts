// Wire client for the board read-model (next-UX P3, frame f11). Path-scoped under the workspace
// (/v1/workspaces/:wsId/board/tasks) — same envelope + authed fetch as goalsApi; X-Workspace-Id is
// defense-in-depth on top of the path's :wsId. Read-only: the KV board is the system-of-record.

import type { BoardTask, ListBoardTasksParams } from './types'

class BoardApiError extends Error {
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
    throw new BoardApiError(res.status, envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`, body)
  }
  return envelope.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/board`

export const boardApi = {
  listTasks: (wsId: string, params: ListBoardTasksParams = {}) => {
    const q = new URLSearchParams()
    if (params.goal) q.set('goal', params.goal)
    if (params.channel) q.set('channel', params.channel)
    if (params.state) q.set('state', params.state)
    if (params.limit) q.set('limit', String(params.limit))
    const qs = q.toString()
    return call<{ tasks: BoardTask[] }>(`${base(wsId)}/tasks${qs ? `?${qs}` : ''}`, wsId).then((d) => d.tasks)
  },
}
