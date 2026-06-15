import { useNavigate } from 'react-router'
import { StateBanner } from '@nomik/ui'
import { cn } from '@nomik/ui'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'

// Shown on every agent-create surface (single-agent form + squad-template page)
// when the workspace has NO active LLM provider connector. Without one, every
// agent created here boots straight into the "Needs LLM connector" state
// (PG-active, no runtime session) because runtime-api 412s `fleetDormant`.
//
// It's a warning, not a wall: the operator can connect now (one click) or
// proceed and bring the agents online later — the StuckAgentReconciler revives
// them the moment a connector activates, and each agent card grows a "Bring
// online" button. Surfacing the consequence up front is the whole point.
export function NoLlmConnectorBanner({ className }: { className?: string }) {
  const ws = useWorkspacePath()
  const navigate = useNavigate()
  return (
    <StateBanner
      tone="warning"
      title="No LLM provider connected"
      body="Agents you create now will stay offline until this workspace has an active LLM provider. Connect one first, or create anyway and bring them online once a key is added."
      action={{ label: 'Connect a provider', onClick: () => navigate(ws('manage/providers')) }}
      className={cn(className)}
    />
  )
}
