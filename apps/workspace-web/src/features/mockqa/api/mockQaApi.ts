// MOCK-QA-CONSOLE — client for the dev mock-environment console (/__qamock).
// Mirrors workflowsApi: relative /v1 paths, the global authed fetch + envelope
// unwrap. All /connectors/mock/* endpoints 404 unless workspaces-api runs with
// MOCK_PROVIDER_CLOUD.

export interface WorkspaceRef { id: string; name: string }

export interface MockConnector {
  kind: string
  displayName: string
  category: string
  /** A bespoke head simulator (rich) vs a generic marketplace one. */
  head: boolean
  /** An active binding exists — the agent can use it. */
  enabled: boolean
  /** Set when enabled — used to disable (revoke). */
  bindingId: string | null
  /** The world has materialized (the sim has been hit at least once). */
  materialized: boolean
}

export interface MockConnectorsResponse { enabled: boolean; total: number; connectors: MockConnector[] }

export interface MockWorld { kind: string; materialized: boolean; world: Record<string, unknown> | null }

class MockQaApiError extends Error {
  constructor(public readonly status: number, message: string) { super(message) }
}

async function req<T>(method: string, path: string, wsId?: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (wsId) headers['X-Workspace-Id'] = wsId
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(path, { method, headers, credentials: 'include', body: body !== undefined ? JSON.stringify(body) : undefined })
  let parsed: unknown = null
  try { parsed = await res.json() } catch { /* tolerate empty */ }
  const env = parsed as { success?: boolean; data?: T; detail?: string } | null
  if (!res.ok || !env?.success) {
    throw new MockQaApiError(res.status, env?.detail || `HTTP ${res.status}: ${res.statusText}`)
  }
  return env.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}/connectors`

export const mockQaApi = {
  /** The signed-in user's workspaces — drives the picker. */
  workspaces: () => req<{ workspaces: WorkspaceRef[] }>('GET', '/v1/workspaces').then((d) => d.workspaces ?? []),
  /** Every simulated connector + its enabled/materialized state for one workspace. */
  connectors: (wsId: string) => req<MockConnectorsResponse>('GET', `${base(wsId)}/mock/connectors`, wsId),
  /** One connector's live mock world (its seeded + mutated data). */
  world: (wsId: string, kind: string) => req<MockWorld>('GET', `${base(wsId)}/mock/${encodeURIComponent(kind)}/world`, wsId),
  /** Enable — force-create an active mock binding (idempotent). */
  enable: (wsId: string, kind: string) => req<{ binding: { id: string } }>('POST', `${base(wsId)}/mock/bind`, wsId, { kind }),
  /** Disable — revoke the binding. */
  disable: (wsId: string, bindingId: string) => req<unknown>('DELETE', `${base(wsId)}/${encodeURIComponent(bindingId)}`, wsId),
  isApiError: (e: unknown): e is MockQaApiError => e instanceof MockQaApiError,
}
