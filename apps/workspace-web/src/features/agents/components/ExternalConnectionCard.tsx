import { Plug, Globe, Wrench } from 'lucide-react'
import { Card, CardContent, Icon, StatusChip, type StatusKind } from '@nomik/ui'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { useAgent } from '../manage/hooks/useAgents'
import { useExternalAgents } from '@/features/external-agents/hooks/useExternalAgents'
import type { ExternalAgentStatus } from '@/features/external-agents/api/types'

// next-UX P4 frame 22 (A5) — the external-brain Connection card on the agent detail (overview). Renders
// ONLY for engine='external' agents: the brain runs off-sandbox at a workspace.external_agent binding,
// so this shows where it lives (host), whether the binding is live (status), and the reach it was
// granted. Reuses the existing binding list (one shared, cached query per workspace) — no new API.
const BINDING_CHIP: Record<ExternalAgentStatus, StatusKind> = {
  active: 'ok',
  pending: 'warning',
  revoked: 'offline',
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

export function ExternalConnectionCard({ agentId }: { agentId: string }) {
  const { data: agent } = useAgent(agentId)
  const wsId = useActiveWorkspaceId() ?? ''
  const { data: bindings } = useExternalAgents(wsId)

  if (agent?.engine !== 'external') return null

  const binding = bindings?.find((b) => b.id === agent.externalBindingId)
  // The reach allow-list: prefer the live binding's grant; fall back to the agent's create-time snapshot.
  const tools = binding?.grantedTools ?? agent.grantedTools ?? []

  return (
    <Card>
      <CardContent className="space-y-3 p-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold">
            <Icon icon={Plug} size="sm" className="text-muted-foreground" /> External brain
          </h3>
          {binding
            ? <StatusChip status={BINDING_CHIP[binding.status]} label={binding.status} />
            : <StatusChip status="error" label="binding missing" />}
        </div>

        {binding ? (
          <>
            <div className="flex items-center gap-1.5 text-sm">
              <Icon icon={Globe} size="xs" className="shrink-0 text-muted-foreground" />
              <span className="truncate font-medium" title={binding.endpointUrl}>{hostOf(binding.endpointUrl)}</span>
              {binding.label && <span className="truncate text-muted-foreground">· {binding.label}</span>}
            </div>
            <div className="flex items-start gap-1.5 text-code-xs text-muted-foreground">
              <Icon icon={Wrench} size="xs" className="mt-0.5 shrink-0" />
              {tools.length > 0
                ? <span className="min-w-0"><span className="font-medium text-foreground/80">{tools.length} tool{tools.length === 1 ? '' : 's'} granted</span> — {tools.map((t) => t.replace(/_/g, ' ')).join(', ')}</span>
                : <span>No tool reach granted — the brain decides; the platform runs every tool in-sandbox under the gate.</span>}
            </div>
          </>
        ) : (
          <p className="text-code-xs text-muted-foreground">
            This agent points at an external binding that’s no longer listed (revoked or removed). It can’t
            reach its brain until rebound in Manage → External agents.
          </p>
        )}

        <p className="text-code-xs text-muted-foreground">
          The brain holds no Nomik credential — it only decides; money &amp; destructive actions still
          require your approval.
        </p>
      </CardContent>
    </Card>
  )
}
