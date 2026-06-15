import { AlertTriangle, Users } from 'lucide-react'
import { cn, Dot, Icon } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { STATUS_DOT } from '@/shared/lib/status'
import { useAgentMetrics } from '../hooks/useAgentMessaging'
import type { AgentSummary, AgentLiveStatus } from '../types'

const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))
const fmtUsd = (n: number) => `$${n.toFixed(2)}`

interface FleetProps {
  agents: AgentSummary[]
  labelOf: (id: string) => string
  statusOf: (id: string) => AgentLiveStatus
  onOpenProfile: (id: string) => void
  className?: string
}

// Fleet-wide overview: every agent's tokens / cost / sessions / inbox at a glance — spot the bloat.
export function AgentsFleet({ agents, labelOf, statusOf, onOpenProfile, className }: FleetProps) {
  return (
    <div className={cn('flex-1 flex flex-col min-h-0', className)}>
      <div className="h-12 px-4 border-b border-border-highlight-soft flex items-center gap-2 bg-muted/10">
        <Icon icon={Users} className="text-primary" />
        <span className="font-semibold">Agent fleet</span>
        <span className="text-code-xs text-muted-foreground">{agents.length} agents · cost & context at a glance</span>
      </div>
      <div className="flex-1 overflow-y-auto p-3">
        <div className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-4 px-2 pb-1 text-label-xs uppercase tracking-wide text-muted-foreground">
          <span>Agent</span><span className="text-right">Tokens</span><span className="text-right">Cost</span><span className="text-right">Sessions</span><span className="text-right">Inbox</span>
        </div>
        <div className="space-y-0.5">
          {agents.map((a) => <FleetRow key={a.id} a={a} labelOf={labelOf} statusOf={statusOf} onOpen={onOpenProfile} />)}
        </div>
      </div>
    </div>
  )
}

function FleetRow({ a, labelOf, statusOf, onOpen }: { a: AgentSummary; labelOf: (id: string) => string; statusOf: (id: string) => AgentLiveStatus; onOpen: (id: string) => void }) {
  // Metrics are session-based — stuck agents (no session, no inbox) have
  // nothing to query. Skip the polling to save the network round-trip + the
  // confusing "—" placeholders the operator can't act on; the badge below
  // makes the actionable state obvious.
  const { data: m } = useAgentMetrics(a.stuckOnProvider ? null : a.id, 15000) // slower poll — many rows
  const status = statusOf(a.id)
  const redeliver = (m?.inbox.redelivered ?? 0) > 0
  return (
    <button onClick={() => onOpen(a.id)} className="w-full grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-4 items-center rounded-md px-2 py-1.5 text-sm hover:bg-accent text-left">
      <span className="flex items-center gap-2 min-w-0">
        <Avatar id={a.id} label={labelOf(a.id)} status={status} size="sm" />
        <span className="truncate">{labelOf(a.id)}</span>
        <Dot className={STATUS_DOT[status]} />
        {a.stuckOnProvider && (
          <span
            className="inline-flex items-center gap-1 rounded border border-warning bg-warning-tint px-1.5 py-0.5 text-label-xs font-medium text-warning"
            title="Agent exists but its container isn't running — the workspace needs an active LLM provider. Open Settings → Connectors to add one."
          >
            <Icon icon={AlertTriangle} className="size-3" />
            Needs LLM connector
          </span>
        )}
      </span>
      <span className="text-right tabular-nums text-muted-foreground">{m ? fmtTok(m.tokens.total) : '—'}</span>
      <span className="text-right tabular-nums">{m ? fmtUsd(m.cost.lifetimeUsd) : '—'}</span>
      <span className="text-right tabular-nums text-muted-foreground">{m ? m.sessions.durable : '—'}</span>
      <span className={cn('text-right tabular-nums', redeliver ? 'text-warning' : 'text-muted-foreground')}>{m ? m.inbox.pending : '—'}{redeliver && <span className="sr-only"> (redelivering)</span>}</span>
    </button>
  )
}
