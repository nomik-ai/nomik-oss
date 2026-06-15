import { Lock, Plug, ShieldCheck, Globe } from 'lucide-react'
import { Card, CardContent, EmptyState, Icon, LoadingState, StateBanner, StatusChip, cn } from '@nomik/ui'
import { useAgentReach } from '../manage/hooks/useAgentReach'

// next-UX P4 (frame 14, the "reach" pillar) — what this agent can touch. Reflects the REAL
// enforcement (the server derives it from connector bindings × the ConnectionResolver fail-closed
// rule), not a parallel display: workspace-shared connectors are reachable; personal-only kinds
// render UNREACHABLE with the reason, and the money/destructive gate floor is a persistent footnote.
export function ReachSection({ agentId, active }: { agentId: string; active: boolean }) {
  const { data, isLoading, isError, refetch } = useAgentReach(agentId, active)

  if (isLoading) return <LoadingState label="Loading reach…" block className="py-12" />
  if (isError || !data) {
    return (
      <StateBanner
        tone="error"
        title="Couldn’t load reach"
        body="The connector bindings this agent can call couldn’t be read."
        action={{ label: 'Retry', onClick: () => void refetch() }}
        className="m-4"
      />
    )
  }

  return (
    <div className="flex-1 overflow-y-auto p-4 space-y-4">
      <div>
        <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold">
          <Icon icon={Plug} size="sm" className="text-muted-foreground" /> Reach
        </h3>
        <p className="mt-0.5 text-code-xs text-muted-foreground">
          The connectors this agent can call — derived from what’s connected in this workspace and the
          live scope rules. This is the real enforcement, not a setting.
        </p>
      </div>

      {data.rows.length === 0 ? (
        <EmptyState
          icon={Plug}
          title="Nothing connected yet"
          description="Connect a tool in Manage → Connectors and it’ll show here as reachable."
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <ul className="divide-y divide-border">
              {data.rows.map((r) => (
                <li key={r.kind} className={cn('flex items-center gap-3 px-4 py-3', !r.reachable && 'opacity-70')}>
                  <Icon icon={r.scope === 'workspace-shared' ? Globe : Lock} size="sm" className="shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium capitalize">{r.kind.replace(/_/g, ' ')}</p>
                    <p className="text-code-xs text-muted-foreground">
                      {r.scope === 'workspace-shared'
                        ? `workspace-shared${r.bindingCount > 1 ? ` · ${r.bindingCount} connected` : ''}`
                        : 'personal connection — never exposed to autonomous agents'}
                    </p>
                  </div>
                  <StatusChip status={r.reachable ? 'ok' : 'offline'} label={r.reachable ? 'reachable' : 'unreachable'} />
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* The invariant floor (frame 14) — money/destructive always need a human, regardless of reach. */}
      <p className="inline-flex items-center gap-1.5 text-code-xs text-muted-foreground">
        <Icon icon={ShieldCheck} size="xs" className="text-consequential" />
        Money &amp; destructive actions always require your approval — reach never overrides the gate.
      </p>
    </div>
  )
}
