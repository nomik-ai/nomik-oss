// Wire client for external/BYO agent bindings (next-UX P4). Path-scoped under the workspace, same
// envelope + authed fetch as goalsApi; X-Workspace-Id is defense-in-depth on top of the path's :wsId.

import type { ExternalAgent, RegisterExternalAgentInput } from './types'

class ExternalAgentsApiError extends Error {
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
    throw new ExternalAgentsApiError(res.status, envelope?.detail || envelope?.error?.message || `HTTP ${res.status}: ${res.statusText}`, body)
  }
  return envelope.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/external-agents`

export const externalAgentsApi = {
  list: (wsId: string) =>
    call<{ externalAgents: ExternalAgent[] }>(base(wsId), undefined, wsId).then((d) => d.externalAgents),

  register: (wsId: string, input: RegisterExternalAgentInput) =>
    call<{ externalAgent: ExternalAgent }>(base(wsId), { method: 'POST', body: JSON.stringify(input) }, wsId).then((d) => d.externalAgent),

  revoke: (wsId: string, id: string) =>
    call<{ externalAgent: ExternalAgent }>(`${base(wsId)}/${encodeURIComponent(id)}/revoke`, { method: 'POST' }, wsId).then((d) => d.externalAgent),
}
