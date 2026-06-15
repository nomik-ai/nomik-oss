// React Query hooks for the templates catalog. Workspace-scoped — every
// query is keyed by (workspaceId, kind?) so switching workspaces invalidates
// without manual work. Single-flight cache TTL inherits the app default
// (5 minutes — templates change rarely vs the runtime fleet).

import { useQuery } from '@tanstack/react-query'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { templatesApi } from '../api/templatesApi'
import type { FleetTemplate, TemplateKind } from '../types'

const KEY = (workspaceId: string, kind?: TemplateKind) =>
  kind ? (['templates', workspaceId, kind] as const) : (['templates', workspaceId] as const)

export function useTemplates(params: { kind?: TemplateKind; availableOnly?: boolean } = {}) {
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspace?.id) ?? ''
  return useQuery({
    queryKey: KEY(workspaceId, params.kind),
    queryFn: () => templatesApi.list(workspaceId, params),
    enabled: !!workspaceId,
  })
}

export function useTemplate(id: string) {
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspace?.id) ?? ''
  return useQuery({
    queryKey: ['template', workspaceId, id] as const,
    queryFn: () => templatesApi.getById(workspaceId, id),
    enabled: !!workspaceId && !!id,
  })
}

// Legacy `getTemplate(id)` synchronous helper has no API equivalent — it
// was used inside the gallery to look up siblings. Call sites that need it
// should switch to useTemplate / useTemplates with a find. Re-exported as
// async fetch for the rare consumer that can't be a hook.
export async function fetchTemplate(workspaceId: string, id: string): Promise<FleetTemplate | null> {
  try {
    return await templatesApi.getById(workspaceId, id)
  } catch {
    return null
  }
}
