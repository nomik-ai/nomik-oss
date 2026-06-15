import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { suiteApi } from '../api/suiteApi'

// The suite marketplace catalog for a workspace, with each module's resolved gating state. Disabled until
// a workspace id is known (the route always has one, but the switcher can mount it briefly without).
export const useAvailableModules = (wsId: string) =>
  useQuery({
    queryKey: ['suite-modules', wsId] as const,
    queryFn: () => suiteApi.available(wsId),
    enabled: !!wsId,
  })

export const useInstallModule = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (moduleId: string) => suiteApi.install(wsId, moduleId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suite-modules', wsId] }),
  })
}

export const useUninstallModule = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (moduleId: string) => suiteApi.uninstall(wsId, moduleId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suite-modules', wsId] }),
  })
}
