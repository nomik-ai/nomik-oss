// WS7 roster cutover — the workspace's fleet is no longer a static JSON in
// the frontend; agents-api (`GET /v1/agents`) is the source of truth, scoped
// to the active workspace via X-Workspace-Id. The shape mirrors the public
// `Agent.toPublicData()` from services/agents-api so the UI can render the
// dropdown / persona / model from a real row, not a hardcoded blob.
//
// Locked decision (WS-DECISIONS-LOG): destructive day 1 — no JSON fallback.
// If the API is unreachable, the dropdown is empty and the operator types a
// custom agent UUID (CreateSessionDialog's existing "custom agent" branch).

import { withAuth } from '@/shared/api/auth-headers'
import { runtimeConfig } from '../../../lib/runtimeConfig'

export interface FleetAgent {
  id: string
  name: string
  description: string
  type: 'task' | 'assistant' | 'automation' | 'monitor'
  status: 'active' | 'paused' | 'stopped' | 'error' | 'resting' | 'retired'
  priority: 'low' | 'medium' | 'high' | 'critical'
  workspaceId: string
  role: string | null
  squadId: string | null
  engine: string | null
  model: string | null
  // Persona is free-form per the agents-api domain — the worker reads it;
  // the UI only renders name + role + (optionally) expertise. Loose typing
  // keeps the consumer from coupling to the worker's schema.
  persona: Record<string, unknown> | null
  runtimeSessionId: string | null
  createdAt: string
  updatedAt: string
}

// Same-origin path — Vite dev proxies /v1/agents → agents-api (see vite.config.ts).
// In prod the reverse-proxy mounts agents-api on the same host. VITE_AGENTS_API_URL
// remains as an escape hatch for cross-origin deployments.
const AGENTS_API_URL = runtimeConfig.agentsApiUrl

export async function fetchFleetRoster(workspaceId: string): Promise<FleetAgent[]> {
  const res = await fetch(`${AGENTS_API_URL}/v1/agents?limit=100`, {
    headers: withAuth({ 'X-Workspace-Id': workspaceId }),
  })
  if (!res.ok) return []
  const body = (await res.json().catch(() => null)) as { data?: { agents?: FleetAgent[] } } | null
  return body?.data?.agents ?? []
}
