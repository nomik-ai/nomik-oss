import { useState } from 'react'
import { useParams } from 'react-router'
import { toast } from 'sonner'
import { Webhook, Plus, Trash2 } from 'lucide-react'
import { Badge, Button, Card, CardContent, EmptyState, Icon, LoadingState, PageHeader, StateBanner, cn } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useDetailParam } from '@/shared/resource-view'
import { useExternalAgents, useRevokeExternalAgent } from '../hooks/useExternalAgents'
import { statusMeta, reachSummary } from '../lib/externalAgentView'
import type { ExternalAgent } from '../api/types'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { ExternalAgentWizard } from '../components/ExternalAgentWizard'
import { ExternalAgentDetailPanel } from '../components/ExternalAgentDetailPanel'

// next-UX P4 (M3), frame #11 — the external/BYO agent pairing surface. Bind via the 4-step wizard
// (brain · endpoint · reach · review); the server SSRF-fences the endpoint at bind time and the reach
// allow-list is enforced at dispatch (money/destructive always need approval, platform policy).
export function ExternalAgentsPage() {
  const { wsId = '' } = useParams()
  const { data: agents, isLoading, isError } = useExternalAgents(wsId)
  const revoke = useRevokeExternalAgent(wsId)
  const [wizard, setWizard] = useState(false)
  const detail = useDetailParam('agent')

  const live = (agents ?? []).filter((a) => a.status !== 'revoked')
  const revoked = (agents ?? []).filter((a) => a.status === 'revoked')
  const onRevoke = (id: string) => revoke.mutate(id, { onError: (err) => toast.error('Could not revoke', { description: extractApiErrorMessage(err) }) })

  return (
    <WorkspaceShell subpath="external-agents">
      <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6">
        <div className="flex items-start justify-between gap-3">
          <PageHeader
            icon={Webhook}
            title="External agents"
            description="Bring your own agent — register an HTTP endpoint the crew can dispatch to. Every endpoint is SSRF-fenced at bind time."
          />
          {!wizard && (
            <Button onClick={() => setWizard(true)} className="shrink-0">
              <Icon icon={Plus} size="xs" className="mr-1" /> Connect external agent
            </Button>
          )}
        </div>

        {wizard && <ExternalAgentWizard wsId={wsId} onDone={() => setWizard(false)} onCancel={() => setWizard(false)} />}

        {isLoading ? (
          <LoadingState label="Loading external agents..." block className="py-12" />
        ) : isError ? (
          <StateBanner tone="error" title="Couldn’t load external agents" body="Please try again." className="mt-6" />
        ) : (agents?.length ?? 0) === 0 ? (
          !wizard && (
            <EmptyState
              icon={Webhook}
              title="No external agents yet"
              description="Connect one to let the crew dispatch work to an agent you run."
              className="mt-6"
              action={<Button onClick={() => setWizard(true)}><Icon icon={Plus} size="xs" className="mr-1" /> Connect external agent</Button>}
            />
          )
        ) : (
          <div className="mt-8 space-y-6">
            <AgentSection title="Bound" agents={live} onRevoke={onRevoke} revoking={revoke.isPending} onOpen={detail.open} />
            <AgentSection title="Revoked" agents={revoked} onOpen={detail.open} />
          </div>
        )}

        <ExternalAgentDetailPanel agents={agents ?? []} param={detail} onRevoke={onRevoke} revoking={revoke.isPending} loading={isLoading} />
      </div>
    </WorkspaceShell>
  )
}

function AgentSection({ title, agents, onRevoke, revoking, onOpen }: { title: string; agents: ExternalAgent[]; onRevoke?: (id: string) => void; revoking?: boolean; onOpen?: (id: string) => void }) {
  if (agents.length === 0) return null
  return (
    <section>
      <h2 className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h2>
      <ul className="space-y-2">
        {agents.map((a) => {
          const meta = statusMeta(a.status)
          return (
            <li key={a.id}>
              <Card
                onClick={onOpen ? () => onOpen(a.id) : undefined}
                className={cn(onOpen && 'cursor-pointer transition-colors hover:border-ring/50', a.status === 'revoked' && 'opacity-70')}
              >
                <CardContent className="flex items-center gap-3 p-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate text-sm font-semibold">{a.label}</p>
                      <Badge variant={meta.badge} className="shrink-0">{meta.label}</Badge>
                    </div>
                    <p className="truncate text-code-xs text-muted-foreground">{a.endpointUrl}</p>
                    <p className="text-code-xs text-muted-foreground/70">{reachSummary(a.grantedTools)}</p>
                  </div>
                  {onRevoke && a.status !== 'revoked' && (
                    <Button size="sm" variant="outline" disabled={revoking} onClick={(e) => { e.stopPropagation(); onRevoke(a.id) }} className="shrink-0">
                      <Icon icon={Trash2} size="xs" className="mr-1" /> Revoke
                    </Button>
                  )}
                </CardContent>
              </Card>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
