// 🟦 PRESENTATION LAYER — WS5 voice console client.
//
// Backend (services/workspaces-api/src/modules/voice/):
//   POST /v1/voice/numbers          provision { connector_binding_id, e164, label?, default_agent_id? } → 201 row
//   GET  /v1/voice/numbers          list active
//   GET  /v1/voice/numbers/:id      one
//   POST /v1/voice/numbers/:id/release → 204
//   POST /v1/calls                  place outbound { to, agent_id, voice_number_id, from? } → 202 { call_id, status }
//   GET  /v1/calls                  list (?status, ?agent_id, ?direction)
//   GET  /v1/calls/:id              one
//
// These routes are workspace-scoped via the `X-Workspace-Id` header
// (workspaceContext middleware), NOT a path param — so we use workspaceApiClient
// (no auto-header interceptor) and pass the header explicitly, exactly like the
// connectors feature (connectionsApi). The server wraps successful bodies in the
// platform ApiResponse envelope { success, data } — we unwrap `data`.

import { workspaceApiClient } from '@/shared/api/client'

const headers = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

// ── Voice number ────────────────────────────────────────────────────────────
// Row shape mirrors services/workspaces-api/.../persistence/VoiceNumberRepository.ts
// (VoiceNumberRow) — snake_case from the raw RETURNING * select.
export interface VoiceNumber {
  id: string
  workspace_id: string
  connector_binding_id: string
  e164: string
  label: string | null
  default_agent_id: string | null
  provider: string
  external_id: string
  outbound_trunk_id: string | null
  capabilities: Record<string, unknown>
  inbound_routing: Record<string, unknown>
  status: string
  created_at: string
  released_at: string | null
}

export interface ProvisionNumberInput {
  connector_binding_id: string
  e164: string
  label?: string
  default_agent_id?: string
}

// PATCH /v1/voice/numbers/:id — both fields optional; `default_agent_id: null`
// clears the agent (distinct from omitting it, which leaves it unchanged).
export interface UpdateNumberInput {
  label?: string
  default_agent_id?: string | null
}

// ── Call ──────────────────────────────────────────────────────────────────
// Row shape mirrors migration 135_voice_call_compat.js (workspace.call); the
// controller returns RETURNING * so it is the full row.
export interface CallRow {
  id: string
  workspace_id: string
  voice_number_id: string | null
  direction: 'inbound' | 'outbound'
  provider: string
  external_call_sid: string
  livekit_room: string | null
  from_number: string | null
  to_number: string | null
  status: 'queued' | 'ringing' | 'active' | 'completed' | 'failed' | 'no_answer'
  assigned_agent_id: string | null
  started_at: string | null
  answered_at: string | null
  ended_at: string | null
  created_at: string
}

export interface PlaceCallInput {
  to: string
  agent_id: string
  voice_number_id: string
  from?: string
}

export interface PlaceCallResult {
  call_id: string
  status: string
}

export interface CallListFilters {
  status?: string
  agent_id?: string
  direction?: 'inbound' | 'outbound'
}

// A connector binding usable to provision a voice number. The connectors list
// endpoint returns every binding regardless of kind; we filter to the voice
// provider client-side. Typed minimally here (the full ConnectorBinding lives
// in features/connectors, but `livekit_voice` isn't in that feature's kind
// union — so we keep a local shape rather than widen the connectors enum).
export interface VoiceConnectorBinding {
  id: string
  kind: string
  status: string
  createdAt?: string
}

export const voiceApi = {
  listNumbers: async (workspaceId: string): Promise<VoiceNumber[]> => {
    const res = await workspaceApiClient.get('/v1/voice/numbers', { headers: headers(workspaceId) })
    const body = res.data?.data ?? res.data
    return Array.isArray(body) ? body : []
  },

  provisionNumber: async (workspaceId: string, input: ProvisionNumberInput): Promise<VoiceNumber> => {
    const res = await workspaceApiClient.post('/v1/voice/numbers', input, { headers: headers(workspaceId) })
    return (res.data?.data ?? res.data) as VoiceNumber
  },

  updateNumber: async (workspaceId: string, id: string, input: UpdateNumberInput): Promise<VoiceNumber> => {
    const res = await workspaceApiClient.patch(`/v1/voice/numbers/${id}`, input, { headers: headers(workspaceId) })
    return (res.data?.data ?? res.data) as VoiceNumber
  },

  releaseNumber: async (workspaceId: string, id: string): Promise<void> => {
    await workspaceApiClient.post(`/v1/voice/numbers/${id}/release`, {}, { headers: headers(workspaceId) })
  },

  listCalls: async (workspaceId: string, filters: CallListFilters = {}): Promise<CallRow[]> => {
    const res = await workspaceApiClient.get('/v1/calls', {
      headers: headers(workspaceId),
      params: { ...filters },
    })
    const body = res.data?.data ?? res.data
    return Array.isArray(body) ? body : []
  },

  placeCall: async (workspaceId: string, input: PlaceCallInput): Promise<PlaceCallResult> => {
    const res = await workspaceApiClient.post('/v1/calls', input, { headers: headers(workspaceId) })
    return (res.data?.data ?? res.data) as PlaceCallResult
  },

  // Voice-capable connector bindings (provider for provisioning a number).
  // Reuses the connectors list endpoint (path-param scoped) and filters to the
  // voice connector kind. Returns active bindings only.
  listVoiceBindings: async (workspaceId: string): Promise<VoiceConnectorBinding[]> => {
    const res = await workspaceApiClient.get(`/v1/workspaces/${workspaceId}/connectors`, {
      headers: headers(workspaceId),
    })
    const body = res.data?.data ?? res.data
    const bindings: VoiceConnectorBinding[] = Array.isArray(body?.bindings) ? body.bindings : []
    return bindings.filter((b) => b.kind === 'livekit_voice' && b.status === 'active')
  },
}
