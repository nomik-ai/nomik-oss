// WS3 — single source of truth for the agent status badge across the dashboard,
// the agents list, and the agent detail page. Encodes the "active but no
// runtime_session_id yet → Booting…" override so a fresh workspace's Nomik
// doesn't look green-and-ready while its container is still being spawned.

import { Badge, TooltipHint } from '@nomik/ui'

type AgentLike = {
  status: string
  runtimeSessionId?: string | null
}

// Inlined from console-web's `@/shared/lib/statusColor` (not ported into
// workspace-web). Maps an agent status to a token-based badge class.
function agentStatusBadge(status: string): string {
  switch (status) {
    case 'running':
    case 'active':
      return 'bg-success-tint text-success'
    case 'idle':
    case 'paused':
    case 'resting':
      return 'bg-warning-tint text-warning'
    case 'error':
      return 'bg-destructive-tint text-destructive'
    case 'stopped':
    case 'retired':
    default:
      return 'bg-muted text-muted-foreground'
  }
}

// PG status flips to 'active' the moment the row is written, but the runtime
// session id lands seconds later — bridge the gap with a "Booting…" pill.
function isAgentBooting(agent: { status: string; runtimeSessionId?: string | null }): boolean {
  return agent.status === 'active' && !agent.runtimeSessionId
}

// `awaitingProvider` splits the session-less "active" state into two honest
// labels: the workspace has no LLM provider (a setup gap the operator must fix),
// vs. a provider exists and the container is just spinning up (transient, the
// reconciler heals it). Callers that know the connector state (AgentCard,
// AgentDetail) pass it; others fall back to the transient "Starting…".
export function AgentStatusPill({ agent, awaitingProvider }: { agent: AgentLike; awaitingProvider?: boolean }) {
  if (isAgentBooting(agent)) {
    if (awaitingProvider) {
      return (
        <TooltipHint label="This workspace has no active LLM provider — connect one to bring the agent online.">
          <Badge className="bg-warning-tint text-warning">Waiting for provider</Badge>
        </TooltipHint>
      )
    }
    return (
      <TooltipHint label="Container provisioning — comes online automatically.">
        <Badge className="bg-warning-tint text-warning">Starting…</Badge>
      </TooltipHint>
    )
  }
  return <Badge className={agentStatusBadge(agent.status)}>{agent.status}</Badge>
}
