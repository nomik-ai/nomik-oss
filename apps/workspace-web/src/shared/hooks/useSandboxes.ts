import { useQuery } from '@tanstack/react-query'
import { withAuth } from '@/shared/api/auth-headers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'

interface SandboxOption {
  value: string
  label: string
  description?: string
  status?: string
  agentId?: string
  containerId?: string
  createdAt?: string
  isCreateNew?: boolean
}

/**
 * Hook for getting available sandbox environments from the sandbox service
 * This provides a list of running sandboxes that can be used for sessions
 */
export const useSandboxOptions = () => {
  // Sandboxes are workspace-scoped (withAuth stamps X-Workspace-Id). The workspace id must be in
  // the key so switching workspaces refetches instead of serving the prior workspace's sessions.
  const workspaceId = useActiveWorkspaceId()
  const { isLoading, error } = useQuery({
    enabled: !!workspaceId,
    queryKey: ['sessions', workspaceId],
    queryFn: async () => {
      const response = await fetch('/api/sandbox/sessions', { headers: withAuth() })
      if (!response.ok) {
        throw new Error(`Failed to fetch sessions: ${response.statusText}`)
      }
      const result = await response.json()
      return result.data?.sessions || []
    },
    refetchInterval: 10000, // Refetch every 10 seconds to keep session list updated
    staleTime: 5000, // Consider data stale after 5 seconds
  })

  const options: SandboxOption[] = [
    {
      value: '__create_new__',
      label: '🆕 Create New Sandbox',
      description: 'Create a fresh isolated environment',
      isCreateNew: true,
    },
    {
      value: '__auto_assign__',
      label: '🎲 Auto-assign Sandbox',
      description: 'Let the system automatically create or assign a sandbox',
      isCreateNew: false,
    }
  ]

  return {
    options,
    isLoading,
    error: error instanceof Error ? error.message : null,
  }
}