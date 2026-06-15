// Workflow editor needs to know what connectors exist and what actions
// each one exposes (so the connector_action step config can render a
// type-safe form per action). Both endpoints are workspace-scoped.

import type { JsonSchema7Type } from './jsonSchemaTypes'

interface CatalogEntry {
  kind: string
  displayName: string
  authModes: string[]
  scopes: string[]
  configured: boolean
}

export interface ConnectorAction {
  name: string
  description: string
  inputSchema: JsonSchema7Type
}

export interface ConnectorActionCatalog {
  kind: string
  displayName: string
  actions: ConnectorAction[]
}

async function call<T>(path: string, workspaceId: string): Promise<T> {
  const headers = new Headers()
  headers.set('X-Workspace-Id', workspaceId)
  const res = await fetch(path, { headers, credentials: 'include' })
  const body = await res.json().catch(() => null) as { success?: boolean; data?: T; detail?: string; error?: { message?: string } } | null
  if (!res.ok || !body?.success) {
    throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}: ${res.statusText}`)
  }
  return body.data as T
}

const base = (wsId: string) => `/v1/workspaces/${encodeURIComponent(wsId)}`

export const connectorsApi = {
  listCatalog: (wsId: string) =>
    call<{ connectors: CatalogEntry[] }>(`${base(wsId)}/connectors/catalog`, wsId).then((d) => d.connectors),

  listActions: (wsId: string, kind: string) =>
    call<ConnectorActionCatalog>(`${base(wsId)}/connectors/${encodeURIComponent(kind)}/actions`, wsId),
}
