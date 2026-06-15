// Best-effort agentId → friendly name resolver for knowledge attribution.
// knowledge_item.agent_id is set by the runtime when an agent authors via its
// MCP tools (memory_record/knowledge_skill_create/retro). We look it up in the
// live roster; if it isn't found (or the roster is unavailable) we fall back to
// a generic "Agent" so we never render a wrong name — only ever "this is agent
// work, by <name|Agent>".

import { useCallback } from 'react'
import { useAgents } from '@/features/agents/hooks/useAgentMessaging'

export function useAgentLabel(): (agentId: string | null | undefined) => string | null {
  const { data } = useAgents()
  return useCallback(
    (agentId) => {
      if (!agentId) return null
      const match = data?.find((a) => a.id === agentId)
      return match?.alias?.trim() || 'Agent'
    },
    [data],
  )
}
