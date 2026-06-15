// API client for workspace-scoped templates. Replaces the static
// `apps/console-web/src/features/templates/data/*` imports — templates now
// live in workspaces-api (migration 104 + module/templates) so the Oracle
// can read the same catalog via S2S.
//
// Two kinds in one endpoint:
//   ?kind=squad → fleet templates (Engineering, Growth, …)
//   ?kind=agent → single-agent templates (Atlas, Kit, Piper, …)
//
// Squad templates instantiate N agents at once (used in TemplateDetailPage +
// OnboardingPage). Agent templates pre-fill the AgentForm scaffold.

import { workspaceApiClient } from '@/shared/api/client'
import type { FleetTemplate } from '../types'

// The backend envelope is { success, data: { templates|template } }.
// Shape mirrors the existing FleetTemplate so consumers don't need rewrites.
export interface ListResponse {
  templates: FleetTemplate[]
}
export interface OneResponse {
  template: FleetTemplate
}

export const templatesApi = {
  // List templates for the active workspace. Returns system rows (visible to
  // every workspace) plus any workspace-local rows (admin-authored). Use
  // kind to narrow the catalog.
  list: async (workspaceId: string, params: { kind?: 'squad' | 'agent' | 'connector' | 'trigger'; availableOnly?: boolean } = {}): Promise<FleetTemplate[]> => {
    const query = new URLSearchParams()
    if (params.kind) query.set('kind', params.kind)
    if (params.availableOnly) query.set('available', 'true')
    const url = `/v1/workspaces/${encodeURIComponent(workspaceId)}/templates${query.toString() ? `?${query}` : ''}`
    const response = await workspaceApiClient.get(url, { headers: { 'X-Workspace-Id': workspaceId } })
    return (response.data.data as ListResponse).templates
  },

  // Single template by id. 404 surfaces as an axios error — let react-query
  // own the retry/cache; pages render an "unknown template" state on
  // isError.
  getById: async (workspaceId: string, id: string): Promise<FleetTemplate> => {
    const response = await workspaceApiClient.get(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/templates/${encodeURIComponent(id)}`,
      { headers: { 'X-Workspace-Id': workspaceId } },
    )
    return (response.data.data as OneResponse).template
  },
}
